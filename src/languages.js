// Supported languages. `code` is the BCP-47 tag used by the browser
// Speech Recognition (STT) and Speech Synthesis (TTS) APIs.
// To add a language: add one entry here. Nothing else needs to change.
const LANGUAGES = {
  bn: { code: 'bn-IN', name: 'Bengali', native: 'বাংলা' },
  hi: { code: 'hi-IN', name: 'Hindi', native: 'हिन्दी' },
  en: { code: 'en-IN', name: 'English', native: 'English' },
  ta: { code: 'ta-IN', name: 'Tamil', native: 'தமிழ்' },
  te: { code: 'te-IN', name: 'Telugu', native: 'తెలుగు' },
  mr: { code: 'mr-IN', name: 'Marathi', native: 'मराठी' },
};

module.exports = { LANGUAGES };
