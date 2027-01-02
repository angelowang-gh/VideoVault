'use strict'

// Direct coverage for the in-memory meta change log. Route suites read its
// counters indirectly, but the eviction floor — the only thing that makes a
// client reload instead of silently missing edits — is never reached there.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function load() {
  const module = { exports: {} }
  const source = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'library-version.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require: projectRequire,
    process,
    console,
    URL,
    Buffer,
  })
  return module.exports
}

test('a delta returns the ids changed after the client baseline, deduplicated', () => {
  const lib = load()
  lib.noteVideoMetaChanged('v_a')
  lib.noteVideoMetaChanged('v_a')
  lib.noteVideoMetaChanged('v_b')
  // The module runs in its own VM realm: compare the copied arrays, not the
  // cross-realm objects (assert/strict also compares prototypes).
  const fromStart = lib.getVideoMetaDeltaSince(0)
  assert.equal(fromStart.reset, false)
  assert.equal(fromStart.currentVersion, 3)
  assert.deepEqual([...fromStart.videoIds], ['v_a', 'v_b'])
  const fromTwo = lib.getVideoMetaDeltaSince(2)
  assert.equal(fromTwo.currentVersion, 3)
  assert.deepEqual([...fromTwo.videoIds], ['v_b'])
  assert.deepEqual([...lib.getVideoMetaDeltaSince(3).videoIds], [])
})

test('an impossible baseline forces a reload instead of a partial patch', () => {
  const lib = load()
  lib.noteVideoMetaChanged('v_a')
  assert.equal(lib.getVideoMetaDeltaSince(2).reset, true, 'a baseline ahead of the counter')
  assert.equal(lib.getVideoMetaDeltaSince(-1).reset, true)
  assert.equal(lib.getVideoMetaDeltaSince(1.5).reset, true)
})

test('a client behind the evicted floor is told to reset', () => {
  const lib = load()
  for (let i = 0; i < 2001; i++) lib.noteVideoMetaChanged(`v${i}`)
  assert.equal(lib.getMetaVersion(), 2001)
  assert.equal(lib.getVideoMetaDeltaSince(0).reset, true, 'version 1 was evicted, so 0 cannot be patched')
  assert.equal(lib.getVideoMetaDeltaSince(1).reset, false, 'the floor itself is still reconcilable')
  assert.equal(lib.getVideoMetaDeltaSince(1).videoIds.length, 2000)
})

test('facets, collections and faces bump independent counters', () => {
  const lib = load()
  lib.noteFacetsChanged()
  lib.noteFacetsChanged()
  lib.noteCollectionsChanged()
  lib.noteFacesChanged()
  assert.equal(lib.getFacetVersion(), 2)
  assert.equal(lib.getCollectionsVersion(), 1)
  assert.equal(lib.getFaceVersion(), 1)
  assert.equal(lib.getMetaVersion(), 0, 'facet edits are not per-video meta edits')
})

test('a database restore clears every counter and log, so stale baselines reset', () => {
  // resetLibraryVersions runs after a backup is restored in place. The log
  // from before the restore names videos that may no longer exist; replaying
  // it would patch rows the restored database does not have.
  const lib = load()
  lib.noteVideoMetaChanged('v_a')
  lib.noteFacetsChanged()
  lib.noteCollectionsChanged()
  lib.noteFacesChanged()

  lib.resetLibraryVersions()

  assert.equal(lib.getMetaVersion(), 0)
  const delta = lib.getVideoMetaDeltaSince(0)
  assert.equal(delta.reset, false)
  assert.deepEqual([...delta.videoIds], [], 'the pre-restore log must not replay after a restore')
  // A client that kept its baseline across the restore is now ahead of the
  // counter: the only reconcilable answer is a full reload.
  assert.equal(lib.getVideoMetaDeltaSince(1).reset, true)
  assert.equal(lib.getFacetVersion(), 0)
  assert.equal(lib.getCollectionsVersion(), 0)
  assert.equal(lib.getFaceVersion(), 0)
})
