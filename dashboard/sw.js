// Service worker: shows lock-screen notifications sent by the home computer and opens the
// right screen when one is tapped. Nothing else (no offline caching of camera data).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  // Also tell an open app: on iPhone, tapping the banner while the app is on screen does nothing,
  // so the page shows its own alert bar that opens the event.
  const tellOpen = self.clients.matchAll({ type: 'window' }).then(list => { for (const c of list) c.postMessage({ pushed: { title: d.title || 'Home Security', body: d.body || '', url: d.url || '/', tag: d.tag || '', at: Date.now() } }); }).catch(() => {});
  // Keep the alert on the phone (newest 40), so a tap opens it at once even while the phone is still
  // reconnecting: looking it up on the home computer took up to 16 s and showed the dashboard.
  const keep = d.a && d.a.id ? caches.open('hc-alerts').then(async c => {
    await c.put('/kept-alert/' + d.a.id, new Response(JSON.stringify(d.a)));
    const ks = await c.keys(); await Promise.all(ks.slice(0, Math.max(0, ks.length - 40)).map(k => c.delete(k)));
  }).catch(() => {}) : null;
  // An alert the phone itself can show and open (web_push 8030): left to it when it understood it, since
  // showing our own would bring back the tap that sometimes gets lost. Logged, to see which way it went.
  if (d.web_push) {
    const own = !!e.notification;
    const said = fetch('/api/tapdiag', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ev: 'push-native', how: own ? 'phone' : 'worker', url: d.url }) }).catch(() => {});
    if (own) { e.waitUntil(Promise.all([keep, tellOpen, said])); return; }
  }
  e.waitUntil(Promise.all([keep, self.registration.showNotification(d.title || 'Home Security', {
    body: d.body || '', tag: d.tag || undefined, renotify: !!d.tag,
    // a doorbell stays up until it is dealt with and buzzes longer, where the phone allows it (Android, computers)
    ...(/^door-/.test(d.tag || '') ? { requireInteraction: true, vibrate: [400, 150, 400, 150, 800] } : {}),
    icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/' },
  }), tellOpen]));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  // Also leave a note the page picks up when it comes to the front: on iPhone the message below
  // can be lost while the app is suspended, and a reopened app may start without the link.
  const rel = (e.notification.data && e.notification.data.url) || '/';
  const tell = n => fetch('/api/tapped', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: rel, clients: n }) }).catch(() => {});
  const note = caches.open('hc-open').then(c => c.put('/pending-open', new Response(JSON.stringify({ url, at: Date.now() })))).catch(() => {});
  e.waitUntil(note.then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true })).then(async list => {
    // The app is already open (often in the background): tell it what to open first, then the home
    // computer (which keeps the tap too, for the page to ask about), then bring it forward. iPhone
    // web apps can't be navigated from here, so the page does it itself.
    const told = tell(list.length);
    for (const c of list) if (c.url.startsWith(self.location.origin)) { c.postMessage({ open: url }); await c.focus().catch(() => self.clients.openWindow(url)); return told; }
    await self.clients.openWindow(url); return told;
  }));
});
