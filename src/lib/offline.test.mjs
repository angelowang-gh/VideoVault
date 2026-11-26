// Pure-function coverage for the offline cache helpers: the offline key stays
// disjoint from every playback URL (the SW must never see it), the registry
// round-trips, and progress fractions clamp.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const projectRoot = path.resolve(import.meta.dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

// offline.ts touches browser globals only inside functions, so a plain esbuild
// bundle of the module evaluates cleanly under Node.
const result = esbuild.buildSync({
  entryPoints: [path.join(projectRoot, 'src/lib/offline.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
})
const module = { exports: {} }
new Function('module', 'exports', 'localStorage', 'caches', 'navigator', 'URL', result.outputFiles[0].text)(
  module, module.exports,
  undefined, undefined, undefined, URL,
)
const offline = module.exports

test('offline keys are query-distinct from every playback URL', () => {
  assert.equal(offline.offlineUrlFor('v_abc123'), '/video-stream/v_abc123?offline=1')
  // The SW's passthrough list matches path prefixes without the query, and the
  // player never appends ?offline=1 itself, so the two URL families cannot
  // collide even at the cache.match level.
  assert.ok(!offline.offlineUrlFor('v_abc123').endsWith('/video-stream/v_abc123'))
})

test('progress fraction clamps to [0, 1] and survives a zero total', () => {
  assert.equal(offline.progressFraction(50, 100), 0.5)
  assert.equal(offline.progressFraction(150, 100), 1)
  assert.equal(offline.progressFraction(0, 100), 0)
  assert.equal(offline.progressFraction(10, 0), 0)
})

test('caps are defined and sane', () => {
  assert.ok(offline.OFFLINE_MAX_FILE_BYTES > 0)
  assert.ok(offline.OFFLINE_MAX_TOTAL_BYTES >= offline.OFFLINE_MAX_FILE_BYTES)
})

test('the registry degrades gracefully without localStorage', () => {
  // localStorage is undefined in this realm: readRegistry must return [].
  assert.deepEqual(offline.readRegistry(), [])
  assert.equal(offline.registryHas('v_x'), false)
})

test('quota admission: file cap, estimate-based, registry fallback', async () => {
  // File cap first, regardless of anything else.
  const tooBig = await offline.decideOfflineQuota(offline.OFFLINE_MAX_FILE_BYTES + 1)
  assert.equal(tooBig.allowed, false)
  assert.match(tooBig.reason, /exceeds the offline limit/)

  // With a storage estimate the browser budget decides (10% headroom).
  const navigatorWithQuota = { storage: { estimate: async () => ({ usage: 100, quota: 1000 }) } }
  const moduleQuota = loadOfflineWith({ navigatorDouble: navigatorWithQuota })
  const denied = await moduleQuota.decideOfflineQuota(900)
  assert.equal(denied.allowed, false, "900 > (1000-100)*0.9")
  const allowed = await moduleQuota.decideOfflineQuota(100)
  assert.equal(allowed.allowed, true)

  // Without estimate the registry-based 2GB fallback applies (empty registry).
  const moduleFallback = loadOfflineWith()
  const fallback = await moduleFallback.decideOfflineQuota(offline.OFFLINE_MAX_TOTAL_BYTES)
  assert.equal(fallback.allowed, false)
})

// Re-bundle offline.ts with browser doubles injected.
function loadOfflineWith({ navigatorDouble, localStorageDouble, cachesDouble, fetchDouble } = {}) {
  const module = { exports: {} }
  new Function("module", "exports", "localStorage", "caches", "navigator", "URL", "fetch", result.outputFiles[0].text)(
    module, module.exports, localStorageDouble, cachesDouble, navigatorDouble, URL, fetchDouble)
  return module.exports
}

// The streaming download path: chunks must flow into the cache entry as they
// arrive (the browser spills cache.put bodies to disk) instead of piling up
// on the JS heap, and a failed download must leave no partial entry behind.
test('downloadVideoOffline streams into the cache entry without buffering the file', async () => {
  const chunkA = Buffer.alloc(64 * 1024, 1)
  const chunkB = Buffer.alloc(32 * 1024, 2)
  const total = chunkA.length + chunkB.length
  let putCall = null
  let deletions = 0
  const cacheDouble = {
    put: async (key, response) => {
      putCall = { key }
      // Emulate a real cache.put: the body is consumed into storage.
      putCall.bytes = Buffer.from(await response.arrayBuffer())
    },
    delete: async () => { deletions++ },
    match: async () => undefined,
  }
  const localStorageDouble = {
    store: new Map(),
    getItem(key) { return this.store.get(key) ?? null },
    setItem(key, value) { this.store.set(key, String(value)) },
    removeItem(key) { this.store.delete(key) },
  }
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(chunkA))
      controller.enqueue(new Uint8Array(chunkB))
      controller.close()
    },
  })
  const fetchDouble = async url => {
    assert.equal(url, '/video-stream/v_stream?offline=1')
    return new Response(source, { status: 200, headers: { 'Content-Length': String(total) } })
  }
  const offline2 = loadOfflineWith({
    cachesDouble: { open: async () => cacheDouble },
    localStorageDouble,
    fetchDouble,
  })
  const progress = []
  await offline2.downloadVideoOffline(
    { id: 'v_stream', name: 'a.mp4', size: total },
    { onProgress: (done, totalBytes) => progress.push([done, totalBytes]) },
  )
  assert.equal(deletions, 0)
  assert.ok(putCall, 'the download must land in the cache')
  assert.equal(putCall.key, '/video-stream/v_stream?offline=1')
  assert.equal(putCall.bytes.length, total)
  assert.equal(putCall.bytes[0], 1)
  assert.equal(putCall.bytes[chunkA.length], 2, 'chunks arrive in order')
  assert.deepEqual(progress.at(-1), [total, total])
  assert.ok(localStorageDouble.store.get('videovault-offline-registry')?.includes('v_stream'),
    'the registry is updated only after the put succeeded')
})

