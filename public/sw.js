// сначала сеть, кэш — запасной вариант
const CACHE = 'larping-v1';
const FILES = ['/', '/style.css', '/app.js', '/i18n.js', '/manifest.webmanifest', '/icon-192.png', '/fonts/prata-latin-400-normal.woff2', '/fonts/prata-cyrillic-400-normal.woff2', '/fonts/manrope-latin-wght-normal.woff2', '/fonts/manrope-cyrillic-wght-normal.woff2'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request).then(r => r || Response.error())));
});
