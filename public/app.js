// Bhasha Call - browser client.
// Accounts + friends + WebRTC voice calls with live translation.
// During a call, per sentence:
//   mic -> SpeechRecognition (my language) -> server translate -> friend's
//   browser -> speechSynthesis (their language)
// The real voice also flows peer-to-peer over WebRTC (volume slider, low by default).
const $ = (id) => document.getElementById(id);

// localStorage keeps you logged in after closing the tab. (To test two users
// on one computer, use a normal window plus an Incognito window.)
let token = localStorage.getItem('token');
let me = null;
let languages = {};
let ws = null;
let friendsData = { friends: [], incoming: [], outgoing: [] };

// call state
let call = null;           // { id, peer, role: 'caller'|'callee', active }
let incoming = null;       // { callId, from }
let pc = null, localStream = null, iceServers = [], pendingCandidates = [];
let rtcQueue = Promise.resolve();
let recognition = null, micMuted = false, ttsBusy = 0, interimEl = null;
let callTimer = null, ringTimer = null, audioCtx = null;

// ---------- small helpers ----------------------------------------------------
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node[k] = v;
  }
  children.flat().forEach((c) => node.append(c));
  return node;
}
const langName = (key) => languages[key]?.name || key;
const initial = (u) => (u.displayName || u.username || '?').trim().charAt(0).toUpperCase();
function show(id, on) { $(id).classList.toggle('hidden', !on); }

let toastTimer;
function toast(text, ms = 4000) {
  $('toast').textContent = text;
  show('toast', true);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => show('toast', false), ms);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && token && !path.startsWith('/api/login')) logoutLocal();
    throw new Error(data.error || res.statusText);
  }
  return data;
}

function wsSend(msg) { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }

// ---------- start-up ---------------------------------------------------------
(async function init() {
  languages = await api('/api/languages');
  const options = Object.entries(languages)
    .map(([k, l]) => `<option value="${k}">${l.native} (${l.name})</option>`).join('');
  $('authLang').innerHTML = options;
  $('myLang').innerHTML = options;
  speechSynthesis.getVoices(); // start loading voices early

  if (token) {
    try { me = await api('/api/me'); return enterApp(); } catch { /* fall through */ }
  }
  showAuth();
})();

// ---------- auth -------------------------------------------------------------
let signup = false;
function setAuthMode(isSignup) {
  signup = isSignup;
  $('tabLogin').classList.toggle('active', !signup);
  $('tabSignup').classList.toggle('active', signup);
  $('tabLogin').setAttribute('aria-selected', !signup);
  $('tabSignup').setAttribute('aria-selected', signup);
  document.querySelectorAll('.signupOnly').forEach((n) => n.classList.toggle('hidden', !signup));
  $('authSubmit').textContent = signup ? 'Create account' : 'Log in';
  $('authPass').autocomplete = signup ? 'new-password' : 'current-password';
  $('authError').textContent = '';
}
// Show / hide the password while typing it.
function setPasswordVisible(visible) {
  $('authPass').type = visible ? 'text' : 'password';
  $('pwToggle').textContent = visible ? '🙈 Hide' : '👁 Show';
  $('pwToggle').setAttribute('aria-pressed', visible);
  $('pwToggle').setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
}
$('pwToggle').onclick = () => {
  setPasswordVisible($('authPass').type === 'password');
  $('authPass').focus();
};

$('tabLogin').onclick = () => setAuthMode(false);
$('tabSignup').onclick = () => setAuthMode(true);

function showAuth() {
  show('authView', true);
  show('homeView', false);
  show('callView', false);
  show('meBox', false);
}

$('authForm').onsubmit = async (e) => {
  e.preventDefault();
  $('authError').textContent = '';
  const body = { username: $('authUser').value, password: $('authPass').value };
  if (signup) Object.assign(body, { displayName: $('authName').value, lang: $('authLang').value });
  try {
    const res = await api(signup ? '/api/register' : '/api/login', { method: 'POST', body });
    token = res.token;
    me = res.user;
    localStorage.setItem('token', token);
    $('authPass').value = '';
    setPasswordVisible(false);
    enterApp();
  } catch (err) {
    $('authError').textContent = err.message;
  }
};

$('logoutBtn').onclick = async () => {
  if (call) hangUp();
  // Stop this phone getting calls for the account that is logging out.
  try {
    const sub = await (await navigator.serviceWorker?.ready)?.pushManager.getSubscription();
    if (sub) await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
  } catch {}
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  logoutLocal();
};

