'use strict'

// The Windows branch of core/recycle against a fake bin: a delete is proven
// by the record that appeared, the record's path is handed back and takes a
// restore or purge straight to the entry, a reused record name cannot pass
// for a permanent deletion, and quotas pair the registry capacity with a
// usage census. PowerShell is replaced by test-recycle-bin.cjs and
// VIDEOVAULT_RECYCLE_BIN_ROOT points every volume at a temporary directory,
// so nothing here touches a real bin or starts a process.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')
const { createFakeRecycleBin, metadataBuffer, contentPathOf, SID_FOLDER } = require('./test-recycle-bin.cjs')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

const SIZE = 2048
const WIN = { platform: 'win32' }
const MEGABYTE = 1048576
// Every fixture lives under the temp directory, so this is the one volume
// the fake capacity probe has to report.
const VOLUME = path.parse(path.resolve(os.tmpdir())).root

let compiled = null
function compile() {
  if (compiled) return compiled
  compiled = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'core', 'recycle.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  return compiled
}

function fixture(t, { capacities = {}, recordDelayMs } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-windows-recycle-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const binRoot = path.join(root, 'bin')
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const behavior = { deleteFiles: true, scripts: [], recordDelayMs }
  const spawn = createFakeRecycleBin({ binRoot, behavior, capacities })
  const module = { exports: {} }
  vm.runInNewContext(compile(), {
    module,
    exports: module.exports,
    require: id => (id === 'child_process' || id === 'node:child_process')
      ? { ...projectRequire('child_process'), spawn }
      : projectRequire(id),
    // The data directory is pointed at the fixture too, so the module's own
    // defaults never name the real one.
    process: {
      platform: 'win32',
      cwd: process.cwd,
      env: { VIDEOVAULT_DATA_DIR: root, VIDEOVAULT_RECYCLE_BIN_ROOT: binRoot },
    },
    console,
    Buffer,
    setTimeout,
    clearTimeout,
  })
  const recycle = module.exports
  const write = name => {
    const file = path.join(library, name)
    fs.writeFileSync(file, Buffer.alloc(SIZE, 7))
    return file
  }
  // The route's own sequence for one file: snapshot, delete, verify.
  const deleteOne = async (name, { recordName } = {}) => {
    const file = write(name)
    behavior.nextRecordName = recordName
    const snapshot = recycle.snapshotRecycleBin([file], WIN)
    await recycle.deleteToRecycleBin([file], WIN)
    const [proof] = await recycle.verifyRecycleBinRecords([{ name, size: SIZE, path: file }], { ...WIN, snapshot })
    return { file, proof }
  }
  const withRecord = (name, file, proof) => ({ ...WIN, recycleRecord: proof?.recycleRecord ?? null })
  return { root, binRoot, library, behavior, recycle, write, deleteOne, withRecord }
}

test('a delete is proven by the record that appeared, which hands back its path', async t => {
  const f = fixture(t)
  const file = f.write('clip.mp4')
  const snapshot = f.recycle.snapshotRecycleBin([file], WIN)
  assert.ok(snapshot, 'the Windows branch takes a snapshot')
  await f.recycle.deleteToRecycleBin([file], WIN)
  assert.equal(fs.existsSync(file), false)

  const [proof, absent] = await f.recycle.verifyRecycleBinRecords([
    { name: 'clip.mp4', size: SIZE, path: file },
    { name: 'never recycled.mp4', size: SIZE, path: path.join(f.library, 'never recycled.mp4') },
  ], { ...WIN, snapshot })
  assert.ok(proof, 'the recycled file is in the bin')
  assert.equal(path.basename(proof.recycleRecord), '$I000001.mp4')
  assert.ok(fs.existsSync(proof.recycleRecord))
  assert.equal(absent, null, 'a file without a record was permanently deleted')

  const verdicts = await f.recycle.verifyInRecycleBinBatch([{ name: 'clip.mp4', size: SIZE, path: 'gone' }], WIN)
  assert.deepEqual([...verdicts], [true], 'the verdict-only wrapper still answers without a snapshot')
})

test('the shell writing its record after the delete answered is waited for, not mistaken for a permanent deletion', async t => {
  // The real shell needs 33–41 ms; a loaded machine more. The fake holds the
  // record back for a quarter of a second, past the first two looks.
  const f = fixture(t, { recordDelayMs: 250 })
  const file = f.write('clip.mp4')
  const snapshot = f.recycle.snapshotRecycleBin([file], WIN)
  await f.recycle.deleteToRecycleBin([file], WIN)
  assert.equal(fs.existsSync(file), false, 'the content leaves before the call answers')

  const [proof] = await f.recycle.verifyRecycleBinRecords([{ name: 'clip.mp4', size: SIZE, path: file }], { ...WIN, snapshot })
  assert.ok(proof, 'the proof waits for the record instead of reporting a permanent deletion')
})

