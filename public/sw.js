// EVRS service worker: makes the pages installable and keeps them opening on a bad network.
//
// Rules (this is an emergency app, so live data is never served stale):
//   /api/*                  never touched: requests always go to the server (live units, ETAs, SSE stream)
//   pages + app files       network first (always the latest version), saved copy only when offline
//   map tiles, fonts, SDK   saved copy first, refreshed in the background (the Jaipur map works offline once seen)
//   no network, no copy     /offline.html with 112 / 108 call buttons
const VERSION = 'evrs-v3';
const SHELL = `${VERSION}-shell`;
const RUNTIME = `${VERSION}-runtime`;
const TILES = `${VERSION}-tiles`;
const MAX_TILES = 1500;
const NETWORK_TIMEOUT = 4000;

const PRECACHE = [
  '/', '/classic', '/driver', '/track', '/sos', '/blood', '/hospital', '/traffic', '/history', '/offline.html',
  '/studio.css', '/clean.css', '/services.css', '/styles.css', '/mobile.css', '/ops-hospital.css', '/ops-traffic.css',
  '/studio.js', '/ops-studio.js', '/app.js', '/driver.js', '/track.js', '/sos.js', '/hospital.js', '/traffic.js', '/history.js',
  '/blood-app.js', '/ops-blood.js', '/contacts.js', '/live.js', '/menu.js', '/reviews-ui.js', '/track-extra.js', '/i18n.js', '/auth.js', '/signin.js', '/signin.css', '/rt.js', '/geo.js', '/map-base.js', '/nav-map.js', '/firebase-config.js', '/pwa.js',
  '/vendor/maplibre/maplibre-gl.js', '/vendor/maplibre/maplibre-gl.css', '/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css',
  '/app.webmanifest', '/driver.webmanifest', '/sos.webmanifest',
  '/icons/control-192.png', '/icons/driver-192.png', '/icons/sos-192.png', '/icons/favicon.svg',
];
const TILE_HOSTS = ['tiles.openfreemap.org', 'tile.openstreetmap.org'];
const ASSET_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'www.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    // one by one, so a single missing file can't block the install
    await Promise.all(PRECACHE.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (!key.startsWith(VERSION)) await caches.delete(key);
    if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === location.origin) {
    if (url.pathname.startsWith('/api/')) return;                        // live data: straight to the network
    if (req.mode === 'navigate') return event.respondWith(page(event));
    return event.respondWith(networkFirst(req, SHELL));
  }
  if (TILE_HOSTS.includes(url.hostname)) return event.respondWith(staleWhileRevalidate(event, req, TILES, MAX_TILES));
  if (ASSET_HOSTS.includes(url.hostname)) return event.respondWith(staleWhileRevalidate(event, req, RUNTIME));
  // everything else (Firebase database, Google sign-in, OSRM…) is left alone
});

// pages: network first; slow or offline -> the saved page (ignoring ?id=… so /track links still open);
// nothing saved -> keep waiting for the network; network failed -> offline page
async function page(event) {
  const req = event.request;
  const net = Promise.resolve(event.preloadResponse).then((r) => r || fetch(req));
  const save = (res) => {
    if (res.ok) {
      const url = new URL(req.url); url.search = '';
      const copy = res.clone();
      event.waitUntil(caches.open(SHELL).then((c) => c.put(url.href, copy)));
    }
    return res;
  };
  const cache = await caches.open(SHELL);
  try {
    return save(await withTimeout(net, NETWORK_TIMEOUT));
  } catch {
    const saved = await cache.match(req, { ignoreSearch: true });
    if (saved) { event.waitUntil(net.then(save).catch(() => {})); return saved; }
    try { return save(await net); } catch { return (await cache.match('/offline.html')) || Response.error(); }
  }
}

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; });
  try {
    return await withTimeout(net, NETWORK_TIMEOUT);
  } catch {
    const saved = await cache.match(req, { ignoreSearch: true });
    if (saved) { net.catch(() => {}); return saved; }
    return net.catch(() => Response.error());
  }
}

async function staleWhileRevalidate(event, req, cacheName, max) {
  const cache = await caches.open(cacheName);
  const saved = await cache.match(req);
  const fresh = fetch(req).then(async (res) => {
    if (res.ok || res.type === 'opaque') {
      await cache.put(req, res.clone());
      if (max) trim(cache, max);
    }
    return res;
  });
  if (saved) { event.waitUntil(fresh.catch(() => {})); return saved; }
  return fresh.catch(() => new Response('', { status: 504, statusText: 'Offline' }));
}

async function trim(cache, max) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);   // oldest first
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
}

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});
