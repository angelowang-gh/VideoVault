// VideoVault service worker: app-shell caching only, hand-rolled to match the
// project's no-new-dependency style.
//
// What is cached:
//   - '/' (the SPA shell) network-first, so new deploys always win; the cached
//     shell only answers when the server is briefly unreachable.
//   - /assets/** (content-hashed, immutable) cache-first — instant repeat loads.
//   - /icons, /images, /models — these URLs are NOT content-hashed, so a new
//     deploy reuses them. They are stale-while-revalidate: the cached copy
//     answers immediately and the fresh copy replaces it for the next load.
//     Cache-first here meant an updated icon or face model never reached a
//     client until its cache was manually cleared.
//
// What is never touched (the handler returns without respondWith):
//   /api (data must be fresh; thumbnails would blow the storage quota),
//   /video-stream (Range requests — a cached response would break seeking),
//   /dlna (renderers are not SW clients), /auth (must always hit the server),
//   cross-origin requests, and every non-GET method.

const CACHE_VERSION = 'v2'
const SHELL_CACHE = `vv-shell-${CACHE_VERSION}`
const STATIC_CACHE = `vv-static-${CACHE_VERSION}`
// Timestamps live in a separate cache: rewriting the response to carry a
// header would buffer the body (the face model is ~280MB) in the worker.
const META_CACHE = `vv-meta-${CACHE_VERSION}`

const IMMUTABLE_PREFIXES = ['/assets/']
const REVALIDATING_PREFIXES = ['/icons/', '/images/', '/models/']
const NEVER_CACHE_PREFIXES = ['/api/', '/video-stream', '/dlna', '/auth']

// Stale-while-revalidate used to refetch every stable-URL asset on EVERY hit,
// which re-downloaded the whole /models/ directory each time a face job ran.
// Within the TTL the cached copy is served with no network traffic at all.
const STABLE_TTL_MS = 24 * 60 * 60 * 1000

// One refresh per URL at a time: concurrent model workers must not each start
// a 280MB download.
const inFlightRefreshes = new Map()

async function cachedAgeMs(request) {
  try {
    const meta = await caches.open(META_CACHE)
    const hit = await meta.match(request)
    if (!hit) return Infinity
    const at = Number(await hit.text())
    return Number.isFinite(at) ? Date.now() - at : Infinity
  } catch {
    return Infinity
  }
}

// Fetches and stores one copy. Resolves when the cache is updated — the caller
// waits on this same promise so a burst shares a single download.
function refreshStableAsset(request) {
  const key = request.url
  if (!inFlightRefreshes.has(key)) {
    inFlightRefreshes.set(key, (async () => {
      try {
        const response = await fetch(request)
        if (!response.ok) return
        const cache = await caches.open(STATIC_CACHE)
        await cache.put(request, response.clone())
        const meta = await caches.open(META_CACHE)
        await meta.put(new Request(key), new Response(String(Date.now())))
      } catch { /* offline: keep serving the cached copy */ }
      finally {
        inFlightRefreshes.delete(key)
      }
    })())
  }
  return inFlightRefreshes.get(key)
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    // A failed precache must not fail the install: if the server is briefly
    // unreachable the worker would never register at all, and the app would
    // have no shell for the next offline reload. Registration matters more
    // than the cache entry, so swallow the miss and let the fetch handler fill
    // it on the next successful navigation.
    try {
      const cache = await caches.open(SHELL_CACHE)
      await cache.add('/')
    } catch { /* shell gets cached by the first successful navigation instead */ }
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, STATIC_CACHE, META_CACHE])
    for (const name of await caches.keys()) {
      if (!keep.has(name)) await caches.delete(name)
    }
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (NEVER_CACHE_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) return

  if (IMMUTABLE_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) {
    // Content-hashed: cache-first, fall back to network on a miss.
    event.respondWith((async () => {
      const cached = await caches.match(request)
      if (cached) return cached
      const response = await fetch(request)
      if (response.ok) {
        const cache = await caches.open(STATIC_CACHE)
        await cache.put(request, response.clone())
      }
      return response
    })())
    return
  }

  if (REVALIDATING_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) {
    // Stable URL, mutable content: serve the cached copy now, refresh it in the
    // background only once its TTL expired (or it is missing). waitUntil is
    // called synchronously during the event — calling it from inside an async
    // continuation is too late and throws in some browsers.
    const state = (async () => {
      const cache = await caches.open(STATIC_CACHE)
      const cached = await cache.match(request)
      const fresh = Boolean(cached) && await cachedAgeMs(request) < STABLE_TTL_MS
      return { cache, cached, fresh }
    })()
    const refresh = state.then(({ fresh }) => fresh ? undefined : refreshStableAsset(request))
    event.waitUntil(refresh)
    event.respondWith((async () => {
      const { cache, cached } = await state
      if (cached) return cached
      await refresh
      const stored = await cache.match(request)
      return stored || new Response('', { status: 504, statusText: 'Gateway Timeout' })
    })())
    return
  }

  if (request.mode === 'navigate') {
    // Network-first for the shell; cache only the real index.html (pathname
    // '/' after redirects — e.g. an auth bounce must not replace the shell).
    event.respondWith((async () => {
      try {
        const response = await fetch(request)
        const finalUrl = new URL(response.url)
        if (response.ok && response.type === 'basic' && finalUrl.pathname === '/') {
          const cache = await caches.open(SHELL_CACHE)
          cache.put('/', response.clone())
        }
        return response
      } catch {
        const cached = (await caches.match('/')) || (await caches.match(request))
        if (cached) return cached
        return new Response('<!doctype html><meta charset="utf-8"><title>VideoVault — offline</title><p style="font-family:system-ui;color:#eceefc;background:#0b0d17;padding:2em">Server unreachable — reconnect to the host network and reload.</p>', {
          status: 503,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
    })())
  }
})
