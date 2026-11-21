'use strict'

// Cross-platform trash: Windows uses the real per-volume recycle bin, while
// macOS/Linux fall back to an app-owned trash directory with an index. The
// helpers take an injectable platform + trashRoot so the non-Windows branch is
// covered on every host (the Windows branch already rides along in
// trash.test.cjs, which needs a real recycle bin).

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function load() {
  const module = { exports: {} }
  const source = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'core', 'recycle.ts')],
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
    Buffer,
    setTimeout,
    clearTimeout,
  })
  return module.exports
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-app-trash-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const library = path.join(root, 'library')
  const trashRoot = path.join(root, 'data', 'trash')
  fs.mkdirSync(library, { recursive: true })
  const write = (name, size) => {
    const file = path.join(library, name)
    fs.writeFileSync(file, Buffer.alloc(size, 9))
    return file
  }
  return { root, library, trashRoot, write, options: { platform: 'linux', trashRoot } }
}

test('app trash: delete moves files aside and verification proves presence', async t => {
  const recycle = load()
  const f = fixture(t)
  const first = f.write('first.mp4', 128)
  const second = f.write('second.mp4', 256)

  await recycle.deleteToRecycleBin([first, second], f.options)

  assert.equal(fs.existsSync(first), false, 'the file leaves its original folder')
  assert.equal(fs.existsSync(second), false)
  const index = recycle.readAppTrashIndex(f.trashRoot)
  assert.equal(index.length, 2)
  assert.deepEqual([...index.map(entry => entry.name)].sort(), ['first.mp4', 'second.mp4'])
  for (const entry of index) {
    assert.ok(fs.existsSync(path.join(f.trashRoot, entry.storedName)), 'the stored copy exists')
  }

  assert.deepEqual(
    [...await recycle.verifyInRecycleBinBatch([
      { name: 'first.mp4', size: 128, path: first },
      { name: 'second.mp4', size: 256, path: second },
    ], f.options)],
    [true, true],
  )
  // A different original path with the same name must not borrow the entry.
  assert.deepEqual(
    [...await recycle.verifyInRecycleBinBatch([{ name: 'first.mp4', size: 128, path: path.join(f.library, 'other', 'first.mp4') }], f.options)],
    [false],
  )
})

test('app trash: restore brings the file back and consumes the index entry', async t => {
  const recycle = load()
  const f = fixture(t)
  const file = f.write('movie.mkv', 512)

  await recycle.deleteToRecycleBin([file], f.options)
  assert.equal(fs.existsSync(file), false)

  const restored = await recycle.restoreFromRecycleBin('movie.mkv', 512, file, f.options)
  assert.equal(restored, true)
  assert.ok(fs.existsSync(file), 'the file is back at its original path')
  assert.equal(fs.readFileSync(file).length, 512)
  assert.equal(recycle.readAppTrashIndex(f.trashRoot).length, 0)
})

test('app trash: restore refuses a name conflict instead of overwriting', async t => {
  const recycle = load()
  const f = fixture(t)
  const file = f.write('clash.mp4', 64)
  await recycle.deleteToRecycleBin([file], f.options)

  f.write('clash.mp4', 32) // a new file took the original name
  await assert.rejects(
    () => recycle.restoreFromRecycleBin('clash.mp4', 64, file, f.options),
    /already exists/,
  )
  assert.equal(fs.readFileSync(file).length, 32, 'the conflicting file is untouched')
  assert.equal(recycle.readAppTrashIndex(f.trashRoot).length, 1, 'the entry stays restorable')
})

test('app trash: purge destroys the stored copy and clears the entry', async t => {
  const recycle = load()
  const f = fixture(t)
  const file = f.write('gone.mp4', 256)
  await recycle.deleteToRecycleBin([file], f.options)
  const [entry] = recycle.readAppTrashIndex(f.trashRoot)

  const purged = await recycle.purgeFromRecycleBin(file, f.options)
  assert.equal(purged, 1)
  assert.equal(fs.existsSync(path.join(f.trashRoot, entry.storedName)), false, 'the stored bytes are gone')
  assert.equal(recycle.readAppTrashIndex(f.trashRoot).length, 0, 'the entry is consumed')
  assert.equal(await recycle.purgeFromRecycleBin(file, f.options), 0, 'purging twice finds nothing')
})

test('app trash: no quota precheck outside Windows', async () => {
  const recycle = load()
  assert.equal((await recycle.getRecycleBinQuotas({ platform: 'linux' })).length, 0)
  assert.equal((await recycle.getRecycleBinQuotas({ platform: 'darwin' })).length, 0)
})

test('app trash: deleting an already-missing file is a no-op', async t => {
  const recycle = load()
  const f = fixture(t)
  const missing = path.join(f.library, 'missing.mp4')

  await recycle.deleteToRecycleBin([missing], f.options)
  assert.equal(recycle.readAppTrashIndex(f.trashRoot).length, 0)
})