test('a permanently deleted file gets no proof, with or without a snapshot', async t => {
  const f = fixture(t)
  f.behavior.permanent = true
  const file = f.write('clip.mp4')
  const item = { name: 'clip.mp4', size: SIZE, path: file }
  const snapshot = f.recycle.snapshotRecycleBin([file], WIN)
  await f.recycle.deleteToRecycleBin([file], WIN)

  const [diffed] = await f.recycle.verifyRecycleBinRecords([item], { ...WIN, snapshot })
  assert.equal(diffed, null)
  const [scanned] = await f.recycle.verifyRecycleBinRecords([item], WIN)
  assert.equal(scanned, null)
})

test('a record that reused a snapshot name still proves the delete', async t => {
  const f = fixture(t)
  // An earlier deletion left a record under the name Windows hands out again.
  const earlier = f.write('earlier.mp4')
  const reused = path.join(f.binRoot, SID_FOLDER, '$Iabc123.mp4')
  fs.writeFileSync(reused, metadataBuffer(path.resolve(earlier), SIZE))
  fs.renameSync(earlier, contentPathOf(reused))
  const file = f.write('clip.mp4')
  f.behavior.nextRecordName = 'abc123'
  const snapshot = f.recycle.snapshotRecycleBin([file], WIN)
  await f.recycle.deleteToRecycleBin([file], WIN)

  const [proof] = await f.recycle.verifyRecycleBinRecords([{ name: 'clip.mp4', size: SIZE, path: file }], { ...WIN, snapshot })
  assert.equal(proof?.recycleRecord, reused,
    'the miss is confirmed against the volume instead of passing for a permanent deletion')
})

test('a file the shell left in place is not searched for', async t => {
  const f = fixture(t)
  f.behavior.deleteFiles = false
  const file = f.write('clip.mp4')
  const snapshot = f.recycle.snapshotRecycleBin([file], WIN)
  await f.recycle.deleteToRecycleBin([file], WIN)

  const startedAt = Date.now()
  const [proof] = await f.recycle.verifyRecycleBinRecords([{ name: 'clip.mp4', size: SIZE, path: file }], { ...WIN, snapshot })
  assert.equal(proof, null)
  // A missing record is awaited for about a second before it counts as
  // absent (the shell writes it after the delete call answers); a file that
  // still exists must not sit through that.
  assert.ok(Date.now() - startedAt < 400, 'a kept file must not wait for a late record')
})

test('restore follows the stored record and puts the file back', async t => {
  const f = fixture(t)
  const { file, proof } = await f.deleteOne('clip.mp4')
  assert.equal(fs.existsSync(file), false)

  const restored = await f.recycle.restoreFromRecycleBin('clip.mp4', SIZE, file, f.withRecord('clip.mp4', file, proof))
  assert.equal(restored, true)
  assert.ok(fs.existsSync(file), 'the file is back at its path')
  assert.equal(fs.existsSync(contentPathOf(proof.recycleRecord)), false, 'the content left the bin')
  // The shell's verb leaves the record behind; the restore spends it.
  assert.equal(fs.existsSync(proof.recycleRecord), false, 'the record the shell leaves behind is removed')
  const undelete = f.behavior.scripts.find(script => script.includes("InvokeVerb('undelete')"))
  assert.ok(undelete.includes('$R000001.mp4'), 'the shell was pointed at the stored record, not a search result')
})

test('a legacy row without a stored record restores by searching the bin', async t => {
  const f = fixture(t)
  const { file } = await f.deleteOne('clip.mp4')

  assert.equal(await f.recycle.restoreFromRecycleBin('clip.mp4', SIZE, file, WIN), true)
  assert.ok(fs.existsSync(file))
})

test('a stored record is only trusted for a live entry of that very file', async t => {
  const f = fixture(t)
  // Gone: the bin was emptied in the meantime.
  const gone = await f.deleteOne('gone.mp4')
  fs.rmSync(contentPathOf(gone.proof.recycleRecord))
  fs.rmSync(gone.proof.recycleRecord)
  await assert.rejects(
    f.recycle.restoreFromRecycleBin('gone.mp4', SIZE, gone.file, f.withRecord('gone.mp4', gone.file, gone.proof)),
    /No matching file found in the recycle bin/)

  // Describes another file: not trusted, the bin is searched instead.
  const other = await f.deleteOne('other.mp4')
  const clip = await f.deleteOne('clip.mp4')
  assert.equal(await f.recycle.restoreFromRecycleBin('clip.mp4', SIZE, clip.file, f.withRecord('clip.mp4', clip.file, other.proof)), true)
  assert.ok(fs.existsSync(clip.file))

  // Lies outside a bin, as an imported path would: the same fallback.
  const abroad = await f.deleteOne('abroad.mp4')
  const planted = path.join(f.library, '$Iplanted.mp4')
  fs.writeFileSync(planted, metadataBuffer(path.resolve(abroad.file), SIZE))
  assert.equal(await f.recycle.restoreFromRecycleBin('abroad.mp4', SIZE, abroad.file, { ...WIN, recycleRecord: planted }), true)
  assert.ok(fs.existsSync(abroad.file))

  // A path that is back already is never overwritten.
  await assert.rejects(
    f.recycle.restoreFromRecycleBin('clip.mp4', SIZE, clip.file, f.withRecord('clip.mp4', clip.file, clip.proof)),
    /already exists at the original location/)
})

