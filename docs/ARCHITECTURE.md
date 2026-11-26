# Architecture (v0.2: accounts, friends, calls)

## The three AI building blocks
Any speech translator, from this demo to a production app, is built from three steps:

| Step | What it does | In v0.1 | Production options |
|---|---|---|---|
| **STT** (speech-to-text / ASR) | Bengali audio → Bengali text | Chrome Web Speech API (`bn-IN`) | Streaming ASR APIs with Indian-language models (e.g. Google Cloud STT, Azure Speech, Sarvam AI, AI4Bharat/Bhashini models, Whisper-family) |
| **MT** (machine translation) | Bengali text → Hindi text | Groq (free tier) for sentences, Google (free, no key) for live captions and backup, or a mock for tests | Claude / other LLMs, Google Translate, IndicTrans2 |
| **TTS** (text-to-speech) | Hindi text → Hindi audio | Browser `speechSynthesis` (`hi-IN`) | Cloud neural TTS with Indian voices, voice cloning |

## Data flow
```
 User A (Bengali)                    Server (Node)                      User B (Hindi)
 ────────────────                    ─────────────                      ──────────────
 🎤 mic
  │ SpeechRecognition(bn-IN)
  ▼
 "আপনি কেমন আছেন?" ──{speech}──▶  room lookup → B is "hi"
                                    translate(text, bn, hi)
                     ◀──{self}──     "आप कैसे हैं?" ───{translated}──▶  show text
                                                                       speechSynthesis(hi-IN)
                                                                        🔊 speaker
```
The same path runs in reverse when B speaks.

## Accounts, friends and calls (v0.2)
- Users sign up with a username, password and **the language they speak**. Data lives in Postgres when `DATABASE_URL` is set (tables `users`, `sessions`, `friendships`, `friend_requests`; see `src/db.js`), otherwise in `data/db.json`. With Postgres every read and write goes straight to the database, so any number of server copies (redeploys, a laptop running `npm start`) always agree. Passwords are hashed with scrypt.
- Friends: send a request by username; the other user accepts. Only friends can call each other.
- Calls: the server rings the friend, then relays WebRTC offer/answer/ICE so the **real voice** flows peer-to-peer (STUN/TURN from `.env`). At the same time each browser runs speech recognition in its owner's language, and the server translates each sentence for the listener, whose browser speaks it aloud. The original voice plays at low volume by default (slider in the call screen).

## REST API (JSON, `Authorization: Bearer <token>` except register/login)
| method + path | body | result |
|---|---|---|
| `POST /api/register` | `username`, `password`, `displayName`, `lang` | `{ user, token }` |
| `POST /api/login` | `username`, `password` | `{ user, token }` |
| `POST /api/logout` | – | ends the session |
| `GET /api/me`, `PATCH /api/me` | `lang`, `displayName` | the current user |
| `GET /api/friends` | – | `{ friends[{...user, online}], incoming[], outgoing[] }` |
| `POST /api/friends/request` | `username` | `{ status: 'sent' \| 'friends', user }` |
| `POST /api/friends/respond` | `userId`, `accept` | accept or decline a request |
| `DELETE /api/friends/:id` | – | remove a friend |
| `GET /api/ice` | – | `{ iceServers }` for `RTCPeerConnection` |
| `GET /api/push/key` | – | `{ enabled, publicKey }` (VAPID) for Web Push |
| `POST /api/push/subscribe` | a `PushSubscription` (JSON) | this device gets call / friend-request notifications for the logged-in user |
| `POST /api/push/unsubscribe` | `endpoint` | stop notifications on this device (sent on log out) |
| `GET /api/languages` | – | the language registry |
| `GET /api/usage` | – | translations made today per provider, cache hits, backups used, and Groq's real limits (`requestsPerDay`, `requestsLeft`, `tokensPerMinute`) |

## WebSocket protocol (`/ws?token=<token>`, JSON messages)

**Client → Server**
| type | fields | meaning |
|---|---|---|
| `call:invite` | `to` (userId) | ring a friend. If that friend is already ringing you, this answers their call instead (both pressed Call at once) |
| `call:accept` | `callId` | answer a ringing call |
| `call:decline` | `callId` | reject a ringing call |
| `call:end` | `callId` | hang up (or cancel while ringing) |
| `call:resume` | `callId` | after a reconnect: re-attach this connection to the ongoing call |
| `ping` | – | heartbeat every 15 s (keeps proxies from closing the socket) |
| `rtc` | `callId`, `data` (`{sdp}` or `{candidate}`) | WebRTC signaling, relayed to the other side |
| `speech:partial` | `text` | the sentence so far while the speaker is still talking (sent about every 600 ms) for live captions |
| `speech` | `text` | one finished sentence from the speaker (only during an active call) |