function logoutLocal() {
  token = null;
  me = null;
  localStorage.removeItem('token');
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  showAuth();
}

function enterApp() {
  show('authView', false);
  show('homeView', !call);
  show('meBox', true);
  renderMe();
  connectWs();
  loadFriends();
  loadUsage();
  setupNotifications();
  // Opened from a "… is calling" notification: the server re-sends the ringing
  // call as soon as we connect, so just tidy the address bar.
  if (location.search.includes('call=')) history.replaceState(null, '', '/');
}

// ---------- call notifications (Web Push) -------------------------------------
// With these on, the phone shows "X is calling" even when the app is closed or
// the screen is off. Browsers only allow asking after a tap, hence the button.
const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('sw', e));

function base64ToBytes(b64) {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function subscribePush() {
  const { enabled, publicKey } = await api('/api/push/key');
  if (!enabled) throw new Error('Notifications are not set up on the server yet.');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64ToBytes(publicKey) });
  await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
}

async function setupNotifications() {
  const say = (text, showButton) => {
    $('notifText').textContent = text;
    show('notifBtn', showButton);
  };
  if (!pushSupported) {
    return say('This browser can’t show call notifications. Keep Bhasha Call open on screen to receive calls. (On iPhone: Share → Add to Home Screen, then open it from there.)', false);
  }
  const { enabled } = await api('/api/push/key').catch(() => ({ enabled: false }));
  if (!enabled) return say('Calls ring while Bhasha Call is open on screen.', false);
  if (Notification.permission === 'denied') {
    return say('Notifications are blocked. Allow them in your browser’s site settings (🔒 icon next to the address) so calls can ring when the app is closed.', false);
  }
  if (Notification.permission === 'granted') {
    try { await subscribePush(); return say('✅ On: your phone will ring even when Bhasha Call is closed.', false); }
    catch (e) { return say('Could not turn on notifications: ' + e.message, true); }
  }
  say('Turn this on so your phone rings when a friend calls, even if Bhasha Call is closed.', true);
}

$('notifBtn').onclick = async () => {
  try {
    const result = await Notification.requestPermission();
    if (result !== 'granted') return setupNotifications();
    await subscribePush();
    toast('🔔 Call notifications are on.');
  } catch (e) { toast('Could not turn on notifications: ' + e.message); }
  setupNotifications();
};

// Phones only play sound after a tap on the page. Unlock the ringtone's audio
// on the first tap so an incoming call can actually be heard.
function unlockAudio() {
  try {
    audioCtx = audioCtx || new AudioContext();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* no Web Audio */ }
}
document.addEventListener('pointerdown', unlockAudio, { passive: true });
document.addEventListener('keydown', unlockAudio);

function renderMe() {
  $('meName').textContent = me.displayName;
  $('meUser').textContent = '@' + me.username;
  $('myLang').value = me.lang;
}

$('myLang').onchange = async () => {
  try {
    me = await api('/api/me', { method: 'PATCH', body: { lang: $('myLang').value } });
    toast(`Your language is now ${langName(me.lang)}. Speak ${langName(me.lang)} on calls.`);
    if (call?.active) { restartRecognition(); renderCallLangs(); }
  } catch (err) { toast(err.message); }
};

// ---------- websocket --------------------------------------------------------
// If the connection to the server drops during a call, the voice keeps going
// over WebRTC; we reconnect fast and send call:resume so translation continues.
let heartbeat = null, reconnectDelay = 500;
function connectWs() {
  if (ws) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
  ws.onmessage = (e) => handle(JSON.parse(e.data));
  ws.onopen = () => {
    reconnectDelay = 500;
    // A popup from before the reconnect may be out of date; if that call is
    // still ringing, the server announces it again right away.
    if (incoming) { incoming = null; show('incoming', false); stopRingtone(); }
    clearInterval(heartbeat);
    heartbeat = setInterval(() => wsSend({ type: 'ping' }), 15000);
    if (call?.active && call.id) wsSend({ type: 'call:resume', callId: call.id });
  };
  ws.onclose = (e) => {
    ws = null;
    clearInterval(heartbeat);
    console.warn('server connection closed', e.code, e.reason);
    if (e.code === 4001) { if (call) endCallLocal(); return logoutLocal(); }
    if (call?.active) setCallNotice('⏳ Your connection dropped. Reconnecting…');
    else if (call) endCallLocal('Connection lost. Call ended.');
    if (token) setTimeout(() => { if (token) { connectWs(); loadFriends(); } }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 4000);
  };
}