test('the shell refusing the restore is reported as such and leaves the entry alone', async t => {
  const f = fixture(t)
  const { file, proof } = await f.deleteOne('clip.mp4')
  f.behavior.refuseRestore = true

  await assert.rejects(
    f.recycle.restoreFromRecycleBin('clip.mp4', SIZE, file, f.withRecord('clip.mp4', file, proof)),
    /did not put the file back/)
  assert.equal(fs.existsSync(file), false)
  assert.ok(fs.existsSync(proof.recycleRecord), 'the entry stays, so Restore can be retried')
})

test('purge destroys the stored pair, and a second purge finds nothing', async t => {
  const f = fixture(t)
  const { file, proof } = await f.deleteOne('clip.mp4')
  const content = contentPathOf(proof.recycleRecord)
  assert.ok(fs.existsSync(content))

  assert.equal(await f.recycle.purgeFromRecycleBin(file, { ...WIN, recycleRecord: proof.recycleRecord }), 1)
  assert.equal(fs.existsSync(content), false, 'the file is unrecoverable')
  assert.equal(fs.existsSync(proof.recycleRecord), false)
  assert.equal(await f.recycle.purgeFromRecycleBin(file, { ...WIN, recycleRecord: proof.recycleRecord }), 0)
})

test('purge without a stored record searches the bin, and never removes what lies outside one', async t => {
  const f = fixture(t)
  const { file } = await f.deleteOne('clip.mp4')
  assert.equal(await f.recycle.purgeFromRecycleBin(file, WIN), 1, 'a legacy row is served by the search')
  assert.equal(fs.readdirSync(path.join(f.binRoot, SID_FOLDER)).length, 0)

  const { file: kept, proof } = await f.deleteOne('kept.mp4')
  const planted = path.join(f.library, '$Iplanted.mp4')
  fs.writeFileSync(planted, metadataBuffer(path.resolve(kept), SIZE))
  assert.equal(await f.recycle.purgeFromRecycleBin(kept, { ...WIN, recycleRecord: planted }), 0)
  assert.ok(fs.existsSync(planted), 'a record path from outside the bin removes nothing')
  assert.ok(fs.existsSync(contentPathOf(proof.recycleRecord)), 'nor does it touch the real entry')
})

test('quotas pair the registry capacity with the census, which the app keeps current', async t => {
  const f = fixture(t, { capacities: { [VOLUME]: 27648 } })
  const [empty] = await f.recycle.getRecycleBinQuotas(WIN, [path.join(f.library, 'clip.mp4')])
  assert.equal(empty.drive, VOLUME.toLowerCase())
  assert.equal(empty.maxBytes, 27648 * MEGABYTE)
  assert.equal(empty.usedBytes, 0)

  const { file, proof } = await f.deleteOne('clip.mp4')
  const [afterDelete] = await f.recycle.getRecycleBinQuotas(WIN, [file])
  assert.equal(afterDelete.usedBytes, SIZE, 'a verified delete adds its file without a new census')

  await f.recycle.restoreFromRecycleBin('clip.mp4', SIZE, file, f.withRecord('clip.mp4', file, proof))
  assert.equal((await f.recycle.getRecycleBinQuotas(WIN, [file]))[0].usedBytes, 0, 'the restore takes it back out')
})

test('a volume without a registry entry carries no capacity, so the precheck skips it', async t => {
  const f = fixture(t)
  const [quota] = await f.recycle.getRecycleBinQuotas(WIN, [path.join(f.library, 'clip.mp4')])
  assert.equal(quota.maxBytes, null)
  assert.equal(quota.usedBytes, 0)
})

test('the warm-up fills the figures in the background; other platforms take no snapshot', async t => {
  const f = fixture(t, { capacities: { [VOLUME]: 1024 } })
  f.recycle.warmRecycleBinUsage(WIN)
  await new Promise(resolve => setTimeout(resolve, 50))
  // Without paths the report covers every ready volume the probe listed.
  const quotas = await f.recycle.getRecycleBinQuotas(WIN)
  assert.equal(quotas.length, 1)
  assert.equal(quotas[0].drive, VOLUME.toLowerCase())
  assert.equal(quotas[0].maxBytes, 1024 * MEGABYTE)
  assert.equal(quotas[0].usedBytes, 0, 'the census of the empty bin has been stored by the warm-up')

  assert.equal(f.recycle.snapshotRecycleBin([path.join(f.library, 'clip.mp4')], { platform: 'linux' }), null)
})