test('a failed download leaves no partial cache entry or registry row', async () => {
  const deletions = []
  const cacheDouble = {
    put: async (_key, response) => { await response.arrayBuffer() },
    delete: async key => { deletions.push(key) },
    match: async () => undefined,
  }
  const localStorageDouble = {
    store: new Map(),
    getItem(key) { return this.store.get(key) ?? null },
    setItem(key, value) { this.store.set(key, String(value)) },
    removeItem(key) { this.store.delete(key) },
  }
  const source = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])) },
    pull() { throw new Error('network died mid-download') },
  })
  const fetchDouble = async () => new Response(source, { status: 200 })
  const offline3 = loadOfflineWith({
    cachesDouble: { open: async () => cacheDouble },
    localStorageDouble,
    fetchDouble,
  })
  await assert.rejects(() => offline3.downloadVideoOffline(
    { id: 'v_broken', name: 'b.mp4', size: 4096 }, {}), /network died/)
  assert.deepEqual(deletions, ['/video-stream/v_broken?offline=1'],
    'the partial entry must be cleaned up')
  assert.equal(localStorageDouble.store.get('videovault-offline-registry') ?? null, null,
    'a failed download must not be registered as present')
})

test('meta keys are namespaced per video and kind', () => {
  assert.equal(offline.offlineMetaKey('v_abc', 'tracks'), 'vv-offline-meta:v_abc:tracks')
  assert.equal(offline.offlineMetaKey('v_abc', 'chapters'), 'vv-offline-meta:v_abc:chapters')
  assert.equal(offline.offlineMetaKey('v_abc', 'sub-sc-1234'), 'vv-offline-meta:v_abc:sub-sc-1234')
})
test('decideOfflineStrategy: undecodable sources transcode, friendly ones download as-is', () => {
  assert.equal(offline.decideOfflineStrategy({ codec: 'hevc' }, 'mp4'), 'transcode')
  assert.equal(offline.decideOfflineStrategy({ codec: 'h264' }, 'mp4'), 'original')
  assert.equal(offline.decideOfflineStrategy({ codec: 'h264' }, 'mkv'), 'original')
  assert.equal(offline.decideOfflineStrategy({ codec: 'h264' }, 'avi'), 'transcode')
  assert.equal(offline.decideOfflineStrategy({ codec: 'wmv3' }, 'wmv'), 'transcode')
  assert.equal(offline.decideOfflineStrategy({ codec: 'vp9' }, 'webm'), 'original')
  assert.equal(offline.decideOfflineStrategy({ undecodable: true, codec: 'h264' }, 'mp4'), 'transcode')
  assert.equal(offline.decideOfflineStrategy({ codec: '' }, 'mp4'), 'original', 'an unprobed codec is trusted')
})

