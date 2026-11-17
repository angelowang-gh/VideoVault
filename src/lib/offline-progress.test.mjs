// Offline progress queue: parking failed reports, the cap, and the replay
// loop (oldest first, stop on failure, server responses clear entries).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const projectRoot = path.resolve(import.meta.dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

const result = esbuild.buildSync({
  entryPoints: [path.join(projectRoot, 'src/lib/offline-progress.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
})

// A minimal localStorage double so the module's persistence runs for real.
function makeLocalStorage() {
  const store = new Map()
  return {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: key => { store.delete(key) },
    _store: store,
  }
}

function loadModule(localStorageDouble, fetchImpl) {
  const module = { exports: {} }
  new Function('module', 'exports', 'localStorage', 'fetch', result.outputFiles[0].text)(
    module, module.exports, localStorageDouble, fetchImpl,
  )
  return module.exports
}

const sample = (videoId, position) => ({ videoId, position, duration: 100, queuedAt: 0 })

test('enqueue parks reports and the cap drops the oldest', () => {
  const offline = loadModule(makeLocalStorage())
  // Cap 500: enqueue 501 distinct and the oldest 2 (v_a/v_b) plus v_0 drop.
  for (let i = 0; i < 501; i++) {
    offline.enqueueOfflineProgress({ videoId: `v_${i}`, position: i, queuedAt: 0 })
  }
  const queue = offline.readProgressQueue()
  assert.equal(queue.length, 500)
  assert.equal(queue[0].videoId, 'v_1', 'the oldest entries beyond the cap drop first')
})

test('flush replays oldest-first, clears successes, stops on failure', async () => {
  const storage = makeLocalStorage()
  const calls = []
  const fetchImpl = async (_url, options) => {
    calls.push(JSON.parse(options.body))
    // Fail the second replay to prove the loop stops and keeps the tail.
    if (calls.length === 2) return { ok: false, status: 503 }
    return { ok: true, status: 200 }
  }
  const offline = loadModule(storage, fetchImpl)
  offline.enqueueOfflineProgress({ ...sample('v_a', 10), queuedAt: 0 })
  offline.enqueueOfflineProgress({ ...sample('v_b', 20), queuedAt: 1 })
  offline.enqueueOfflineProgress({ ...sample('v_c', 30), queuedAt: 2 })
  const flushed = await offline.flushOfflineProgress()
  assert.equal(flushed, 1, 'only the first entry succeeded before the failure')
  assert.deepEqual(offline.readProgressQueue().map(entry => entry.videoId), ['v_b', 'v_c'])
  assert.equal(calls[0].position, 10, 'oldest first')
  assert.equal(calls[1].position, 20)
})

test('flush with an empty queue is a no-op; concurrent flushes collapse', async () => {
  const offline = loadModule(makeLocalStorage(), async () => ({ ok: true, status: 200 }))
  assert.equal(await offline.flushOfflineProgress(), 0)
  offline.enqueueOfflineProgress(sample('v_a', 5))
  // Second call while the first is in flight returns 0 instead of double-flushing.
  const [first] = await Promise.all([offline.flushOfflineProgress(), offline.flushOfflineProgress()])
  assert.equal(first, 1)
  assert.equal(offline.readProgressQueue().length, 0)
})

test('queueAfterEnqueue is a pure cap helper', () => {
  const offline = loadModule(makeLocalStorage())
  const existing = [sample('v_a', 1)]
  const next = offline.queueAfterEnqueue(existing, { ...sample('v_b', 2), queuedAt: 0 }, 2)
  assert.deepEqual(next.map(entry => entry.videoId), ['v_a', 'v_b'])
  const over = offline.queueAfterEnqueue(next, { ...sample('v_c', 3), queuedAt: 0 }, 2)
  assert.deepEqual(over.map(entry => entry.videoId), ['v_b', 'v_c'])
  assert.deepEqual(existing.length, 1, 'input untouched')
  void offline
})