// A temporary message shown instead of the call timer (e.g. reconnecting).
function setCallNotice(text) {
  if (!call) return;
  call.notice = text || null;
  if (text) setCallStatus(text);
  else if (!callTimer) setCallStatus('Connecting audio…');
}

function handle(msg) {
  switch (msg.type) {
    case 'presence': {
      const f = friendsData.friends.find((x) => x.id === msg.userId);
      if (f) { f.online = msg.online; renderFriends(); }
      break;
    }
    case 'friends:changed': loadFriends(); break;
    case 'call:ringing':
      if (call && !call.id) { call.id = msg.callId; setCallStatus('Ringing…'); }
      // We hung up before the server even started ringing: cancel it now.
      else if (!call || call.id !== msg.callId) wsSend({ type: 'call:end', callId: msg.callId });
      break;
    case 'call:incoming': onIncoming(msg); break;
    case 'call:accepted': onAccepted(msg); break;
    case 'call:ended': onEnded(msg); break;
    case 'call:peer-reconnecting':
      if (call?.id === msg.callId) setCallNotice(`⏳ ${call.peer.displayName}'s connection dropped. Waiting for them to come back…`);
      break;
    case 'call:resumed':
      if (call?.id === msg.callId) { setCallNotice(null); startRecognition(); }
      break;
    case 'pong': break;
    case 'rtc': rtcQueue = rtcQueue.then(() => onRtc(msg.data)).catch((e) => console.error(e)); break;
    case 'self': clearInterim(); addMsg('me', msg.text, 'You said'); break;
    case 'translated:partial':
      theyTalkedAt = Date.now();
      showTheirCaption(msg.text, msg.original);
      break;
    case 'echo-ignored':
      setMicStatus('🎧 Your mic picked up the translation from your speaker, so it was ignored. Headphones work best.');
      break;
    case 'translated':
      theyTalkedAt = Date.now();
      clearTheirCaption();
      addMsg('them', msg.text, `${msg.from.displayName} said: “${msg.original}” · ${msg.ms} ms`);
      if ($('autoSpeak').checked) speak(msg.text, msg.ttsLang);
      break;
    case 'error': toast('⚠️ ' + msg.error); break;
  }
}

$('realVoice').checked = sendRealVoice();
$('realVoice').onchange = () => localStorage.setItem('realVoice', $('realVoice').checked ? '1' : '0');

// ---------- usage today --------------------------------------------------------
async function loadUsage() {
  let u;
  try { u = await api('/api/usage'); } catch { return; }
  const n = (x) => Number(x || 0).toLocaleString('en-IN');
  const lim = u.groqLimits || {};
  const rows = [];
  if (u.translator === 'groq' || u.calls.groq || lim.requestsPerDay) {
    rows.push(`Groq (spoken sentences): ${n(u.calls.groq)} today` +
      (lim.requestsPerDay ? ` · ${n(lim.requestsLeft)} of ${n(lim.requestsPerDay)} left` : ''));
  }
  rows.push(`Google (live captions${u.translator === 'groq' ? ' + backup' : ''}): ${n(u.calls.google)} today`);
  if (u.fallbacks) rows.push(`Backup used ${n(u.fallbacks)} time${u.fallbacks === 1 ? '' : 's'} (Groq was slow or at its limit)`);
  if (u.cacheHits) rows.push(`Answered from memory (free): ${n(u.cacheHits)}`);
  if (lim.tokensPerMinute) rows.push(`Groq speed limit: about ${n(Math.floor(lim.tokensPerMinute / 180))} sentences per minute`);
  $('usage').replaceChildren(...rows.map((t) => el('li', {}, t)));
}
setInterval(() => { if (me && !call) loadUsage(); }, 60000);

// ---------- friends ----------------------------------------------------------
async function loadFriends() {
  try { friendsData = await api('/api/friends'); renderFriends(); } catch (err) { console.error(err); }
}

// Safety net: friend requests normally appear instantly (the server sends
// "friends:changed"), but that live message can be missed, e.g. while Railway
// switches to a new version. So also refresh every 10 s and when the app is
// opened again.
setInterval(() => { if (me && document.visibilityState === 'visible') loadFriends(); }, 10000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && me) { loadFriends(); loadUsage(); }
});

