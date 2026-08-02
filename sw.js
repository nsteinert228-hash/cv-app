/* ════════════════════════════════════════════════════
   Murph — Service Worker (PWA shell cache). Spec §6.7.

   Strategy:
   - App shell HTML  → network-first (so a hard refresh gets a fresh
     index.html within one reload cycle; falls back to cache offline).
   - Static assets (CSS/JS/JSON/icons) + MoveNet model/CDN files
     → cache-first with background refresh (stale-while-revalidate).
   - Supabase REST/auth/storage → NEVER intercepted (network-only).
   - TUS resumable uploads → NEVER intercepted. Guarded three ways:
     (1) non-GET methods are ignored, (2) the Supabase host is ignored,
     (3) any /storage/v1/ path is ignored. (Spec §6.4, §6.7)

   Cache name is versioned; bump CACHE_VERSION on shell changes — the
   activate handler purges older caches so updates land in one cycle.
   ════════════════════════════════════════════════════ */

const CACHE_VERSION = 'v4';
const CACHE_NAME = `murph-shell-${CACHE_VERSION}`;

// Minimal boot shell precached on install so first paint works offline.
const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './src/tokens.css?v=4',
  './src/murphApp.css?v=4',
  './src/murphApp.js?v=4',
  './src/brand.js',
  './icons/icon-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE).catch(() => {/* best-effort precache */}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('murph-shell-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// True for requests the SW must never touch (Supabase + TUS uploads).
function isBypassed(url, request) {
  if (request.method !== 'GET') return true;            // writes, TUS PATCH/POST/HEAD
  const host = url.hostname;
  if (host.endsWith('.supabase.co') || host.endsWith('.supabase.in')) return true;
  if (url.pathname.includes('/storage/v1/')) return true; // resumable upload endpoint
  return false;
}

function isNavigation(request, url) {
  return request.mode === 'navigate' ||
    request.destination === 'document' ||
    (request.headers.get('accept') || '').includes('text/html');
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) cache.put(request, fresh.clone());
    return fresh;
  } catch (err) {
    const cached = await cache.match(request) || await cache.match('./index.html');
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) {
    // Refresh in the background (stale-while-revalidate).
    fetch(request).then((fresh) => {
      if (fresh && (fresh.ok || fresh.type === 'opaque')) cache.put(request, fresh.clone());
    }).catch(() => {});
    return cached;
  }
  const fresh = await fetch(request);
  if (fresh && (fresh.ok || fresh.type === 'opaque')) cache.put(request, fresh.clone());
  return fresh;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try { url = new URL(request.url); } catch { return; }

  if (isBypassed(url, request)) return; // pass through to the network untouched

  if (isNavigation(request, url)) {
    event.respondWith(networkFirst(request));
    return;
  }

  // Static assets + model/CDN files: cache-first.
  event.respondWith(cacheFirst(request));
});
