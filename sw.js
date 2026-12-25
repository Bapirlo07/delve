// Offline support: the app shell is cached; question files are fetched fresh when online.
const CACHE = 'delve-v35';
const SHELL = [
  './',
  './index.html',
  './privacy.html',
  './css/style.css?v=27',
  './js/questions.js',
  './js/pixel.js?v=2',
  './js/audio.js',
  './js/heroes.js',
  './js/deal.js?v=2',
  './js/scene.js?v=8',
  './js/viewport.js?v=2',
  './js/online.js?v=7',
  './js/game.js?v=17',
  './js/campfire.js?v=2',
  './js/raid.js?v=6',
  './engine/normalize.js',
  './engine/match.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // The admin dashboard always loads fresh from the network and is never cached for offline use.
  if (url.origin === location.origin && /\/(admin(\.html|\.webmanifest|\/.*)?|js\/admin(-\w+)?\.js|js\/vendor\/.*|css\/admin(-\w+)?\.css|js\/config\.js)$/.test(url.pathname)) return;

  // Question data: network first so the daily delve is always current.
  if (url.origin === location.origin && url.pathname.includes('/data/')) {
    e.respondWith(
      fetch(req).then(res => {
        const copy = res.clone();
        if (res.ok) caches.open(CACHE).then(c => c.put(req, copy));
        return res;
      }).catch(() => caches.match(req).then(hit => hit || Response.error()))
    );
    return;
  }

  // Fonts and app shell: cache first, refresh in the background.
  const cacheable = url.origin === location.origin || url.hostname.endsWith('fonts.googleapis.com') || url.hostname.endsWith('fonts.gstatic.com');
  if (!cacheable) return;
  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res.ok || res.type === 'opaque') {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => hit || Response.error());
      return hit || net;
    })
  );
});