**Server → Client**
| type | fields | meaning |
|---|---|---|
| `hello` | `user` | connected and logged in |
| `presence` | `userId`, `online` | a friend came online or went offline |
| `friends:changed` | – | refetch `/api/friends` |
| `call:ringing` | `callId`, `peer` | (caller) the friend's phone is ringing |
| `call:incoming` | `callId`, `from` | (callee) someone is calling you. Also re-sent to any of the callee's devices that connect while the call is still ringing |
| `call:accepted` | `callId`, `role` (`caller`/`callee`), `peer` | call is live; the `caller` sends the WebRTC offer |
| `call:peer-reconnecting` | `callId` | the other side lost its connection; the call is kept for `CALL_RECONNECT_GRACE_SECONDS` (default 20) |
| `call:resumed` | `callId` | the dropped side is back; translation continues |
| `pong` | – | reply to `ping` |
| `call:ended` | `callId?`, `reason`, `by?`, `peer?` | `declined`, `no-answer`, `busy`, `offline`, `hangup`, `disconnected`, `answered-elsewhere`, `not-friends`, `already-in-call`, `cancelled` (answered a call that had already ended) |
| `rtc` | `callId`, `data` | WebRTC signaling from the other side |
| `echo-ignored` | `text` | the speaker's mic picked up the translation their own phone just played, so it was not sent (echo loop guard) |
| `self` | `text`, `lang` | echo of what the speaker said (so they can check what was recognised) |
| `translated:partial` | `from`, `original`, `text` | live caption: translation of the sentence so far (not spoken aloud; stale ones are dropped) |
| `translated` | `from{...user}`, `original`, `text`, `ttsLang`, `ms` | translated sentence for the listener; `ms` = server-side latency |
| `error` | `error` | something went wrong |

## Why this design for a demo
- **No audio goes to the server.** Voice goes peer-to-peer (WebRTC); only short text reaches the server, which keeps it tiny and cheap.
- **Free STT and TTS from the browser**, so the only paid part is translation.
- **Swappable parts.** Each block sits behind a function, so moving to production means replacing one piece at a time.

## Incoming calls when the app is closed (Web Push)
A web page can't receive anything while the phone has it in the background or the screen is off. So, on `call:invite`, the server also sends a Web Push (`src/push.js`, VAPID keys in `.env`) to every device the callee turned notifications on for. The service worker (`public/sw.js`) shows "📞 X is calling"; tapping it opens the app, which reconnects, and the server re-sends `call:incoming` for the still-ringing call. A ringing call is no longer ended when the callee goes offline: the ring timer (`CALL_RING_SECONDS`) ends it as `no-answer`, and the notification becomes "Missed call". Friends who are offline *and* have no notifications get `call:ended` with reason `offline`.

## Making it feel real-time
- **Live captions:** while you talk, the sentence so far is translated (via `TRANSLATOR_LIVE`, default Google, which is fast) and shown to your friend as it grows.
- **Quick finish:** if your words stop changing for about 1 s, the browser finalises the sentence at once instead of waiting for Chrome's own pause detection, which can wait a long time when there is background noise. The final sentence is then spoken aloud.
- **Survives network blips:** if a phone's connection to the server drops mid-call, the voice keeps flowing over WebRTC and the call is held for a grace period while the app reconnects and sends `call:resume`.
- **No echo loops:** browser speech recognition has no echo cancellation, so it hears the translation the phone's own speaker plays. Three guards: (1) the server (`src/echo.js`) drops mic text that matches what that user heard in the last 15 s, or the same sentence repeated within 5 s; (2) the app ignores the mic while a translation plays and for 0.7 s after (if Chrome's speech engine gets stuck, it gives up after about the sentence's length), and, only when the friend's original voice is turned up, while the friend is talking. (Ignoring the mic whenever the friend's captions arrive threw away your own words when their phone picked up room noise.); (3) the friend's original voice is off by default, because playing it on a loudspeaker causes feedback screech.
- **Mic belongs to speech recognition:** sending the real voice over WebRTC is opt-in (`realVoice` setting). On Android only one consumer can hold the microphone, and if WebRTC holds it, speech recognition hears nothing.
- **Only your own language:** the friend's original voice is muted at the source (iPhones ignore volume), and every translation is checked to be in the listener's script (`isInLanguage` in `src/languages.js`). If a translator answers in the wrong language, the fallback translates it instead.
- **Fallback:** if the main translator (Groq) fails or is slower than `GROQ_TIMEOUT_MS`, `TRANSLATOR_FALLBACK` is used.

## Known trade-offs
- Sentence-level means the listener waits for the speaker to pause. Latency is roughly 1–3 s.
- The listener hears a robot voice, not the speaker's real voice or tone.
- Browser STT for Bengali needs a network connection and varies by device. Firefox and Safari support is weak.
