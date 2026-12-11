/**
 * Service Worker for AulaQR v1.1.5 (100% Offline-First).
 * - Cache-First for static vendor libraries & icons.
 * - Stale-While-Revalidate for app shell (instant offline load + background updates when online).
 * - Uses { ignoreSearch: true } for GitHub Pages & PWA query-string resilience.
 */

const CACHE_NAME = 'aulaqr-v1.1.6-prod';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './vendor/jsQR.min.js',
  './vendor/qrcode.min.js',
  './vendor/jspdf.umd.min.js',
  './vendor/xlsx.full.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const isStaticAsset =
    url.pathname.includes('/vendor/') || url.pathname.includes('/icons/');

  if (isStaticAsset) {
    // Cache-First for heavy vendor libraries and icons
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.status === 200 && !response.redirected) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  // Stale-While-Revalidate for HTML, CSS, JS, and manifest:
  // Serves instantly from cache (works 100% offline and on spotty Wi-Fi)
  // while refreshing the cache in the background when online.
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.status === 200 && !response.redirected) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkFetch);
        return cached;
      }

      return networkFetch.then((response) => {
        if (response) return response;
        if (request.mode === 'navigate') {
          return caches.match('./index.html', { ignoreSearch: true }).then(
            (fallback) => fallback || caches.match('./', { ignoreSearch: true })
          );
        }
        return new Response('', { status: 503, statusText: 'Offline' });
      });
    })
  );
});
