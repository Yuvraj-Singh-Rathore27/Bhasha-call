// Bhasha Call service worker: shows incoming-call and friend-request
// notifications even when the app isn't open, and opens the app when tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const appIsVisible = async () => {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return wins.some((w) => w.visibilityState === 'visible');
};

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { /* ignore bad payloads */ }

  event.waitUntil((async () => {
    if (d.type === 'call') {
      // The app is open on screen: it rings by itself, no notification needed.
      if (await appIsVisible()) return;
      await self.registration.showNotification(`📞 ${d.from} is calling`, {
        body: 'Tap to answer in Bhasha Call',
        tag: `call-${d.callId}`,
        renotify: true,
        requireInteraction: true, // stays until answered or the call stops ringing
        vibrate: [500, 250, 500, 250, 500, 250, 500],
        data: { url: '/?call=' + encodeURIComponent(d.callId) },
      });
    } else if (d.type === 'call-ended') {
      const old = await self.registration.getNotifications({ tag: `call-${d.callId}` });
      old.forEach((n) => n.close());
      if (d.missed && d.from && !(await appIsVisible())) {
        await self.registration.showNotification(`Missed call from ${d.from}`, {
          body: 'Open Bhasha Call to call back',
          tag: `missed-${d.callId}`,
          data: { url: '/' },
        });
      }
    } else if (d.type === 'friend-request') {
      if (await appIsVisible()) return;
      await self.registration.showNotification(`👋 ${d.from} sent you a friend request`, {
        body: 'Open Bhasha Call to accept',
        tag: 'friend-request',
        data: { url: '/' },
      });
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Reuse an open Bhasha Call tab: bring it to the front; it reconnects and
    // the server shows the ringing call again.
    for (const w of wins) {
      if ('focus' in w) { await w.focus(); return; }
    }
    await self.clients.openWindow(url);
  })());
});
