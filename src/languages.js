// Supported languages. `code` is the BCP-47 tag used by the browser
// Speech Recognition (STT) and Speech Synthesis (TTS) APIs.
// `script` matches the letters this language is written in; it is used to
// check that a translation really came out in the listener's language.
// To add a language: add one entry here. Nothing else needs to change.
const LANGUAGES = {
  bn: { code: 'bn-IN', name: 'Bengali', native: 'বাংলা', script: /\p{Script=Bengali}/u },
  hi: { code: 'hi-IN', name: 'Hindi', native: 'हिन्दी', script: /\p{Script=Devanagari}/u },
  en: { code: 'en-IN', name: 'English', native: 'English', script: /\p{Script=Latin}/u },
  ta: { code: 'ta-IN', name: 'Tamil', native: 'தமிழ்', script: /\p{Script=Tamil}/u },
  te: { code: 'te-IN', name: 'Telugu', native: 'తెలుగు', script: /\p{Script=Telugu}/u },
  mr: { code: 'mr-IN', name: 'Marathi', native: 'मराठी', script: /\p{Script=Devanagari}/u },
};

// True when most letters in `text` are in the language's script.
// "आप कहाँ हो" is Hindi; "I'm fine" is not.
function isInLanguage(text, lang) {
  const letters = [...String(text)].filter((ch) => /\p{L}/u.test(ch));
  if (letters.length === 0) return true; // numbers / punctuation only
  const ok = letters.filter((ch) => LANGUAGES[lang].script.test(ch)).length;
  return ok / letters.length >= 0.5;
}

module.exports = { LANGUAGES, isInLanguage };