// --- Playback capability: is a saved copy actually decodable here? ---
// Saving needs a Cache API, playback needs the engine to route media requests
// through the service worker. WebKit does not (verified in Playwright's
// WebKit), so the guard must refuse it even though the download would work.
function capabilityFor(userAgent) {
  const bundle = esbuild.buildSync({
    entryPoints: [path.join(projectRoot, 'src/lib/offline.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  })
  const scope = { exports: {} }
  const fakeNavigator = { userAgent, serviceWorker: { controller: {} } }
  new Function('module', 'exports', 'navigator', 'window', 'caches', 'URL', bundle.outputFiles[0].text)(
    scope, scope.exports, fakeNavigator, { location: {} }, {}, URL,
  )
  return scope.exports.detectOfflinePlaybackSupport()
}

test('offline playback is only claimed for Chromium engines', () => {
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  const edge = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'
  const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'
  const iosChrome = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'
  const firefox = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0'
  assert.deepEqual(capabilityFor(chrome), { supported: true })
  assert.deepEqual(capabilityFor(edge), { supported: true })
  assert.deepEqual(capabilityFor(safari), { supported: false, reason: 'webkit-media' })
  // iOS Chrome is WebKit under the hood and cannot get the media path either.
  assert.deepEqual(capabilityFor(iosChrome), { supported: false, reason: 'webkit-media' })
  assert.deepEqual(capabilityFor(firefox), { supported: false, reason: 'webkit-media' })
  // A realm with no navigator/window (SSR, this test file's own module copy)
  // must fail closed rather than claim support.
  assert.deepEqual(offline.detectOfflinePlaybackSupport(), { supported: false, reason: 'no-service-worker' })
  assert.ok(offline.OFFLINE_PLAYBACK_UNSUPPORTED_HINT.includes('Chrome'))
})

// --- Chunked storage ---

test('chunk geometry, keys and Content-Range parsing', () => {
  assert.equal(offline.OFFLINE_CHUNK_BYTES, 8 * 1024 * 1024)
  assert.equal(offline.offlineChunkCount(0), 0)
  assert.equal(offline.offlineChunkCount(1), 1)
  assert.equal(offline.offlineChunkCount(offline.OFFLINE_CHUNK_BYTES), 1)
  assert.equal(offline.offlineChunkCount(offline.OFFLINE_CHUNK_BYTES + 1), 2)
  assert.deepEqual(offline.offlineChunkRange(0, 10, 4), { start: 0, end: 3 })
  assert.deepEqual(offline.offlineChunkRange(2, 10, 4), { start: 8, end: 9 })
  assert.equal(offline.offlineStreamUrlFor('v_abc'), '/offline-stream/v_abc')
  assert.equal(offline.offlineChunkUrl('v_abc', 3), '/offline-stream/v_abc?chunk=3')
  assert.equal(offline.offlineIndexUrl('v_abc'), '/offline-stream/v_abc?index=1')
  assert.deepEqual(offline.parseContentRange('bytes 0-7/100'), { start: 0, end: 7, total: 100 })
  assert.equal(offline.parseContentRange('bytes */100'), null)
  assert.equal(offline.parseContentRange('bytes 0-7/*'), null)
  assert.equal(offline.parseContentRange('bytes 9-8/100'), null)
  assert.equal(offline.parseContentRange(null), null)
})

function memoryCacheDouble() {
  const entries = new Map()
  return {
    entries,
    async put(key, response) {
      entries.set(key, new Response(await response.arrayBuffer()))
    },
    async match(key) {
      const hit = entries.get(key)
      // Real Cache API matches return a fresh response each time.
      return hit ? hit.clone() : undefined
    },
    async delete(key) { return entries.delete(key) },
  }
}

function memoryStorageDouble() {
  return {
    store: new Map(),
    getItem(key) { return this.store.get(key) ?? null },
    setItem(key, value) { this.store.set(key, String(value)) },
    removeItem(key) { this.store.delete(key) },
  }
}

test('a Range-capable server stores the copy chunk by chunk', async () => {
  const chunk = offline.OFFLINE_CHUNK_BYTES
  const total = chunk + 1000
  const file = new Uint8Array(total)
  for (let i = 0; i < total; i++) file[i] = i % 251
  const calls = []
  const fetchDouble = async (url, init = {}) => {
    const header = init.headers?.Range
    const match = /^bytes=(\d+)-(\d+)$/.exec(header ?? '')
    assert.ok(match, 'an explicit Range header is sent')
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), total - 1)
    calls.push([start, end])
    return new Response(file.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Type': 'video/mp4' },
    })
  }
  const cache = memoryCacheDouble()
  const localStorageDouble = memoryStorageDouble()
  const offline2 = loadOfflineWith({
    cachesDouble: { open: async () => cache },
    localStorageDouble,
    fetchDouble,
  })
  const progress = []
  await offline2.downloadVideoOffline(
    { id: 'v_chunks', name: 'c.mp4', size: total },
    { onProgress: done => progress.push(done) },
  )
  assert.equal(calls.length, 2, 'one request per chunk')
  assert.deepEqual(calls[0], [0, chunk - 1])

  const index = JSON.parse(await cache.entries.get('/offline-stream/v_chunks?index=1').text())
  assert.equal(index.complete, true)
  assert.equal(index.totalBytes, total)
  assert.equal(index.chunkSize, chunk)
  assert.equal(index.chunkCount, 2)

  const first = new Uint8Array(await cache.entries.get('/offline-stream/v_chunks?chunk=0').arrayBuffer())
  const last = new Uint8Array(await cache.entries.get('/offline-stream/v_chunks?chunk=1').arrayBuffer())
  assert.equal(first.length, chunk)
  assert.equal(last.length, 1000)
  assert.equal(first[0], 0)
  assert.equal(first[250], 250)
  assert.equal(first[251], 0)
  assert.equal(last[0], chunk % 251)
  assert.equal(progress.at(-1), total)
  assert.ok(localStorageDouble.store.get('videovault-offline-registry')?.includes('v_chunks'))
})

test('an interrupted chunked download resumes without refetching stored chunks', async () => {
  const chunk = offline.OFFLINE_CHUNK_BYTES
  const total = chunk + 1000
  const file = new Uint8Array(total)
  const cache = memoryCacheDouble()
  const partial = {
    videoId: 'v_resume', name: 'r.mp4', totalBytes: total, chunkSize: chunk,
    chunkCount: 2, contentType: 'video/mp4', complete: false, savedAt: 0,
  }
  await cache.put('/offline-stream/v_resume?index=1', new Response(JSON.stringify(partial)))
  await cache.put('/offline-stream/v_resume?chunk=0', new Response(file.subarray(0, chunk)))
  await cache.put('/offline-stream/v_resume?chunk=1', new Response(file.subarray(chunk, total)))

  let fetches = 0
  const fetchDouble = async () => {
    fetches++
    // The initial probe is answered; the cached chunks must not be re-requested.
    return new Response(file.subarray(0, chunk), {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${chunk - 1}/${total}`, 'Content-Type': 'video/mp4' },
    })
  }
  const offline2 = loadOfflineWith({
    cachesDouble: { open: async () => cache },
    localStorageDouble: memoryStorageDouble(),
    fetchDouble,
  })
  await offline2.downloadVideoOffline({ id: 'v_resume', name: 'r.mp4', size: total }, {})
  assert.equal(fetches, 1, 'only the probe hit the network')
  const index = JSON.parse(await cache.entries.get('/offline-stream/v_resume?index=1').text())
  assert.equal(index.complete, true)
  assert.equal(index.totalBytes, total)
})

// --- Service worker range replay ---

function loadServiceWorker() {
  const listeners = new Map()
  const removed = []
  const cacheEntries = new Map()
  const cache = {
    async match(key) {
      const hit = cacheEntries.get(String(key))
      return hit ? hit.clone() : undefined
    },
    async put() { /* the SW only reads the offline cache */ },
    async add() { /* shell precache is irrelevant here */ },
    async delete(key) { return cacheEntries.delete(String(key)) },
  }
  const cachesDouble = {
    open: async () => cache,
    keys: async () => ['vv-shell-v2', 'vv-static-v2', 'vv-meta-v2', 'vv-offline-videos-v1', 'vv-stale-v0'],
    delete: async name => { removed.push(name); return true },
    match: async () => undefined,
  }
  const selfDouble = {
    location: { origin: 'https://app.test' },
    addEventListener: (type, fn) => listeners.set(type, fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  }
  new Function('self', 'caches', 'fetch', fs.readFileSync(path.join(projectRoot, 'public/sw.js'), 'utf8'))(
    selfDouble,
    cachesDouble,
    async () => { throw new Error('the offline stream must never hit the network') },
  )
  return { listeners, removed, cacheEntries }
}

async function dispatchFetch(env, url, range) {
  let responsePromise = null
  const event = {
    request: new Request(url, { headers: range ? { Range: range } : {} }),
    respondWith(promise) { responsePromise = promise },
    waitUntil() {},
  }
  env.listeners.get('fetch')(event)
  assert.ok(responsePromise, 'the worker must handle /offline-stream')
  return responsePromise
}

function seedOfflineCopy(env, videoId, payload, chunkSize) {
  const chunkCount = Math.ceil(payload.length / chunkSize)
  const index = {
    videoId, name: 'x.mp4', totalBytes: payload.length, chunkSize,
    chunkCount, contentType: 'video/mp4', complete: true, savedAt: 0,
  }
  env.cacheEntries.set(`/offline-stream/${videoId}?index=1`, new Response(JSON.stringify(index)))
  for (let chunk = 0; chunk < chunkCount; chunk++) {
    const start = chunk * chunkSize
    env.cacheEntries.set(
      `/offline-stream/${videoId}?chunk=${chunk}`,
      new Response(payload.subarray(start, Math.min(payload.length, start + chunkSize))),
    )
  }
}

test('the service worker answers /offline-stream with 200 and 206 range responses', async () => {
  const env = loadServiceWorker()
  const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  seedOfflineCopy(env, 'v_sw', payload, 4)

  const ranged = await dispatchFetch(env, 'https://app.test/offline-stream/v_sw', 'bytes=3-8')
  assert.equal(ranged.status, 206)
  assert.equal(ranged.headers.get('Content-Range'), 'bytes 3-8/10')
  assert.equal(ranged.headers.get('Content-Length'), '6')
  assert.equal(ranged.headers.get('Accept-Ranges'), 'bytes')
  assert.deepEqual([...new Uint8Array(await ranged.arrayBuffer())], [3, 4, 5, 6, 7, 8])

  const full = await dispatchFetch(env, 'https://app.test/offline-stream/v_sw')
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('Content-Length'), '10')
  assert.deepEqual([...new Uint8Array(await full.arrayBuffer())], [...payload])

  const suffix = await dispatchFetch(env, 'https://app.test/offline-stream/v_sw', 'bytes=-2')
  assert.equal(suffix.status, 206)
  assert.equal(suffix.headers.get('Content-Range'), 'bytes 8-9/10')
  assert.deepEqual([...new Uint8Array(await suffix.arrayBuffer())], [8, 9])

  const unsatisfiable = await dispatchFetch(env, 'https://app.test/offline-stream/v_sw', 'bytes=20-30')
  assert.equal(unsatisfiable.status, 416)
  assert.equal(unsatisfiable.headers.get('Content-Range'), 'bytes */10')

  const missing = await dispatchFetch(env, 'https://app.test/offline-stream/v_none')
  assert.equal(missing.status, 404)
})

test('an incomplete index is not served and updates keep the offline cache', async () => {
  const env = loadServiceWorker()
  env.cacheEntries.set('/offline-stream/v_part?index=1', new Response(JSON.stringify({
    videoId: 'v_part', totalBytes: 10, chunkSize: 4, chunkCount: 3, contentType: 'video/mp4', complete: false,
  })))
  const partial = await dispatchFetch(env, 'https://app.test/offline-stream/v_part')
  assert.equal(partial.status, 404)

  let work = null
  env.listeners.get('activate')({ waitUntil: promise => { work = promise } })
  await work
  assert.ok(!env.removed.includes('vv-offline-videos-v1'), 'offline copies survive a worker update')
  assert.ok(env.removed.includes('vv-stale-v0'))
})