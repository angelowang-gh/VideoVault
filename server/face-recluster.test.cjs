'use strict'

// The average-linkage re-cluster planner: pure function, no data layer, no
// ffmpeg, no onnx. Covers the rules that keep user data safe during auto
// merges: named anchors never dissolve, dismissed pairs never merge, chains
// resolve to the final surviving cluster.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const express = require('express')

// Loads the compiled server bundle in a sandbox pointed at an empty temp data
// directory. express is stubbed so the bundle's app.listen never binds a port.
function loadTestHooks(tempRoot) {
  const compiledServer = require('./server-bundle.cjs')
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess( {
    cwd: { value: () => tempRoot },
    env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => (id === 'express' ? wrappedExpress : require(id)),
    module,
    exports: module.exports,
    __filename: path.join(__dirname, 'index.ts'),
    __dirname,
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    console: { ...console, error: () => {} },
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
  }, { filename: path.join(__dirname, 'index.ts'), timeout: 10000 })
  return module.exports
}

async function withTempData(run) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-recluster-'))
  const bundleExports = loadTestHooks(tempRoot)
  try {
    return await run(bundleExports)
  } finally {
    bundleExports.__closeDatabase()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

// Unit vectors in a plane, parameterized by angle in degrees. The similarity
// of two vectors is exactly cos(angleA - angleB), so test data can be reasoned
// about in whole degrees: everything within ~29° of each other sits above the
// 0.42 bar (cos 29° ≈ 0.87), anything 70° apart sits below it (cos 70° ≈ 0.34).
function vectorAtAngle(degrees) {
  const rad = degrees * Math.PI / 180
  const v = new Array(512).fill(0)
  v[0] = Math.cos(rad)
  v[1] = Math.sin(rad)
  return v
}

function cluster(id, name, degrees, weight) {
  return { id, name, centroid: vectorAtAngle(degrees), weight }
}

test('unnamed clusters above the threshold merge into the heavier side', async () => {
  const merges = await withTempData(e => e.__test.reclusterTest.planClusterMerges([
    cluster('a', 'Person 1', 0, 5),
    cluster('b', 'Person 2', 6, 9),
  ], { threshold: 0.42 }))
  assert.deepEqual(Array.from(merges, m => ({ ...m })), [{ sourceId: 'a', targetId: 'b' }])
})

test('user-named clusters anchor: they absorb unnamed ones but never each other', async () => {
  const merges = await withTempData(e => e.__test.reclusterTest.planClusterMerges([
    cluster('named1', 'UrsulaMoor', 0, 3),
    cluster('named2', 'AnitaDark', 30, 2),
    cluster('p', 'Person 7', 8, 1),
  ], { threshold: 0.42 }))
  // named1+named2 are 30° apart (sim ≈ 0.87, well over the bar) but must not
  // fuse; p sits closest to named1 and joins it.
  assert.deepEqual(Array.from(merges, m => ({ ...m })), [{ sourceId: 'p', targetId: 'named1' }])
})

test('dismissed merge pairs are skipped', async () => {
  const merges = await withTempData(e => e.__test.reclusterTest.planClusterMerges([
    cluster('a', 'Person 1', 0, 5),
    cluster('b', 'Person 2', 6, 5),
  ], { threshold: 0.42, excludedPairs: new Set(['a|b']) }))
  assert.deepEqual(Array.from(merges, m => ({ ...m })), [])
})

test('merge chains resolve to the final surviving cluster', async () => {
  const merges = await withTempData(e => e.__test.reclusterTest.planClusterMerges([
    cluster('a', 'Person 1', 0, 1),
    cluster('b', 'Person 2', 10, 1),
    cluster('c', 'Person 3', 20, 1),
  ], { threshold: 0.42 }))
  // Merge order between equally-weighted neighbors is not asserted; whatever
  // the order, all three must end up in one cluster.
  const home = id => {
    let current = id
    for (;;) {
      const merge = merges.find(m => m.sourceId === current)
      if (!merge) return current
      current = merge.targetId
    }
  }
  const homes = new Set([home('a'), home('b'), home('c')])
  assert.equal(homes.size, 1)
})

test('pairs below the threshold stay apart', async () => {
  const merges = await withTempData(e => e.__test.reclusterTest.planClusterMerges([
    cluster('a', 'Person 1', 0, 1),
    cluster('b', 'Person 2', 70, 1),
  ], { threshold: 0.42 }))
  assert.deepEqual(Array.from(merges, m => ({ ...m })), [])
})

test('auto-generated names are detected, real names anchor', async () => {
  await withTempData(e => {
    const hooks = e.__test.reclusterTest
    assert.equal(hooks.isUserNamedCluster('Person 4313'), false)
    assert.equal(hooks.isUserNamedCluster('Person 12'), false)
    assert.equal(hooks.isUserNamedCluster('UrsulaMoor'), true)
  })
})

test('default names never reuse a number freed by a merge or delete', async () => {
  await withTempData(e => {
    const hooks = e.__test.reclusterTest
    // The count is 2 after these deletions, but "Person 12" is still in use.
    assert.equal(hooks.nextPersonName({ a: { name: 'Person 1' }, b: { name: 'Person 12' } }), 'Person 13')
    assert.equal(hooks.nextPersonName({}), 'Person 1')
    assert.equal(hooks.nextPersonName({ a: { name: 'UrsulaMoor' } }), 'Person 1')
  })
})
