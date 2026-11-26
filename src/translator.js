// Translation layer. Every translator exposes the same function:
//   translate(text, fromLang, toLang) -> Promise<string>
// where fromLang/toLang are keys from languages.js (e.g. "bn", "hi").
// Swap providers by setting TRANSLATOR in .env.
const { LANGUAGES } = require('./languages');

// 1) Mock translator: no network, used for local testing and the self-test.
async function mockTranslate(text, from, to) {
  return `[${from}→${to}] ${text}`;
}

// 2) Claude translator: calls the Anthropic Messages API.
async function claudeTranslate(text, from, to) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set');

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      max_tokens: 500,
      system:
        'You are a live phone-call interpreter. Translate the spoken sentence ' +
        'naturally and conversationally, as a native speaker would say it. ' +
        'Output ONLY the translation in the target script. No notes, no quotes.',
      messages: [{
        role: 'user',
        content: `Translate from ${LANGUAGES[from].name} to ${LANGUAGES[to].name}:\n${text}`,
      }],
    }),
  });

  if (!res.ok) throw new Error(`Claude API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.content.map((c) => c.text || '').join('').trim();
}

// 3) Ollama translator. Two ways to run it:
//    - Ollama Cloud: OLLAMA_URL=https://ollama.com + OLLAMA_API_KEY (from ollama.com/settings/keys)
//    - Local (free, offline): install Ollama, `ollama pull <OLLAMA_MODEL>`,
//      OLLAMA_URL=http://localhost:11434 and leave OLLAMA_API_KEY empty.
//    Uses the OpenAI-compatible /v1/chat/completions endpoint, which both support.
async function ollamaTranslate(text, from, to) {
  const base = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '');
  const model = process.env.OLLAMA_MODEL || 'gemma3:4b';
  const key = process.env.OLLAMA_API_KEY;

  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;

  let res;
  try {
    res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: false,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content:
              'You are a live phone-call interpreter. Translate the spoken sentence ' +
              'naturally and conversationally, as a native speaker would say it. ' +
              'Output ONLY the translation in the target script. No notes, no quotes.',
          },
          {
            role: 'user',
            content: `Translate from ${LANGUAGES[from].name} to ${LANGUAGES[to].name}:\n${text}`,
          },
        ],
      }),
    });
  } catch (e) {
    throw new Error(`Cannot reach Ollama at ${base}. Is Ollama running? (${e.message})`);
  }

  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}

// 4) Google translator: FREE, no API key, no download. Uses the public
//    translate.googleapis.com endpoint. It is unofficial and rate-limited,
//    so it suits a demo, not production (use the paid Cloud Translation API there).
//    Language keys in languages.js (bn, hi, en, ta, te, mr) are valid Google codes.
async function googleTranslate(text, from, to) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t' +
    `&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&q=${encodeURIComponent(text)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Google Translate ${res.status}`);
  const data = await res.json();
  return (data[0] || []).map((part) => part[0]).join('').trim();
}

// 5) Gemini translator: Google AI Studio key (free tier has low rate limits
//    and can be slow at busy times, so pair it with TRANSLATOR_FALLBACK=google).
async function geminiTranslate(text, from, to) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    signal: AbortSignal.timeout(Number(process.env.GEMINI_TIMEOUT_MS) || 4000),
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{
          text: 'You are a live phone-call interpreter. Translate the spoken sentence ' +
            'naturally and conversationally, as a native speaker would say it. ' +
            'Output ONLY the translation in the target script. No notes, no quotes.',
        }],
      },
      contents: [{
        role: 'user',
        parts: [{ text: `Translate from ${LANGUAGES[from].name} to ${LANGUAGES[to].name}:\n${text}` }],
      }],
      generationConfig: { temperature: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
}

const PROVIDERS = {
  mock: mockTranslate,
  google: googleTranslate,
  gemini: geminiTranslate,
  claude: claudeTranslate,
  ollama: ollamaTranslate,
};

function provider(name) {
  const fn = PROVIDERS[name];
  if (!fn) throw new Error(`Unknown translator "${name}"`);
  return fn;
}

// Translate one sentence. options.live = true is used for live captions
// (partial sentences while someone is still talking); those use TRANSLATOR_LIVE
// so a fast provider can power captions even if TRANSLATOR is a slower LLM.
// If the main provider fails, TRANSLATOR_FALLBACK (if set) is tried.
// Small cache: live captions resend the same words often, and people repeat
// common phrases. Fewer requests = less chance of being rate-limited.
const cache = new Map();
const CACHE_MAX = 1000;

async function translate(text, from, to, options = {}) {
  if (!text || from === to) return text;
  const main = process.env.TRANSLATOR || 'mock';
  const name = (options.live && process.env.TRANSLATOR_LIVE) || main;
  const key = `${name}|${from}|${to}|${text}`;
  if (cache.has(key)) return cache.get(key);

  let result;
  try {
    result = await provider(name)(text, from, to);
  } catch (err) {
    const fallback = process.env.TRANSLATOR_FALLBACK;
    // Captions are best-effort: don't spend the fallback's quota on them.
    if (!fallback || fallback === name || options.live) throw err;
    console.warn(`${name} failed (${err.message}); using ${fallback}`);
    result = await provider(fallback)(text, from, to);
  }
  if (result) {
    cache.set(key, result);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return result;
}

module.exports = { translate };
