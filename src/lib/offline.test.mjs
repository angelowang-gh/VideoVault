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