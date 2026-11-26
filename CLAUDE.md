# CLAUDE.md: guide for AI agents working on this repo

Read this file first. Then read `docs/ARCHITECTURE.md` before changing code, and `docs/ROADMAP.md` before starting a new feature.

## What this project is
Bhasha Call is a voice-calling app where two people who speak different languages (first target: **Bengali ↔ Hindi**) can talk to each other. Each person speaks and hears only their own language. The current code is a **v0.1 demo** that uses a sentence-level pipeline:
`browser STT → WebSocket → server translate → WebSocket → browser TTS`.

## Commands
- `npm install`: install dependencies
- `npm start`: run the server on http://localhost:3000
- `npm run dev`: run with auto-reload
- `npm test`: end-to-end self-test of the server (mock translator, no mic or API key). **It must pass before you finish any task.**
- `npm run test:browser`: two real Chrome windows sign up, befriend and call each other (ring, answer, translate, hang up, decline, cancel, call at once). **Run it after any change to `public/`**: `npm test` can't see browser errors. Needs Chrome (`CHROME_PATH` if not in the usual place).

## Code map
| File | Responsibility |
|---|---|
| `src/server.js` | HTTP static server, WebSocket `/ws`, rooms (max 2), message routing |
| `src/store.js` | Users, sessions, friends (all functions async). Postgres when `DATABASE_URL` is set, else a JSON file |
| `src/db.js` | Postgres connection, tables, transactions, one-time import from the old JSON file |
| `src/push.js` | Web Push (VAPID): wakes the callee's phone for calls and friend requests |
| `public/sw.js` | Service worker: shows call / missed-call / friend-request notifications, opens the app on tap |
| `src/echo.js` | Echo-loop guard: drops mic text that repeats what the user just heard |
| `src/translator.js` | `translate(text, from, to)`. Providers are chosen with the `TRANSLATOR` env var |
| `src/languages.js` | Language registry: key → `{ code (BCP-47), name, native }` |
| `public/app.js` | Join flow, SpeechRecognition, WebSocket client, speechSynthesis, chat log |
| `src/selftest.js` | Two fake clients (bn and hi) check that a translated message arrives |

## Rules
1. **Keep providers pluggable.** STT, translation and TTS must each sit behind a small interface, so a provider can be swapped with one env var. Never hard-code a vendor inside `server.js` or `app.js`.
2. **The message protocol is a contract.** If you add or change a WebSocket message type, update the protocol table in `docs/ARCHITECTURE.md` in the same change.
3. **Languages live only in `src/languages.js`.** Adding a language should mean adding one entry there.
4. **Secrets come from `.env` only.** Never commit `.env` and never send API keys to the browser.
5. **Keep it simple.** This is a demo: plain JS, no build step, no framework unless a roadmap phase calls for one.
6. **Latency matters.** Log or show timings (`ms` field) for anything on the speak→hear path.
7. Test with real Indian-language text (Bengali `বাংলা` and Devanagari `हिन्दी`), not only English.

## Adding a translation provider
1. Write `async function xxxTranslate(text, from, to)` in `src/translator.js`.
2. Register it in `PROVIDERS`.
3. Add any env vars it needs to `.env.example`, with comments.
4. Document it in the README "Run it" section.

## Definition of done
- `npm test` passes, and `npm run test:browser` passes if anything in `public/` changed.
- Manual check: two Chrome windows (bn and hi) in the same room can exchange messages both ways.
- Docs are updated if behaviour or the protocol changed.
