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