function renderFriends() {
  const { friends, incoming: reqs, outgoing } = friendsData;
  friends.sort((a, b) => (b.online - a.online) || a.displayName.localeCompare(b.displayName));

  $('friends').replaceChildren(...friends.map((f) => el('li', { class: 'item' },
    el('div', { class: 'avatar' + (f.online ? ' online' : '') }, initial(f)),
    el('div', { class: 'who' },
      el('div', { class: 'name' }, f.displayName),
      el('div', { class: 'muted' }, `@${f.username} · speaks ${langName(f.lang)} · ${f.online ? 'online' : 'offline'}`)),
    el('button', {
      // Offline friends can still be called: their phone gets a notification
      // if they turned call notifications on (the server says if they can't).
      class: 'primary', disabled: Boolean(call),
      title: `Call ${f.displayName}`,
      onclick: () => startCall(f),
    }, '📞 Call'),
    el('button', {
      class: 'link', title: 'Remove friend',
      onclick: async () => {
        if (!confirm(`Remove ${f.displayName} from your friends?`)) return;
        await api(`/api/friends/${f.id}`, { method: 'DELETE' }).catch((e) => toast(e.message));
        loadFriends();
      },
    }, 'Remove'),
  )));
  show('noFriends', friends.length === 0);

  $('requests').replaceChildren(...reqs.map((r) => el('li', { class: 'item' },
    el('div', { class: 'avatar' }, initial(r)),
    el('div', { class: 'who' },
      el('div', { class: 'name' }, r.displayName),
      el('div', { class: 'muted' }, `@${r.username} · speaks ${langName(r.lang)}`)),
    el('button', { onclick: () => respond(r.id, false) }, 'Decline'),
    el('button', { class: 'primary', onclick: () => respond(r.id, true) }, 'Accept'),
  )));
  show('requestsCard', reqs.length > 0);

  $('pendingOut').textContent = outgoing.length
    ? 'Waiting for: ' + outgoing.map((u) => '@' + u.username).join(', ')
    : '';
}

async function respond(userId, accept) {
  try { await api('/api/friends/respond', { method: 'POST', body: { userId, accept } }); }
  catch (err) { toast(err.message); }
  loadFriends();
}

$('addForm').onsubmit = async (e) => {
  e.preventDefault();
  const username = $('addUser').value.trim();
  try {
    const res = await api('/api/friends/request', { method: 'POST', body: { username } });
    $('addMsg').textContent = res.status === 'friends'
      ? `You and ${res.user.displayName} are now friends.`
      : `Request sent to @${res.user.username}. They'll see it when they open the app.`;
    $('addUser').value = '';
    loadFriends();
  } catch (err) { $('addMsg').textContent = err.message; }
};

// ---------- calling ----------------------------------------------------------
// Sending my real voice over WebRTC is OFF by default: on Android phones the
// microphone can be used by only one thing at a time, and if WebRTC holds it,
// speech recognition hears nothing (so nothing gets translated). With it off,
// speech recognition has the mic to itself; the friend hears the translation.
// (a function declaration, so it can be used anywhere in this file)
function sendRealVoice() { return localStorage.getItem('realVoice') === '1'; }

async function prepareMedia() {
  localStream = null;
  if (sendRealVoice()) {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  }
  iceServers = (await api('/api/ice')).iceServers;
}

async function startCall(friend) {
  if (call) return;
  call = { id: null, peer: friend, role: 'caller', active: false };
  openCallView();
  setCallStatus('Calling…');
  try { await prepareMedia(); }
  catch (err) { return endCallLocal('Could not start the call: ' + err.message); }
  if (!call) return; // hung up while asking for mic
  wsSend({ type: 'call:invite', to: friend.id });
}

function onIncoming(msg) {
  if (call) return; // busy (the server normally prevents this)
  if (incoming && incoming.callId === msg.callId) return; // same call announced again (reconnect)
  if (incoming) stopRingtone(); // an older popup is replaced by the newer call
  incoming = { callId: msg.callId, from: msg.from };
  $('inAvatar').textContent = initial(msg.from);
  $('inName').textContent = `${msg.from.displayName} is calling…`;
  $('inInfo').textContent = `They speak ${langName(msg.from.lang)}. You'll hear them in ${langName(me.lang)}.`;
  show('incoming', true);
  startRingtone();
}

$('acceptBtn').onclick = async () => {
  if (!incoming) return;
  const { callId, from } = incoming;
  incoming = null;
  show('incoming', false);
  stopRingtone();
  call = { id: callId, peer: from, role: 'callee', active: false };
  openCallView();
  setCallStatus('Connecting…');
  try { await prepareMedia(); }
  catch (err) {
    wsSend({ type: 'call:decline', callId });
    return endCallLocal('Could not answer the call: ' + err.message);
  }
  if (!call) return;
  createPeer(); // ready before the caller's offer arrives
  wsSend({ type: 'call:accept', callId });
};

