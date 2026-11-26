// Web Push: wakes a phone up for an incoming call (or friend request) even when
// Bhasha Call isn't open. Needs VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY in .env;
// without them push is simply off and calls only ring while the app is open.
const webpush = require('web-push');
const store = require('./store');

const publicKey = process.env.VAPID_PUBLIC_KEY || '';
const privateKey = process.env.VAPID_PRIVATE_KEY || '';
const enabled = Boolean(publicKey && privateKey);
if (enabled) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', publicKey, privateKey);
}

// Send `payload` to every device the user turned notifications on for.
// ttl = seconds the push service keeps trying (a call is useless after it stops ringing).
async function pushTo(userId, payload, { ttl = 60, urgency = 'high' } = {}) {
  if (!enabled) return 0;
  const subs = await store.pushSubsFor(userId);
  let sent = 0;
  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: ttl, urgency });
      sent++;
    } catch (e) {
      // 404/410: the browser dropped this subscription (app uninstalled, permission removed).
      if (e.statusCode === 404 || e.statusCode === 410) await store.deletePushSub(sub.endpoint).catch(() => {});
      else console.warn('push failed:', e.statusCode || '', e.body || e.message);
    }
  }));
  return sent;
}

module.exports = { enabled, publicKey, pushTo };
