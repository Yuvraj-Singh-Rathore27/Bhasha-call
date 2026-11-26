// Echo-loop guard.
// Problem: A says "how are you" -> B's phone speaks "आप कैसे हो" out loud ->
// B's microphone hears it -> it is translated back to A -> ... forever.
// Browser speech recognition has no echo cancellation, so we remember what
// each user recently HEARD and drop anything their mic "says" that matches it.
const WINDOW_MS = 15000;       // how long a played sentence can echo back
const DUPLICATE_MS = 5000;     // same sentence twice from the same speaker
const SIMILAR = 0.6;           // 0..1, how close counts as an echo

const heard = new Map();       // userId -> [{ norm, at }]
const said = new Map();        // userId -> [{ norm, at }]

// Lowercase, drop punctuation and spaces, so "Aap kaise ho?" ~ "aap kaise ho".
function normalize(text) {
  return String(text || '').toLowerCase().normalize('NFC').replace(/[\p{P}\p{S}\s]+/gu, '');
}

// Dice similarity on character pairs; works for any script.
function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const pairs = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const p = s.slice(i, i + 2);
      m.set(p, (m.get(p) || 0) + 1);
    }
    return m;
  };
  const pa = pairs(a), pb = pairs(b);
  let overlap = 0;
  for (const [p, n] of pa) overlap += Math.min(n, pb.get(p) || 0);
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

function matches(norm, other) {
  if (similarity(norm, other) >= SIMILAR) return true;
  // A long piece of a played sentence (the mic caught only part of it).
  // Short replies like "आ रहे हो" are NOT treated as echoes, even if those
  // words appeared in what the user just heard.
  return norm.length >= 10 && other.includes(norm) && norm.length >= other.length * 0.5;
}

function recent(map, userId, windowMs) {
  const now = Date.now();
  const list = (map.get(userId) || []).filter((e) => now - e.at < windowMs);
  map.set(userId, list);
  return list;
}

function remember(map, userId, text) {
  const norm = normalize(text);
  if (!norm) return;
  const list = recent(map, userId, WINDOW_MS);
  list.push({ norm, at: Date.now() });
  if (list.length > 20) list.shift();
}

// Call when `userId` is sent a translated sentence that their phone will speak.
function rememberHeard(userId, text) { remember(heard, userId, text); }

// Is this text (from userId's microphone) just an echo of what they heard,
// or a repeat of what they said a moment ago?
function isEcho(userId, text, { final = true } = {}) {
  const norm = normalize(text);
  if (!norm) return true;
  if (recent(heard, userId, WINDOW_MS).some((e) => matches(norm, e.norm))) return true;
  if (final) {
    if (recent(said, userId, DUPLICATE_MS).some((e) => e.norm === norm)) return true;
    remember(said, userId, text);
  }
  return false;
}

function forget(userId) { heard.delete(userId); said.delete(userId); }

module.exports = { isEcho, rememberHeard, forget, similarity, normalize };