$('declineBtn').onclick = () => {
  if (!incoming) return;
  wsSend({ type: 'call:decline', callId: incoming.callId });
  incoming = null;
  show('incoming', false);
  stopRingtone();
};

async function onAccepted(msg) {
  // We already hung up: tell the server, so the friend isn't left waiting.
  if (!call) return wsSend({ type: 'call:end', callId: msg.callId });
  // We both pressed Call at once: the server joined us to the friend's call,
  // so take its id and our role in it (we're the one answering).
  if (!call.id && msg.role) { call.id = msg.callId; call.role = msg.role; }
  if (call.id !== msg.callId) return;
  if (msg.role) call.role = msg.role;
  call.active = true;
  call.peer = msg.peer; // fresh language info
  renderCallLangs();
  if (localStream) setCallStatus('Connecting audio…');
  else startCallTimer();
  startRecognition();
  acquireWakeLock();
  if (call.role === 'caller') {
    createPeer();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({ type: 'rtc', callId: call.id, data: { sdp: pc.localDescription } });
  } else if (!pc) {
    createPeer(); // answering via a crossed call: be ready for the friend's offer
  }
}

const END_REASONS = {
  declined: (p) => `${p} declined the call.`,
  'no-answer': (p) => `${p} didn't answer.`,
  busy: (p) => `${p} is on another call.`,
  offline: (p) => `${p} is offline and hasn't turned on call notifications.`,
  hangup: () => 'Call ended.',
  disconnected: (p) => `Call dropped: ${p} lost internet and didn't reconnect in time.`,
  'answered-elsewhere': () => 'Answered in another tab.',
  'not-friends': () => 'You can only call friends.',
  'already-in-call': () => 'You are already in a call.',
  cancelled: (p) => `${p} hung up before you answered.`,
};

function onEnded(msg) {
  if (incoming && incoming.callId === msg.callId) {
    const name = incoming.from.displayName;
    incoming = null;
    show('incoming', false);
    stopRingtone();
    if (msg.reason !== 'answered-elsewhere') toast(`Missed call from ${name}`);
    return;
  }
  if (!call) return;
  if (msg.callId && call.id && msg.callId !== call.id) return;
  const peerName = (msg.peer || call.peer).displayName;
  const text = (END_REASONS[msg.reason] || (() => 'Call ended.'))(peerName);
  endCallLocal(msg.by === me.id ? 'Call ended.' : text);
}

function hangUp() {
  if (call?.id) wsSend({ type: 'call:end', callId: call.id });
  endCallLocal('Call ended.');
}
$('hangBtn').onclick = hangUp;

function endCallLocal(text) {
  stopRecognition();
  resetPartials();
  clearTheirCaption();
  speechSynthesis.cancel();
  ttsBusy = 0;
  if (pc) { pc.onconnectionstatechange = null; pc.close(); pc = null; }
  localStream?.getTracks().forEach((t) => t.stop());
  localStream = null;
  $('remoteAudio').srcObject = null;
  pendingCandidates = [];
  clearInterval(callTimer);
  callTimer = null;
  releaseWakeLock();
  call = null;
  micMuted = false;
  show('callView', false);
  show('homeView', Boolean(me));
  renderFriends();
  if (me) loadUsage();
  if (text) toast(text);
}

// ---------- WebRTC -----------------------------------------------------------
function createPeer() {
  pc = new RTCPeerConnection({ iceServers });
  if (localStream) localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  // Not sending my voice: still offer to RECEIVE the friend's, in case they send theirs.
  else if (call.role === 'caller') pc.addTransceiver('audio', { direction: 'recvonly' });
  pc.ontrack = (e) => {
    const audio = $('remoteAudio');
    audio.srcObject = e.streams[0];
    applyOriginalVoice();
    audio.play().catch(() => {});
  };
  pc.onicecandidate = (e) => {
    if (e.candidate && call) wsSend({ type: 'rtc', callId: call.id, data: { candidate: e.candidate } });
  };
  pc.onconnectionstatechange = () => {
    if (!call) return;
    if (pc.connectionState === 'connected') { if (!callTimer) startCallTimer(); }
    if (pc.connectionState === 'failed') {
      // e.g. switched Wi-Fi <-> mobile data: renegotiate a new network path.
      if (localStream) setCallStatus('Voice link lost. Reconnecting audio…');
      if (call.role === 'caller') restartIce();
    }
  };
}

