// Only cache allowlisted, public, static dependencies. Never intercept auth,
// database requests, user content or Scryfall lookups.
const version = 'wishclaw-shell-3.2';
const shell = [
  './index.html',
  './styles.css',
  './app.js',
  './app/favicon.ico',
  './app/apple-touch-icon.png',
  ...[
    'backend',
    'card-data',
    'demo',
    'list-repository',
    'list-tools',
    'offline',
    'shopping',
    'scryfall',
    'pricing',
    'daily-prices',
    'artwork',
  ].map((name) => './modules/' + name + '.js'),
].map((path) => new URL(path, self.registration.scope).href);
if (['wishclaw.vercel.app', 'magicconshopping.vercel.app'].includes(location.hostname)) {
  shell.push('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/dist/umd/supabase.js');
}
self.addEventListener('install', (event) =>
  event.waitUntil(
    (async () => {
      const cache = await caches.open(version);
      await cache.addAll(
        shell.map((url) => new Request(url, { cache: 'reload', credentials: 'same-origin' })),
      );
      await self.skipWaiting();
    })(),
  ),
);
self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('wishclaw-shell-') && name !== version) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  ),
);
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const root = self.registration.scope;
  const navigation =
    request.mode === 'navigate' && [root, root + 'index.html'].includes(url.origin + url.pathname);
  const key = navigation ? root + 'index.html' : request.url;
  if (!shell.includes(key)) return;
  event.respondWith(
    (async () => {
      const cached = await (await caches.open(version)).match(key);
      return cached || fetch(request);
    })(),
  );
});
