# Bhasha Call 🗣️↔️🗣️

**Multi-language voice calling.** Sign up, add friends, and call them. You speak **English**, your friend hears **Hindi**, and when they reply in Hindi you hear English. Each person talks and listens only in their own language.

> Status: **v0.2 demo**. Accounts, friends and real WebRTC voice calls, with sentence-by-sentence translation on top. See `docs/ROADMAP.md`.

## How it works (in one line)

```
🎤 A speaks English → [Browser STT en-IN] → text → [Server: translate en→hi] → [B's browser TTS hi-IN] → 🔊 B hears Hindi
```
The real voice also flows peer-to-peer over WebRTC at low volume, so you still hear tone and emotion.

## Run it (5 minutes)

Requirements: **Node.js 18+** and **Google Chrome** (it has the best speech support for Indian languages).

```bash
npm install
cp .env.example .env        # TRANSLATOR=mock works without any API key
npm start                   # open http://localhost:3000
```

**Try it alone:** open http://localhost:3000 in Chrome. Sign up as one user (e.g. speaks English) in a normal window and another user (speaks Hindi) in an **Incognito** window (logins are remembered per browser). Add each other by username, accept the request, then press **📞 Call**.

**Important:** choose the language you actually **speak**. The microphone only listens for that language.

**Calls between different networks** (mobile data, other Wi-Fi) need a TURN server. Put `TURN_URLS`, `TURN_USERNAME` and `TURN_CREDENTIAL` in `.env` (free tier at https://www.metered.ca/stun-turn). On the same Wi-Fi, STUN alone usually works.

**Free real translation (Google, recommended for the demo):** in `.env`, set `TRANSLATOR=google`. It needs no key, account or download. It uses Google's public endpoint, which has rate limits, so use it for demos only.

**Ollama Cloud (needs credits):** create a key at https://ollama.com/settings/keys, then in `.env` set `TRANSLATOR=ollama`, `OLLAMA_URL=https://ollama.com`, `OLLAMA_API_KEY=...` and `OLLAMA_MODEL=deepseek-v4.1-flash`.

**Free local translation (Ollama):** set `OLLAMA_URL=http://localhost:11434` and leave `OLLAMA_API_KEY` empty. Install Ollama from https://ollama.com, run `ollama pull gemma3:4b`, then set `TRANSLATOR=ollama` in `.env`. The model runs on your own computer, so no API key or payment is needed. For better Indian-language quality on a stronger PC, try `OLLAMA_MODEL=gemma3:12b`.

**Paid real translation (Claude):** in `.env`, set `TRANSLATOR=claude` and `ANTHROPIC_API_KEY=...`. You can get a key at https://console.anthropic.com.

**Test on two phones or laptops:** the microphone only works on `localhost` or on **HTTPS**. Expose your server with a tunnel such as `npx localtunnel --port 3000` or `ngrok http 3000`, then open that HTTPS link on both devices.

**Run the self-test** (no mic or key needed): `npm test`

## Project structure

```
bhasha-call/
├── CLAUDE.md            ← instructions for AI coding agents (read first)
├── README.md            ← you are here
├── docs/
│   ├── ARCHITECTURE.md  ← how the pieces talk, message protocol
│   └── ROADMAP.md       ← phase-by-phase plan from demo → product
├── src/
│   ├── server.js        ← REST API, WebSocket presence, call signaling, translation relay
│   ├── store.js         ← users, sessions, friends (JSON file in data/)
│   ├── translator.js    ← pluggable translators (mock, google, ollama, claude)
│   ├── languages.js     ← supported languages (add more here)
│   └── selftest.js      ← end-to-end test: sign up, befriend, call, translate, hang up
└── public/
    ├── index.html       ← log in, friends, incoming call popup, call screen
    ├── app.js           ← auth, friends, WebRTC, mic (STT), speaker (TTS)
    └── style.css
```

## Known limits of the demo

- Translation is sentence by sentence. The listener hears a synthetic voice reading each translated sentence about 1–3 seconds after the speaker pauses.
- Speech-to-text and text-to-speech come from the browser. Quality depends on Chrome and on the voices installed on the device. Some devices have no Bengali voice; on those, the translated text is still shown.
- Calls are one-to-one. Users and friends are saved in a local JSON file (`data/db.json`), not a real database.
- The app must be open in a browser tab to receive calls (no push notifications yet).
- On Android Chrome, speech recognition and the call can fight over the microphone. Desktop Chrome works best.