async function restartIce() {
  try {
    const offer = await pc.createOffer({ iceRestart: true });
    await pc.setLocalDescription(offer);
    wsSend({ type: 'rtc', callId: call.id, data: { sdp: pc.localDescription } });
  } catch (e) { console.warn('ICE restart failed', e); }
}

async function onRtc(data) {
  if (!pc) return;
  if (data.sdp) {
    await pc.setRemoteDescription(data.sdp);
    for (const c of pendingCandidates) await pc.addIceCandidate(c).catch(() => {});
    pendingCandidates = [];
    if (data.sdp.type === 'offer') {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSend({ type: 'rtc', callId: call.id, data: { sdp: pc.localDescription } });
    }
  } else if (data.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else pendingCandidates.push(data.candidate);
  }
}

// The friend's real voice (in THEIR language). Off by default, so each person
// hears only the translation in their own language. Setting volume is not
// enough: iPhones ignore audio.volume, so we also mute and disable the track.
function applyOriginalVoice() {
  const v = Number($('origVol').value);
  const audio = $('remoteAudio');
  audio.volume = v;
  audio.muted = v === 0;
  pc?.getReceivers().forEach((r) => { if (r.track?.kind === 'audio') r.track.enabled = v > 0; });
}
$('origVol').oninput = applyOriginalVoice;

$('muteBtn').onclick = () => {
  micMuted = !micMuted;
  localStream?.getAudioTracks().forEach((t) => { t.enabled = !micMuted; });
  $('muteBtn').setAttribute('aria-pressed', micMuted);
  $('muteBtn').textContent = micMuted ? '🔇 Unmute' : '🎤 Mute';
  if (micMuted) stopRecognition(); else startRecognition();
};

// ---------- call screen ------------------------------------------------------
function openCallView() {
  show('homeView', false);
  show('callView', true);
  $('log').replaceChildren();
  interimEl = theirCaptionEl = null;
  setMicStatus('');
  $('callAvatar').textContent = initial(call.peer);
  $('callName').textContent = call.peer.displayName;
  $('muteBtn').textContent = '🎤 Mute';
  $('muteBtn').setAttribute('aria-pressed', 'false');
  renderCallLangs();
}

function renderCallLangs() {
  if (!call) return;
  $('callLangs').textContent =
    `You speak ${langName(me.lang)} → they hear ${langName(call.peer.lang)}. ` +
    `They speak ${langName(call.peer.lang)} → you hear ${langName(me.lang)}.`;
}

function setCallStatus(t) { $('callStatus').textContent = t; }

function startCallTimer() {
  clearInterval(callTimer);
  const start = Date.now();
  const tick = () => {
    const s = Math.floor((Date.now() - start) / 1000);
    if (call?.notice) return setCallStatus(call.notice);
    setCallStatus(`🟢 ${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`);
  };
  tick();
  callTimer = setInterval(tick, 1000);
}

$('typeForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('typeInput').value.trim();
  if (text && call?.active) wsSend({ type: 'speech', text });
  $('typeInput').value = '';
};

// ---------- speech to text (my language) --------------------------------------
// Live captions: while I'm still talking, the sentence so far is sent every
// ~600 ms so my friend sees the translation build up in real time.
// Quick finish: if the words stop changing for ~1 s, the sentence is
// finalised right away instead of waiting for Chrome (which can wait a long
// time when there is background noise).
const PARTIAL_EVERY_MS = 600;
const SETTLE_MS = 1800; // only a safety net for noisy rooms; Chrome usually finishes sooner

// Echo protection ("walkie-talkie" mode): browser speech recognition has no
// echo cancellation, so it hears the translation our own speaker plays and the
// friend's original voice. Ignore the mic while those are playing.
const ECHO_TAIL_MS = 700;        // after a translation finishes playing
const THEM_TALKING_MS = 1200;    // after the friend's last live caption
let ttsEndedAt = 0, theyTalkedAt = 0;
// When a translation interrupts me mid-sentence, the words I already said are
// delivered as one last result right after we stop the mic; keep those.
let acceptNextFinal = false;
// Android Chrome ends recognition after every phrase anyway (and may beep on
// each restart), so skip the extra "quick finish" restarts there.
const IS_ANDROID = /Android/i.test(navigator.userAgent);
function micShouldIgnore() {
  const now = Date.now();
  if (ttsBusy > 0 || now - ttsEndedAt < ECHO_TAIL_MS) return true; // our speaker is playing a translation
  // "Friend is talking" only matters if their REAL voice comes out of our
  // speaker (Original voice slider up). Otherwise their captions say nothing
  // about our microphone, and ignoring it would throw away our own words,
  // e.g. when their phone's mic picks up room noise and keeps sending captions.
  const hearingRealVoice = Number($('origVol').value) > 0;
  return hearingRealVoice && now - theyTalkedAt < THEM_TALKING_MS;
}
let partialTimer = null, lastPartialSent = '', pendingPartial = '', settleTimer = null, lastInterim = '';
let restartDelay = 150;

