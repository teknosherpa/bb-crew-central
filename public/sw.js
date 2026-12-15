// Crew Central service worker: caches only the app shell (styles, script, icons, offline page).
// Employee records are never cached on the device. The one exception is the Emergency page (company emergency
// contacts and approved procedures), kept so it still opens without signal.
const CACHE = 'cc-shell-v38';
const EMERGENCY = 'cc-emergency';
const SHELL = ['/app.css?v=32', '/app.js?v=12', '/icon.svg', '/crew-central-logo.svg', '/icon-192.png', '/offline.html', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== EMERGENCY).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === 'navigate' && url.pathname === '/emergency') {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok && !res.redirected) { const copy = res.clone(); caches.open(EMERGENCY).then((c) => c.put('/emergency', copy)); }
      return res;
    }).catch(() => caches.match('/emergency', { cacheName: EMERGENCY }).then((hit) => hit || caches.match('/offline.html'))));
    return;
  }
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('/offline.html')));
    return;
  }
  if (SHELL.includes(url.pathname + url.search)) e.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});

// Phone alerts: show the notification (the phone buzzes or chimes per its own settings) and open the right page on tap.
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Crew Central', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Crew Central', {
    body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', data: { link: d.link || '/' },
    tag: d.tag || undefined, renotify: !!d.tag, vibrate: d.urgent ? [300, 100, 300, 100, 300] : [200, 100, 200], requireInteraction: !!d.urgent,
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const link = (e.notification.data && e.notification.data.link) || '/';
  const target = new URL(link.startsWith('/') ? link : '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if (new URL(c.url).origin === self.location.origin && 'focus' in c) { c.navigate(target); return c.focus(); } }
    return self.clients.openWindow(target);
  }));
});
