// Bhasha Call server.
// - REST API: sign up / log in, friends, ICE (STUN/TURN) config
// - WebSocket /ws: online presence, call signaling (ring / accept / hang up),
//   WebRTC offer/answer/ICE relay, and live translation of each spoken sentence
require('dotenv').config();
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const { LANGUAGES } = require('./languages');
const { translate, getUsage } = require('./translator');
const store = require('./store');
const echo = require('./echo');
const push = require('./push');

const RING_SECONDS = Number(process.env.CALL_RING_SECONDS) || 35;
const GRACE_SECONDS = Number(process.env.CALL_RECONNECT_GRACE_SECONDS) || 20;

// Never let one bad request take the whole server (and every call) down.
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
const validLang = (l) => Boolean(LANGUAGES[l]);

// ---------- HTTP API ----------------------------------------------------------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) {
    if (e instanceof store.StoreError) return res.status(e.status).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
};

const auth = wrap(async (req, res, next) => {
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  const user = await store.userByToken(token);
  if (!user) return res.status(401).json({ error: 'Not logged in' });
  req.user = user;
  req.token = token;
  next();
});

app.get('/api/languages', (_req, res) => res.json(LANGUAGES));

// How many translations were made today, and how much of Groq's free daily
// limit is left (Groq reports the real number on every request).
app.get('/api/usage', auth, (_req, res) => res.json(getUsage()));

app.post('/api/register', wrap(async (req, res) => res.json(await store.register(req.body, validLang))));
app.post('/api/login', wrap(async (req, res) => res.json(await store.login(req.body))));
app.post('/api/logout', auth, wrap(async (req, res) => { await store.logout(req.token); res.json({ ok: true }); }));

// Push notifications: the phone gets "X is calling" even when the app is closed.
app.get('/api/push/key', (_req, res) => res.json({ enabled: push.enabled, publicKey: push.publicKey }));
app.post('/api/push/subscribe', auth, wrap(async (req, res) => {
  await store.savePushSub(req.user.id, req.body);
  res.json({ ok: true });
}));
app.post('/api/push/unsubscribe', auth, wrap(async (req, res) => {
  await store.deletePushSub(req.body.endpoint);
  res.json({ ok: true });
}));

app.get('/api/me', auth, (req, res) => res.json(store.publicUser(req.user)));
app.patch('/api/me', auth, wrap(async (req, res) => {
  const user = await store.updateUser(req.user.id, req.body, validLang);
  (await store.friendIds(user.id)).forEach((id) => notify(id, { type: 'friends:changed' }));
  res.json(user);
}));

app.get('/api/friends', auth, wrap(async (req, res) => {
  const data = await store.listFriends(req.user.id);
  data.friends = data.friends.map((f) => ({ ...f, online: isOnline(f.id) }));
  res.json(data);
}));
app.post('/api/friends/request', auth, wrap(async (req, res) => {
  const result = await store.sendRequest(req.user.id, req.body.username);
  notify(result.user.id, { type: 'friends:changed' });
  if (result.status === 'sent') {
    push.pushTo(result.user.id, { type: 'friend-request', from: req.user.displayName }, { ttl: 24 * 3600, urgency: 'normal' })
      .catch((e) => console.warn('push failed:', e.message));
  }
  res.json(result);
}));
app.post('/api/friends/respond', auth, wrap(async (req, res) => {
  await store.respondRequest(req.user.id, req.body.userId, Boolean(req.body.accept));
  notify(req.body.userId, { type: 'friends:changed' });
  res.json({ ok: true });
}));
app.delete('/api/friends/:id', auth, wrap(async (req, res) => {
  await store.removeFriend(req.user.id, req.params.id);
  notify(req.params.id, { type: 'friends:changed' });
  res.json({ ok: true });
}));

