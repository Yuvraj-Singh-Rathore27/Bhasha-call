# Roadmap: from demo to real product

Work through the phases in order. Each phase should end with a working demo.

## Phase 0: Demo ✅ (this repo)
- [x] Two users join a room by code
- [x] Browser speech recognition in each user's language
- [x] Server translates each sentence (Groq, Google, or mock)
- [x] Listener's browser speaks the translation
- [x] Typed fallback + chat log showing original and translated text
- [x] End-to-end self-test

## Phase 1: Better demo (1–2 weeks)
- [ ] "Call" UX: ring the other user, accept or decline, hang up
- [ ] Show the original text and the translation side by side; let the user replay audio
- [ ] Glossary/context: send the last few sentences to the translator so names and pronouns stay consistent
- [ ] Measure and show the full latency (speech end → audio start)
- [ ] Deploy publicly (Render, Railway or Fly.io) with HTTPS

## Phase 2: Real voice call
- [ ] Add a **WebRTC** audio call between the two users (the original voice plays softly underneath, or is muted)
- [ ] Move STT to the server: stream mic audio over WebSocket to a **streaming ASR** that supports Bengali and Hindi
- [ ] Move TTS to the server with natural Indian-language neural voices; stream the audio back
- [ ] Voice activity detection (VAD) so sentences are cut at natural pauses
- [ ] Target: under 1.5 s from end of speech to start of translated audio

## Phase 3: Product
- [ ] Accounts and contacts (phone/OTP login), call history
- [ ] Mobile app (React Native / Flutter) using the same backend
- [ ] More languages: Tamil, Telugu, Marathi, Gujarati, Kannada, Odia, Punjabi, English
- [ ] Optional: dial real phone numbers through a telephony provider (e.g. Twilio, Exotel) with media streams
- [ ] Optional: voice cloning, so the listener hears the speaker's own voice in their language
- [ ] Privacy: consent screen, no audio stored by default, data retention policy

## Open questions to decide
1. Web-only first, or mobile app first?
2. App-to-app calls only, or real phone numbers (PSTN)?
3. Budget per call minute: this decides between paid APIs and self-hosted open models.
