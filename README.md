# Bhasha Call 🗣️↔️🗣️

**Multi-language voice calling.** Sign up, add friends, and call them. You speak **English**, your friend hears **Hindi**, and when they reply in Hindi you hear English. Each person talks and listens only in their own language.

> Status: **v0.2 demo**. Accounts, friends and real WebRTC voice calls, with sentence-by-sentence translation on top. See `docs/ROADMAP.md`.

## How it works (in one line)

```
🎤 A speaks English → [Browser STT en-IN] → text → [Server: translate en→hi] → [B's browser TTS hi-IN] → 🔊 B hears Hindi
```
Optionally (computer + headphones), the real voice can also flow peer-to-peer over WebRTC.

## Run it (5 minutes)

Requirements: **Node.js 18+** and **Google Chrome** (it has the best speech support for Indian languages).

```bash
npm install
cp .env.example .env        # works as-is: free Google translation, no key
npm start                   # open http://localhost:3000
```

**Try it alone:** open http://localhost:3000 in Chrome. Sign up as one user (e.g. speaks English) in a normal window and another user (speaks Hindi) in an **Incognito** window (logins are remembered per browser). Add each other by username, accept the request, then press **📞 Call**.

**Important:** choose the language you actually **speak**. The microphone only listens for that language.

**Calls between different networks** (mobile data, other Wi-Fi) need a TURN server. Put `TURN_URLS`, `TURN_USERNAME` and `TURN_CREDENTIAL` in `.env` (free tier at https://www.metered.ca/stun-turn). On the same Wi-Fi, STUN alone usually works.

**Translation:** the default in `.env.example` is `TRANSLATOR=google`, which is free and needs no key. For more natural wording, create a free key at https://console.groq.com/keys and set `TRANSLATOR=groq` and `GROQ_API_KEY=...`. Live captions and the backup always use Google, so a call keeps working if Groq is slow or hits its free limit.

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
│   ├── store.js         ← users, sessions, friends (Postgres or JSON file)
│   ├── db.js            ← Postgres tables and writes
│   ├── push.js          ← push notifications for incoming calls
│   ├── echo.js          ← echo-loop guard (drops mic text that repeats what you just heard)
│   ├── translator.js    ← pluggable translators (groq, google, mock)
│   ├── languages.js     ← supported languages (add more here)
│   └── selftest.js      ← end-to-end test: sign up, befriend, call, translate, hang up
└── public/
    ├── index.html       ← log in, friends, incoming call popup, call screen
    ├── app.js           ← auth, friends, WebRTC, mic (STT), speaker (TTS)
    ├── sw.js            ← service worker: call notifications
    └── style.css
```

## Known limits of the demo

- Translation is sentence by sentence. The listener hears a synthetic voice reading each translated sentence about 1–3 seconds after the speaker pauses.
- Speech-to-text and text-to-speech come from the browser. Quality depends on Chrome and on the voices installed on the device. Some devices have no Bengali voice; on those, the translated text is still shown.
- Calls are one-to-one. Users and friends are saved in Postgres when `DATABASE_URL` is set, otherwise in a local JSON file (`data/db.json`).
- To ring when the app is closed, each person taps **🔔 Turn on call notifications** once (needs `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` in `.env`). On iPhone this only works after **Share → Add to Home Screen**, opening the app from that icon.
- On phones the microphone can be used by only one thing at a time, so by default the app does **not** send your real voice: speech recognition gets the mic, and your friend hears the translation. On a computer with headphones you can turn on "Also send my real voice".
