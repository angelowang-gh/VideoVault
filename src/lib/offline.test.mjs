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
  const moduleQuota = loadOfflineWith(navigatorWithQuota)
  const denied = await moduleQuota.decideOfflineQuota(900)
  assert.equal(denied.allowed, false, "900 > (1000-100)*0.9")
  const allowed = await moduleQuota.decideOfflineQuota(100)
  assert.equal(allowed.allowed, true)

  // Without estimate the registry-based 2GB fallback applies (empty registry).
  const moduleFallback = loadOfflineWith(undefined)
  const fallback = await moduleFallback.decideOfflineQuota(offline.OFFLINE_MAX_TOTAL_BYTES)
  assert.equal(fallback.allowed, false)
})

// Re-bundle offline.ts with a navigator double injected.
function loadOfflineWith(navigatorDouble) {
  const module = { exports: {} }
  new Function("module", "exports", "localStorage", "caches", "navigator", "URL", result.outputFiles[0].text)(
    module, module.exports, undefined, undefined, navigatorDouble, URL)
  return module.exports
}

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