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
//
// The one exception is /offline-stream/<videoId>: it is not a server route at
// all. It is served from the offline cache written by the page (see
// src/lib/offline.ts), including 206 responses for Range requests, so a saved
// copy stays seekable without the network.

const CACHE_VERSION = 'v2'
const SHELL_CACHE = `vv-shell-${CACHE_VERSION}`
const STATIC_CACHE = `vv-static-${CACHE_VERSION}`
// Timestamps live in a separate cache: rewriting the response to carry a
// header would buffer the body (the face model is ~280MB) in the worker.
const META_CACHE = `vv-meta-${CACHE_VERSION}`
// Written by the page, read here for /offline-stream replies. It must survive
// worker updates, so activate() keeps it alongside the three caches above.
const OFFLINE_CACHE = 'vv-offline-videos-v1'
const OFFLINE_STREAM_PREFIX = '/offline-stream/'
// Must match OFFLINE_CHUNK_BYTES in src/lib/offline.ts.
const OFFLINE_CHUNK_BYTES = 8 * 1024 * 1024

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
    const keep = new Set([SHELL_CACHE, STATIC_CACHE, META_CACHE, OFFLINE_CACHE])
    for (const name of await caches.keys()) {
      if (!keep.has(name)) await caches.delete(name)
    }
    await self.clients.claim()
  })())
})

// --- Offline copy playback (/offline-stream/<videoId>) ---
// Mirrors the server's Range semantics (server/core/media.ts): one range,
// suffix ranges, and 416 for unsatisfiable windows. Chunks are read one at a
// time from the offline cache, so seeking a 4GB copy never materialises it.

function parseByteRange(header, total) {
  if (!header) return null
  const match = /^bytes=(.*)$/.exec(header.trim())
  if (!match) return null
  const spec = match[1].trim()
  // Multi-range is not implemented; ignoring the header is allowed.
  if (spec.includes(',')) return null
  const dash = spec.indexOf('-')
  if (dash < 0) return 'unsatisfiable'
  const rawStart = spec.slice(0, dash).trim()
  const rawEnd = spec.slice(dash + 1).trim()
  if (!rawStart && !rawEnd) return 'unsatisfiable'
  if (rawStart && !/^\d+$/.test(rawStart)) return 'unsatisfiable'
  if (rawEnd && !/^\d+$/.test(rawEnd)) return 'unsatisfiable'
  let start
  let end
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Math.min(Number(rawEnd), total - 1) : total - 1
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'unsatisfiable'
  if (start > end || start >= total) return 'unsatisfiable'
  return { start, end }
}

async function respondOfflineStream(request) {
  const url = new URL(request.url)
  const keyBase = `${OFFLINE_STREAM_PREFIX}${url.pathname.slice(OFFLINE_STREAM_PREFIX.length)}`
  const cache = await caches.open(OFFLINE_CACHE)
  let index
  try {
    const stored = await cache.match(`${keyBase}?index=1`)
    if (!stored) return new Response('', { status: 404 })
    index = await stored.json()
  } catch {
    return new Response('', { status: 404 })
  }
  if (!index || index.complete !== true || !Number.isFinite(index.totalBytes) || index.totalBytes <= 0) {
    return new Response('', { status: 404 })
  }
  const total = index.totalBytes
  const chunkSize = index.chunkSize > 0 ? index.chunkSize : OFFLINE_CHUNK_BYTES
  const headers = {
    'Content-Type': index.contentType || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  }
  const range = parseByteRange(request.headers.get('range'), total)
  if (range === 'unsatisfiable') {
    return new Response('', { status: 416, headers: { ...headers, 'Content-Range': `bytes */${total}` } })
  }
  const start = range ? range.start : 0
  const end = range ? range.end : total - 1
  let position = start
  const body = new ReadableStream({
    async pull(controller) {
      if (position > end) {
        controller.close()
        return
      }
      const chunkIndex = Math.floor(position / chunkSize)
      const stored = await cache.match(`${keyBase}?chunk=${chunkIndex}`)
      if (!stored) {
        controller.error(new Error(`Offline chunk ${chunkIndex} is missing`))
        return
      }
      const bytes = new Uint8Array(await stored.arrayBuffer())
      const chunkStart = chunkIndex * chunkSize
      const from = position - chunkStart
      const to = Math.min(bytes.byteLength, end - chunkStart + 1)
      if (to <= from) {
        controller.error(new Error('The offline chunk is shorter than the index says'))
        return
      }
      controller.enqueue(bytes.subarray(from, to))
      position = chunkStart + to
    },
  })
  if (range) {
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`
    headers['Content-Length'] = String(end - start + 1)
    return new Response(body, { status: 206, headers })
  }
  headers['Content-Length'] = String(total)
  return new Response(body, { status: 200, headers })
}

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (url.pathname.startsWith(OFFLINE_STREAM_PREFIX)) {
    event.respondWith(respondOfflineStream(request))
    return
  }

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
