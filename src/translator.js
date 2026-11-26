// Translation layer. Every translator exposes the same function:
//   translate(text, fromLang, toLang) -> Promise<string>
// where fromLang/toLang are keys from languages.js (e.g. "bn", "hi").
// Swap providers by setting TRANSLATOR in .env.
//
// In use:
//   groq   - full sentences (natural wording, free tier)      TRANSLATOR=groq
//   google - live captions + backup when Groq fails/is slow   TRANSLATOR_LIVE / TRANSLATOR_FALLBACK
//   mock   - no network, used by `npm test`
const { LANGUAGES, isInLanguage } = require('./languages');

// 1) Mock translator: no network, used for local testing and the self-test.
async function mockTranslate(text, from, to) {
  return `[${from}→${to}] ${text}`;
}

// 2) Google translator: FREE, no API key. Uses the public
//    translate.googleapis.com endpoint. It is unofficial and rate-limited,
//    so it suits a demo, not production (use the paid Cloud Translation API there).
//    Language keys in languages.js (bn, hi, en, ta, te, mr) are valid Google codes.
async function googleTranslate(text, from, to) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t' +
    `&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Google Translate ${res.status}`);
  const data = await res.json();
  return (data[0] || []).map((part) => part[0]).join('').trim();
}

// 3) Groq translator: free tier, fast (~0.5-2 s). GROQ_API_KEY from
//    console.groq.com. The free tier has per-minute limits, so captions stay on
//    Google and Google is the fallback.
async function groqTranslate(text, from, to) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY is not set');
  const model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
  const body = {
    model,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          'You are a live phone-call interpreter. Translate the spoken sentence ' +
          'naturally and conversationally, as a native speaker would say it. ' +
          'Output ONLY the translation in the target script. No notes, no quotes.',
      },
      { role: 'user', content: `Translate from ${LANGUAGES[from].name} to ${LANGUAGES[to].name}:\n${text}` },
    ],
  };
  if (model.startsWith('openai/gpt-oss')) body.reasoning_effort = 'low'; // keep it fast
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(Number(process.env.GROQ_TIMEOUT_MS) || 2500),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  // Groq reports the key's limits on every response; keep them for /api/usage.
  const h = (name) => res.headers.get(name);
  if (h('x-ratelimit-limit-requests')) {
    Object.assign(usage.groqLimits, {
      requestsPerDay: Number(h('x-ratelimit-limit-requests')),
      requestsLeft: Number(h('x-ratelimit-remaining-requests')),
      tokensPerMinute: Number(h('x-ratelimit-limit-tokens')),
      checkedAt: new Date().toISOString(),
    });
  }
  if (!res.ok) throw new Error(`Groq ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  rollDay();
  usage.groqTokens += data.usage?.total_tokens || 0;
  return (data.choices?.[0]?.message?.content || '').trim();
}

// ---------- usage today (India time) ----------
// Counts reset at midnight IST and on server restart. Groq's own "requests
// left" number comes from Groq itself, so it is always accurate.
const usage = { day: '', calls: {}, failed: {}, fallbacks: 0, cacheHits: 0, groqTokens: 0, groqLimits: {} };
function rollDay() {
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (usage.day !== day) Object.assign(usage, { day, calls: {}, failed: {}, fallbacks: 0, cacheHits: 0, groqTokens: 0 });
}
rollDay();
// field is 'calls' or 'failed'; look it up AFTER rollDay so a new day's counts aren't lost
function bump(field, name) { rollDay(); usage[field][name] = (usage[field][name] || 0) + 1; }

function getUsage() {
  rollDay();
  return {
    day: usage.day,
    translator: process.env.TRANSLATOR || 'mock',
    captions: process.env.TRANSLATOR_LIVE || process.env.TRANSLATOR || 'mock',
    calls: usage.calls,
    failed: usage.failed,
    fallbacks: usage.fallbacks,
    cacheHits: usage.cacheHits,
    groqTokens: usage.groqTokens,
    groqLimits: usage.groqLimits,
  };
}

const PROVIDERS = {
  mock: mockTranslate,
  google: googleTranslate,
  groq: groqTranslate,
};

function provider(name) {
  const fn = PROVIDERS[name];
  if (!fn) throw new Error(`Unknown translator "${name}" (use: ${Object.keys(PROVIDERS).join(', ')})`);
  return fn;
}

// Small cache: live captions resend the same words often, and people repeat
// common phrases. Fewer requests = less chance of being rate-limited.
const cache = new Map();
const CACHE_MAX = 1000;

// Translate one sentence. options.live = true is used for live captions
// (partial sentences while someone is still talking); those use TRANSLATOR_LIVE
// so a fast provider can power captions even if TRANSLATOR is slower.
// If the main provider fails, TRANSLATOR_FALLBACK (if set) is tried.
async function translate(text, from, to, options = {}) {
  if (!text || from === to) return text;
  const main = process.env.TRANSLATOR || 'mock';
  const name = (options.live && process.env.TRANSLATOR_LIVE) || main;
  const key = `${name}|${from}|${to}|${text}`;
  if (cache.has(key)) { rollDay(); usage.cacheHits++; return cache.get(key); }

  // The listener must only ever hear their own language. If a translator
  // returns the sentence untranslated (e.g. Hindi for an English listener),
  // count it as a failure so the fallback translates it instead.
  const checked = async (n) => {
    const out = await provider(n)(text, from, to);
    if (n !== 'mock' && !isInLanguage(out, to)) {
      throw new Error(`${n} answered in the wrong language: "${String(out).slice(0, 60)}"`);
    }
    return out;
  };

  let result;
  try {
    result = await checked(name);
    bump('calls', name);
  } catch (err) {
    bump('failed', name);
    const fallback = process.env.TRANSLATOR_FALLBACK;
    // Captions are best-effort: don't spend extra requests on them.
    if (!fallback || fallback === name || options.live) throw err;
    console.warn(`${name} failed (${err.message}); using ${fallback}`);
    result = await checked(fallback);
    bump('calls', fallback);
    usage.fallbacks++;
  }
  if (result) {
    cache.set(key, result);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return result;
}

module.exports = { translate, getUsage };