function setMicStatus(text, warn = false) {
  $('micStatus').textContent = text;
  $('micStatus').classList.toggle('warn', warn);
}

function queuePartial(text) {
  pendingPartial = text;
  if (partialTimer) return;
  partialTimer = setTimeout(() => {
    partialTimer = null;
    if (pendingPartial && pendingPartial !== lastPartialSent && pendingPartial.length >= 3) {
      lastPartialSent = pendingPartial;
      wsSend({ type: 'speech:partial', text: pendingPartial });
    }
  }, PARTIAL_EVERY_MS);
}

function resetPartials() {
  clearTimeout(partialTimer);
  clearTimeout(settleTimer);
  partialTimer = settleTimer = null;
  pendingPartial = lastPartialSent = lastInterim = '';
}

function startRecognition() {
  if (!call?.active || micMuted) return;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    setMicStatus('⚠️ Speech recognition needs Google Chrome. You can still type below.', true);
    return;
  }
  if (!recognition) {
    recognition = new SR();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onstart = () => {
      restartDelay = 150;
      setMicStatus(`🎙 Listening for ${langName(me.lang)}…`);
    };
    recognition.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          const t = r[0].transcript.trim();
          resetPartials();
          if (t && (acceptNextFinal || !micShouldIgnore())) wsSend({ type: 'speech', text: t });
          acceptNextFinal = false;
        } else interim += r[0].transcript;
      }
      interim = interim.trim();
      if (!interim || micShouldIgnore()) return clearInterim();
      showInterim(interim);
      queuePartial(interim);
      if (interim !== lastInterim) {
        lastInterim = interim;
        clearTimeout(settleTimer);
        if (IS_ANDROID) return;
        // stop() makes Chrome deliver the final result now; onend restarts listening.
        settleTimer = setTimeout(() => { try { recognition?.stop(); } catch {} }, SETTLE_MS);
      }
    };
    recognition.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setMicStatus('⚠️ Microphone blocked. Click the 🔒 icon in the address bar and allow the microphone.', true);
      } else if (e.error === 'aborted') {
        // Usually another tab or app took over speech recognition.
        restartDelay = Math.min(restartDelay * 2, 3000);
        setMicStatus('⚠️ Speech recognition was interrupted, maybe by another tab using it. Retrying…', true);
      } else if (e.error === 'network') {
        setMicStatus('⚠️ Speech recognition needs internet (Chrome sends audio to Google). Retrying…', true);
        restartDelay = 1000;
      } else if (e.error === 'audio-capture') {
        setMicStatus('⚠️ No microphone found.', true);
      } else if (e.error === 'language-not-supported') {
        setMicStatus(`⚠️ Chrome can't recognise ${langName(me.lang)} on this device.`, true);
      }
      // 'no-speech' is normal silence: just restart.
    };
    // Chrome stops after silence; keep it running while the call is on.
    recognition.onend = () => {
      recognition.running = false;
      acceptNextFinal = false;
      resetPartials();
      if (call?.active && !micMuted && ttsBusy === 0) setTimeout(startRecognition, restartDelay);
    };
  }
  recognition.lang = languages[me.lang].code;
  if (!recognition.running) {
    try { recognition.start(); recognition.running = true; } catch { /* already started */ }
  }
}

function stopRecognition() {
  if (recognition?.running) { try { recognition.stop(); } catch {} }
  clearInterim();
  if (call?.active) setMicStatus(micMuted ? '🔇 Muted' : '🔊 Playing translation…');
}

function restartRecognition() {
  if (!recognition) return startRecognition();
  const r = recognition;
  recognition = null; // a fresh instance picks up the new language
  r.onend = null;
  try { r.abort(); } catch {}
  startRecognition();
}

