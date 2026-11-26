// End-to-end self-test with the mock translator (no API key, no microphone).
// Two users sign up, become friends, A calls B, B accepts, WebRTC signaling is
// relayed, A's Bengali sentence reaches B translated for Hindi, B's connection
// drops and comes back without ending the call, then B hangs up.
process.env.TRANSLATOR = 'mock';
process.env.TRANSLATOR_LIVE = 'mock';
process.env.TRANSLATOR_FALLBACK = '';
process.env.DB_FILE = ':memory:';
process.env.DATABASE_URL = '';      // never touch a real database
process.env.VAPID_PUBLIC_KEY = '';  // never send real push notifications
const WebSocket = require('ws');
const { server } = require('./server');

const fail = (m) => { console.error('FAIL:', m); process.exit(1); };
setTimeout(() => fail('timeout'), 8000);

require('./store').init().then(() => server.listen(0, async () => {
  const base = `http://localhost:${server.address().port}`;
  const post = async (path, body, token) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) fail(`${path} -> ${res.status} ${data.error}`);
    return data;
  };

  // 1) accounts + friendship
  const a = await post('/api/register', { username: 'anik', password: 'secret1', displayName: 'Anik', lang: 'bn' });
  const b = await post('/api/register', { username: 'bina', password: 'secret2', displayName: 'Bina', lang: 'hi' });
  await post('/api/login', { username: 'anik', password: 'secret1' });
  const req = await post('/api/friends/request', { username: 'bina' }, a.token);
  if (req.status !== 'sent') fail('friend request not sent');
  await post('/api/friends/respond', { userId: a.user.id, accept: true }, b.token);
  const list = await (await fetch(base + '/api/friends', { headers: { authorization: `Bearer ${a.token}` } })).json();
  if (list.friends[0]?.username !== 'bina') fail('friendship not stored');
  console.log('PASS: sign up, log in, friend request accepted');

  // 2) call flow over WebSocket
  const wsUrl = base.replace('http', 'ws') + '/ws?token=';
  const wa = new WebSocket(wsUrl + a.token);
  const wb = new WebSocket(wsUrl + b.token);
  const sendA = (m) => wa.send(JSON.stringify(m));
  const sendB = (m) => wb.send(JSON.stringify(m));
  let callId;

  let opened = 0;
  const onOpen = () => { if (++opened === 2) setTimeout(() => sendA({ type: 'call:invite', to: b.user.id }), 50); };
  wa.on('open', onOpen);
  wb.on('open', onOpen);

  wb.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'call:incoming') {
      if (msg.from.username !== 'anik') fail('incoming call from wrong user');
      callId = msg.callId;
      sendB({ type: 'call:accept', callId });
    }
    if (msg.type === 'rtc') {
      if (msg.data.sdp?.type !== 'offer') fail('offer not relayed');
      console.log('PASS: call rang, was accepted, WebRTC offer relayed');
      sendA({ type: 'speech:partial', text: 'আপনি কেমন' });
    }
    if (msg.type === 'translated:partial') {
      console.log('PASS: live caption while speaking ->', msg.text);
      sendA({ type: 'speech', text: 'আপনি কেমন আছেন?' });
    }
    if (msg.type === 'translated') {
      if (msg.ttsLang !== 'hi-IN') fail('wrong TTS language ' + msg.ttsLang);
      if (msg.from.lang !== 'bn') fail('wrong source language');
      console.log('PASS: Bengali speaker reached Hindi listener ->', msg.text);
      // B's phone speaks the translation; B's mic hears it and "says" it back.
      sendB({ type: 'speech', text: msg.text });
    }
    if (msg.type === 'echo-ignored') {
      console.log('PASS: echo of the spoken translation was blocked');
      wb.terminate(); // B's network drops in the middle of the call
    }
  });

  // B comes back on a new connection and resumes the same call.
  function reconnectB() {
    const wb2 = new WebSocket(wsUrl + b.token);
    wb2.on('open', () => wb2.send(JSON.stringify({ type: 'call:resume', callId })));
    wb2.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'call:resumed') wb2.send(JSON.stringify({ type: 'call:end', callId }));
    });
  }

  wa.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'translated') fail('echo reached A: ' + msg.text);
    if (msg.type === 'call:accepted') sendA({ type: 'rtc', callId: msg.callId, data: { sdp: { type: 'offer', sdp: 'x' } } });
    if (msg.type === 'call:peer-reconnecting') {
      console.log('PASS: call kept alive while B reconnects');
      reconnectB();
    }
    if (msg.type === 'call:resumed') console.log('PASS: call resumed after B reconnected');
    if (msg.type === 'call:ended') {
      if (msg.reason !== 'hangup') fail('wrong end reason ' + msg.reason);
      console.log('PASS: hang up reached the other side');
      crossedCall();
    }
  });

  // 3) Both press Call at the same moment: they must end up in ONE call.
  function crossedCall() {
    const ca = new WebSocket(wsUrl + a.token);
    const cb = new WebSocket(wsUrl + b.token);
    const accepted = {};
    let open = 0;
    const onOpen = () => {
      if (++open < 2) return;
      ca.send(JSON.stringify({ type: 'call:invite', to: b.user.id }));
      cb.send(JSON.stringify({ type: 'call:invite', to: a.user.id }));
    };
    ca.on('open', onOpen);
    cb.on('open', onOpen);
    const check = (who) => (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'error' || (msg.type === 'call:ended' && msg.reason !== 'hangup')) fail(`crossed call: ${who} got ${raw}`);
      if (msg.type !== 'call:accepted') return;
      accepted[who] = msg;
      if (accepted.a && accepted.b) {
        if (accepted.a.callId !== accepted.b.callId) fail('crossed call: two different calls');
        if (accepted.a.role === accepted.b.role) fail('crossed call: both got the same role');
        console.log('PASS: both called each other at once -> one call, connected');
        ca.send(JSON.stringify({ type: 'call:end', callId: accepted.a.callId }));
        setTimeout(lateJoin, 200);
      }
    };
    ca.on('message', check('a'));
    cb.on('message', check('b'));
  }

  // 4) B's phone (re)connects while A's call is already ringing: it must still ring.
  function lateJoin() {
    const la = new WebSocket(wsUrl + a.token);
    const lb = new WebSocket(wsUrl + b.token);
    let open = 0;
    const onOpen = () => { if (++open === 2) setTimeout(() => la.send(JSON.stringify({ type: 'call:invite', to: b.user.id })), 100); };
    la.on('open', onOpen);
    lb.on('open', onOpen);
    lb.on('message', (raw) => {
      if (JSON.parse(raw).type !== 'call:incoming') return;
      const late = new WebSocket(wsUrl + b.token); // e.g. phone woke up / reopened the app
      late.on('message', (raw2) => {
        const msg = JSON.parse(raw2);
        if (msg.type !== 'call:incoming') return;
        if (msg.from.username !== 'anik') fail('late join: wrong caller');
        console.log('PASS: a phone that connects while the call is ringing still rings');
        process.exit(0);
      });
    });
    la.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'call:ended') fail('late join: call ended ' + msg.reason);
    });
  }
}));
