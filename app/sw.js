// Network-first service worker.
// GitHub Pages serves files with max-age=600, so phones kept running a stale index.html for up to
// 10 minutes after a deploy. Every request here revalidates with the server (cheap 304 when
// unchanged) and falls back to the last good copy when offline (patchy venue networks).
const CACHE = 'feeltheshow';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      // New Request from the URL: navigation requests can't be re-fetched with a custom cache mode.
      const res = await fetch(new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' }));
      if (res.ok) cache.put(req.url, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(req.url);
      if (hit) return hit;
      throw err;
    }
  })());
});
