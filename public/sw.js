// Crew Central service worker: caches only the app shell (styles, script, icons, offline page).
// Employee records are never cached on the device.
const CACHE = 'cc-shell-v4';
const SHELL = ['/app.css?v=4', '/app.js?v=1', '/icon.svg', '/icon-192.png', '/offline.html', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('/offline.html')));
    return;
  }
  if (SHELL.includes(url.pathname + url.search)) e.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