// STUN/TURN servers for WebRTC. TURN relays audio when two people are on
// networks that can't connect directly (mobile data, strict Wi-Fi).
const splitList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
app.get('/api/ice', auth, (req, res) => {
  const iceServers = [];
  const stun = splitList(process.env.STUN_URLS || 'stun:stun.l.google.com:19302');
  if (stun.length) iceServers.push({ urls: stun });
  const turn = splitList(process.env.TURN_URLS);
  if (turn.length) {
    if (process.env.TURN_SECRET) {
      // Time-limited credentials (coturn "REST API" / use-auth-secret style).
      const username = `${Math.floor(Date.now() / 1000) + 3600}:${req.user.id}`;
      const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
      iceServers.push({ urls: turn, username, credential });
    } else if (process.env.TURN_USERNAME) {
      iceServers.push({ urls: turn, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    }
  }
  res.json({ iceServers });
});

// ---------- WebSocket: presence + calls + translation ----------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const sockets = new Map(); // userId -> Set<ws>   (a user may have several tabs open)
const calls = new Map();   // callId -> { id, caller, callee, callerWs, calleeWs, state, timer, startedAt }
const userCall = new Map(); // userId -> callId    (busy check)

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}
function notify(userId, msg) { (sockets.get(userId) || []).forEach((ws) => send(ws, msg)); }
function isOnline(userId) { return (sockets.get(userId)?.size || 0) > 0; }

function endCall(call, reason, endedBy) {
  if (!calls.has(call.id)) return;
  clearTimeout(call.timer);
  clearTimeout(call.graceTimer);
  calls.delete(call.id);
  echo.forget(call.caller);
  echo.forget(call.callee);
  userCall.delete(call.caller);
  userCall.delete(call.callee);
  const msg = { type: 'call:ended', callId: call.id, reason, by: endedBy };
  if (call.state === 'ringing') {
    // Replace the "is calling" notification with "Missed call" (or remove it).
    push.pushTo(call.callee, { type: 'call-ended', callId: call.id, from: call.callerName, missed: reason !== 'declined' }, { ttl: 600 })
      .catch((e) => console.warn('push failed:', e.message));
  }
  send(call.callerWs, msg);
  if (call.calleeWs) send(call.calleeWs, msg);
  else notify(call.callee, msg); // still ringing on every tab of the callee
}

function peerSocketOf(call, ws) {
  if (call.state !== 'active') return null;
  if (ws === call.callerWs) return call.calleeWs;
  if (ws === call.calleeWs) return call.callerWs;
  return null;
}

function activeCallOf(ws) {
  const call = calls.get(userCall.get(ws.userId));
  return call && peerSocketOf(call, ws) ? call : null;
}

const handlers = {
  async 'call:invite'(ws, msg) {
    const me = await store.getUser(ws.userId);
    const to = await store.getUser(msg.to);
    if (!to || !(await store.areFriends(me.id, to.id))) {
      return send(ws, { type: 'call:ended', reason: 'not-friends', peer: store.publicUser(to) });
    }
    // Both pressed Call at the same moment: the friend's call is already
    // ringing for me, so calling them back just answers it.
    const ringingForMe = calls.get(userCall.get(me.id));
    if (ringingForMe && ringingForMe.state === 'ringing' && ringingForMe.caller === to.id && ringingForMe.callee === me.id) {
      return handlers['call:accept'](ws, { callId: ringingForMe.id });
    }
    if (userCall.has(me.id)) return send(ws, { type: 'call:ended', reason: 'already-in-call', peer: store.publicUser(to) });
    const canPush = push.enabled && (await store.pushSubsFor(to.id)).length > 0;
    if (!isOnline(to.id) && !canPush) return send(ws, { type: 'call:ended', reason: 'offline', peer: store.publicUser(to) });
    if (userCall.has(to.id)) return send(ws, { type: 'call:ended', reason: 'busy', peer: store.publicUser(to) });

    const call = { id: crypto.randomUUID(), caller: me.id, callee: to.id, callerWs: ws, calleeWs: null, state: 'ringing' };
    call.timer = setTimeout(() => endCall(call, 'no-answer'), RING_SECONDS * 1000);
    calls.set(call.id, call);
    userCall.set(me.id, call.id);
    userCall.set(to.id, call.id);
    send(ws, { type: 'call:ringing', callId: call.id, peer: store.publicUser(to) });
    call.callerName = me.displayName;
    call.callerPublic = store.publicUser(me);
    notify(to.id, { type: 'call:incoming', callId: call.id, from: call.callerPublic });
    // Also wake their phone up, in case the app is closed or in the background.
    if (canPush) {
      push.pushTo(to.id, { type: 'call', callId: call.id, from: me.displayName }, { ttl: RING_SECONDS })
        .catch((e) => console.warn('push failed:', e.message));
    }
  },

  async 'call:accept'(ws, msg) {
    const call = calls.get(msg.callId);
    if (!call || call.callee !== ws.userId || call.state !== 'ringing') {
      // Too late (caller hung up, or answered on another device): don't leave
      // this phone stuck on "Connecting…".
      if (!call || call.state !== 'active' || call.calleeWs !== ws) {
        send(ws, { type: 'call:ended', callId: msg.callId, reason: 'cancelled' });
      }
      return;
    }
    clearTimeout(call.timer);
    call.state = 'active';
    call.calleeWs = ws;
    call.startedAt = Date.now();
    // stop ringing on the callee's other tabs
    (sockets.get(call.callee) || []).forEach((s) => {
      if (s !== ws) send(s, { type: 'call:ended', callId: call.id, reason: 'answered-elsewhere' });
    });
    // `role` tells each app who sends the WebRTC offer (needed when both called at once).
    const [callerUser, calleeUser] = await Promise.all([store.getUser(call.caller), store.getUser(call.callee)]);
    send(call.callerWs, { type: 'call:accepted', callId: call.id, role: 'caller', peer: store.publicUser(calleeUser) });
    send(ws, { type: 'call:accepted', callId: call.id, role: 'callee', peer: store.publicUser(callerUser) });
  },

  'call:decline'(ws, msg) {
    const call = calls.get(msg.callId);
    if (call && call.callee === ws.userId && call.state === 'ringing') endCall(call, 'declined', ws.userId);
  },

  'call:end'(ws, msg) {
    const call = calls.get(msg.callId);
    if (call && (call.caller === ws.userId || call.callee === ws.userId)) endCall(call, 'hangup', ws.userId);
  },

  // The app lost its connection during a call and has reconnected.
  'call:resume'(ws, msg) {
    const call = calls.get(msg.callId);
    const side = call && (call.caller === ws.userId ? 'callerWs' : call.callee === ws.userId ? 'calleeWs' : null);
    if (!call || !side || call.state !== 'active') {
      return send(ws, { type: 'call:ended', callId: msg.callId, reason: 'disconnected' });
    }
    call[side] = ws;
    const otherWs = side === 'callerWs' ? call.calleeWs : call.callerWs;
    if (call.callerWs && call.calleeWs) clearTimeout(call.graceTimer);
    send(ws, { type: 'call:resumed', callId: call.id });
    send(otherWs, { type: 'call:resumed', callId: call.id });
  },

  // App-level heartbeat from the browser; keeps proxies from closing the socket.
  ping(ws) { send(ws, { type: 'pong' }); },

  // WebRTC offer / answer / ICE candidate, passed straight to the other side.
  rtc(ws, msg) {
    const call = calls.get(msg.callId);
    const peer = call && peerSocketOf(call, ws);
    if (peer) send(peer, { type: 'rtc', callId: call.id, data: msg.data });
  },

  // One finished sentence from the speaker -> translate -> the listener.
  // Live caption: the sentence so far, while the speaker is still talking.
  // Only the newest partial is delivered; stale ones are dropped.
  async 'speech:partial'(ws, msg) {
    const text = String(msg.text || '').trim().slice(0, 1000);
    const call = activeCallOf(ws);
    if (!text || !call) return;
    if (echo.isEcho(ws.userId, text, { final: false })) return;
    const seq = (ws.partialSeq = (ws.partialSeq || 0) + 1);
    const peerWs = peerSocketOf(call, ws);
    const [me, peer] = await Promise.all([store.getUser(ws.userId), store.getUser(peerWs.userId)]);
    try {
      const translated = await translate(text, me.lang, peer.lang, { live: true });
      if (seq !== ws.partialSeq) return; // a newer partial or the final sentence arrived
      send(peerWs, { type: 'translated:partial', from: store.publicUser(me), original: text, text: translated });
    } catch { /* captions are best-effort */ }
  },

  async speech(ws, msg) {
    const text = String(msg.text || '').trim().slice(0, 1000);
    const call = activeCallOf(ws);
    if (!text || !call) return;
    ws.partialSeq = (ws.partialSeq || 0) + 1; // cancel any caption still being translated
    if (echo.isEcho(ws.userId, text)) {
      // Their mic picked up the translation their own phone just spoke.
      return send(ws, { type: 'echo-ignored', text });
    }
    const peerWs = peerSocketOf(call, ws);
    const [me, peer] = await Promise.all([store.getUser(ws.userId), store.getUser(peerWs.userId)]);
    const started = Date.now();
    send(ws, { type: 'self', text, lang: me.lang });
    try {
      const translated = await translate(text, me.lang, peer.lang);
      echo.rememberHeard(peer.id, translated); // the listener's phone will speak this
      send(peerWs, {
        type: 'translated',
        from: store.publicUser(me),
        original: text,
        text: translated,
        ttsLang: LANGUAGES[peer.lang].code,
        ms: Date.now() - started,
      });
    } catch (err) {
      console.error('translate failed:', err.message);
      send(ws, { type: 'error', error: 'Translation failed: ' + err.message });
    }
  },
};

const notifyFriends = (userId, msg) => store.friendIds(userId)
  .then((ids) => ids.forEach((id) => notify(id, msg)))
  .catch((e) => console.error('notify friends failed:', e.message));

wss.on('connection', (ws, req) => {
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  ws.on('error', (err) => console.warn('ws error:', err.message));
  // Messages that arrive while we check the login (e.g. call:resume right
  // after a reconnect) wait here instead of being lost.
  const early = [];
  ws.on('message', (raw) => {
    ws.isAlive = true;
    if (ws.dispatch) ws.dispatch(raw); else early.push(raw);
  });
  ws.flushEarly = () => early.splice(0).forEach((raw) => ws.dispatch(raw));
  store.userByToken(token)
    .catch((e) => { console.error('ws login check failed:', e.message); return null; })
    .then((user) => {
      if (!user) { send(ws, { type: 'error', error: 'Not logged in' }); return ws.close(4001, 'unauthorized'); }
      if (ws.readyState !== ws.OPEN) return; // closed while we were checking
      onAuthenticated(ws, user);
    });
});

function onAuthenticated(ws, user) {
  ws.userId = user.id;
  const firstSocket = !isOnline(user.id);
  if (!sockets.has(user.id)) sockets.set(user.id, new Set());
  sockets.get(user.id).add(ws);
  if (firstSocket) notifyFriends(user.id, { type: 'presence', userId: user.id, online: true });
  send(ws, { type: 'hello', user: store.publicUser(user) });
  const ringing = calls.get(userCall.get(user.id));
  if (ringing && ringing.state === 'ringing' && ringing.callee === user.id) {
    send(ws, { type: 'call:incoming', callId: ringing.id, from: ringing.callerPublic });
  }

  // keep-alive so proxies/tunnels don't drop idle sockets
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.dispatch = async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const handler = handlers[msg.type];
    if (handler) {
      try { await handler(ws, msg); } catch (e) { console.error(msg.type, e); }
    }
  };
  ws.flushEarly();

  ws.on('close', (code, reason) => {
    console.log(`ws closed for @${user.username} (code ${code}${reason?.length ? ', ' + reason : ''})`);
    const set = sockets.get(user.id);
    set?.delete(ws);
    const call = calls.get(userCall.get(user.id));
    if (call && (call.callerWs === ws || call.calleeWs === ws)) {
      if (call.state === 'active') {
        // Don't hang up on a short network blip: the voice keeps flowing over
        // WebRTC; give the app GRACE seconds to reconnect and send call:resume.
        const side = call.callerWs === ws ? 'callerWs' : 'calleeWs';
        call[side] = null;
        const otherWs = side === 'callerWs' ? call.calleeWs : call.callerWs;
        send(otherWs, { type: 'call:peer-reconnecting', callId: call.id });
        clearTimeout(call.graceTimer);
        call.graceTimer = setTimeout(() => endCall(call, 'disconnected', user.id), GRACE_SECONDS * 1000);
      } else {
        endCall(call, 'disconnected', user.id); // caller left while ringing
      }
    }
    if (!set || set.size === 0) {
      sockets.delete(user.id);
      notifyFriends(user.id, { type: 'presence', userId: user.id, online: false });
    }
  });
}

// Ping every 15 s; drop a socket only after 3 silent rounds (~45 s), so a
// briefly frozen phone tab isn't cut off.
const pingTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    ws.missed = ws.isAlive === false ? (ws.missed || 0) + 1 : 0;
    if (ws.missed >= 3) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 15000);
wss.on('close', () => clearInterval(pingTimer));

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  // The WebSocketServer re-emits the HTTP server's errors, so handle both.
  const onListenError = (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${PORT} is already in use. Bhasha Call (or another app) is probably already running.`);
      console.error(`  - Open http://localhost:${PORT} if it is Bhasha Call, or`);
      console.error(`  - stop the other program, or`);
      console.error(`  - use another port:  set PORT=3001 in .env\n`);
      process.exit(1);
    }
    throw err;
  };
  server.on('error', onListenError);
  wss.on('error', () => {}); // already reported by the server handler above
  store.init()
    .then(() => server.listen(PORT, () => {
      console.log(`Bhasha Call running on http://localhost:${PORT}  (translator: ${process.env.TRANSLATOR || 'mock'})`);
    }))
    .catch((err) => {
      console.error('Could not open the database:', err.message);
      process.exit(1);
    });
}

module.exports = { server };
