const CACHE = 'estimate-shell-v10';
// The installed app's identity: its manifest and every icon the manifest and the pages name, kept for an offline start.
const APP_FILES = [
  '/manifest.webmanifest',
  '/icons/projects-16.png', '/icons/projects-32.png', '/icons/projects-48.png',
  '/icons/projects-192.png', '/icons/projects-512.png', '/icons/projects-maskable-512.png',
];

async function fresh(response) {
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.delete('vary');
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function assetUrls(html) {
  const urls = new Set(['/', '/sw.js', ...APP_FILES]);
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const path = match[1];
    // Keep the built app, pinned grid and theme boot script available for an offline reload.
    if (path.startsWith('/assets/') || path.startsWith('/grid/') || path.startsWith('/theme/')) urls.add(path);
  }
  return [...urls];
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const response = await fetch('/');
    if (!response.ok) throw new Error('shell_unavailable');
    const html = await response.clone().text();
    const cache = await caches.open(CACHE);
    await cache.put('/', await fresh(response));
    for (const url of assetUrls(html).filter((item) => item !== '/')) {
      const asset = await fetch(url);
      if (!asset.ok) throw new Error('asset_unavailable');
      await cache.put(url, await fresh(asset));
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/')) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const response = await fetch(event.request);
      if (response.ok) {
        // A cache write failure (such as a storage quota error) must not replace the live response.
        try {
          await cache.put(event.request, await fresh(response.clone()));
          if (event.request.mode === 'navigate') await cache.put('/', await fresh(response.clone()));
        } catch {}
      }
      return response;
    } catch {
      const cached = await cache.match(event.request) || await cache.match(url.pathname) || (event.request.mode === 'navigate' ? await cache.match('/') : undefined);
      if (cached) return cached;
      return new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain' } });
    }
  })());
});