// ---------- text to speech (friend's words, in my language) ------------------
function speak(text, langCode) {
  const u = new SpeechSynthesisUtterance(text);
  u.lang = langCode;
  const voices = speechSynthesis.getVoices();
  const voice = voices.find((v) => v.lang === langCode) || voices.find((v) => v.lang.startsWith(langCode.slice(0, 2)));
  if (voice) u.voice = voice;
  // Android loads voices late (empty list); Chrome still uses its default voice for u.lang.
  else if (voices.length) toast(`No ${langCode} voice on this device, so the translation is shown as text only.`);

  // While the translation plays: stop listening and mute my outgoing voice,
  // so the robot voice isn't transcribed or sent back to the friend.
  ttsBusy++;
  if (lastInterim) acceptNextFinal = true; // I was mid-sentence: keep what I said
  stopRecognition();
  localStream?.getAudioTracks().forEach((t) => { t.enabled = false; });
  let done = false, poll = null;
  const startedAt = Date.now();
  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(poll);
    ttsBusy = Math.max(0, ttsBusy - 1);
    ttsEndedAt = Date.now();
    if (ttsBusy === 0 && call?.active && !micMuted) {
      // Wait for the speaker's sound (and room echo) to die down before listening again.
      setTimeout(() => {
        if (ttsBusy > 0 || !call?.active || micMuted) return;
        localStream?.getAudioTracks().forEach((t) => { t.enabled = true; });
        startRecognition();
      }, ECHO_TAIL_MS);
    }
  };
  u.onend = finish;
  u.onerror = finish;
  // Chrome sometimes never fires onend, or gets stuck "speaking" forever (a
  // known bug). Don't keep the microphone off for long because of that: give
  // up after about as long as the sentence takes to say.
  const maxMs = 3000 + text.length * 200;
  poll = setInterval(() => {
    const idle = !speechSynthesis.speaking && !speechSynthesis.pending;
    const elapsed = Date.now() - startedAt;
    if ((idle && elapsed > 1500) || elapsed > maxMs) {
      if (!idle) speechSynthesis.cancel(); // un-stick it for the next sentence
      finish();
    }
  }, 300);
  speechSynthesis.speak(u);
}

// ---------- keep the screen on during a call ----------------------------------
// When a phone screen turns off, the browser stops the mic and the connection.
let wakeLock = null;
async function acquireWakeLock() {
  try { if ('wakeLock' in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request('screen'); }
  catch { /* not supported or denied: nothing else to do */ }
  wakeLock?.addEventListener?.('release', () => { wakeLock = null; });
}
function releaseWakeLock() { wakeLock?.release().catch(() => {}); wakeLock = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !call?.active) return;
  acquireWakeLock(); // the lock is dropped whenever the tab is hidden
  if (!micMuted && ttsBusy === 0) startRecognition();
  if (!ws && token) connectWs();
});

// ---------- ringtone ---------------------------------------------------------
function startRingtone() {
  stopRingtone();
  try {
    audioCtx = audioCtx || new AudioContext();
    audioCtx.resume?.();
    const ring = () => {
      navigator.vibrate?.([300, 150, 300]);
      [0, 0.25].forEach((offset) => {
        const o = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        o.frequency.value = 480;
        g.gain.value = 0.08;
        o.connect(g).connect(audioCtx.destination);
        o.start(audioCtx.currentTime + offset);
        o.stop(audioCtx.currentTime + offset + 0.2);
      });
    };
    ring();
    ringTimer = setInterval(ring, 2000);
  } catch { /* no audio: the popup is enough */ }
}
function stopRingtone() { clearInterval(ringTimer); ringTimer = null; navigator.vibrate?.(0); }

// ---------- transcript -------------------------------------------------------
function addMsg(who, main, sub) {
  $('log').append(el('div', { class: `msg ${who}` },
    el('div', { class: 'main' }, main),
    el('div', { class: 'sub' }, sub)));
  $('log').scrollTop = $('log').scrollHeight;
}
function showInterim(text) {
  if (!interimEl) { interimEl = el('div', { class: 'msg me interim' }); $('log').append(interimEl); }
  interimEl.textContent = text + ' …';
  $('log').scrollTop = $('log').scrollHeight;
}
function clearInterim() { interimEl?.remove(); interimEl = null; }

// Friend's sentence, translated live while they are still talking.
let theirCaptionEl = null;
function showTheirCaption(text, original) {
  if (!theirCaptionEl) {
    theirCaptionEl = el('div', { class: 'msg them interim' }, el('div', { class: 'main' }), el('div', { class: 'sub' }));
    $('log').append(theirCaptionEl);
  }
  theirCaptionEl.querySelector('.main').textContent = text + ' …';
  theirCaptionEl.querySelector('.sub').textContent = `speaking: “${original}”`;
  $('log').scrollTop = $('log').scrollHeight;
}
function clearTheirCaption() { theirCaptionEl?.remove(); theirCaptionEl = null; }
