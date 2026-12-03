'use strict'

// The Node-side reader for the Windows recycle bin's `$I` records: the binary
// layout of a record, the name snapshot that bounds a delete's verification
// to the records the delete created, and the matching rules that decide
// whether a file is in the bin. VIDEOVAULT_RECYCLE_BIN_ROOT points the reader
// at a temporary directory, so nothing here touches a real bin.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')
const { metadataBuffer, SID_FOLDER } = require('../test-recycle-bin.cjs')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function load(binRoot, root) {
  const module = { exports: {} }
  const source = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'windows-bin.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  // The reader, and the logger it reports through, ask the process for its
  // environment and working directory; both are pointed at the fixture, so
  // the module's own defaults never name the real data directory.
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require: projectRequire,
    process: {
      env: { VIDEOVAULT_DATA_DIR: root, ...(binRoot ? { VIDEOVAULT_RECYCLE_BIN_ROOT: binRoot } : {}) },
      cwd: () => root,
    },
    Buffer,
    console,
  })
  return module.exports
}

const SIZE = 2048

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-windows-bin-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const binRoot = path.join(root, 'bin')
  const folder = path.join(binRoot, SID_FOLDER)
  fs.mkdirSync(folder, { recursive: true })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const write = (name, size = SIZE) => {
    const file = path.join(library, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.alloc(size, 7))
    return file
  }
  // Puts a file in the bin the way the shell does and returns its record path.
  const recycle = (file, recordName = Math.random().toString(16).slice(2, 8)) => {
    const iPath = path.join(folder, `$I${recordName}${path.extname(file)}`)
    fs.writeFileSync(iPath, metadataBuffer(path.resolve(file), fs.statSync(file).size))
    fs.renameSync(file, path.join(folder, `$R${recordName}${path.extname(file)}`))
    return iPath
  }
  // The volume every lookup is keyed by: these functions take a root, never
  // a file path.
  const volume = path.parse(path.resolve(root)).root
  return { root, volume, binRoot, folder, library, write, recycle, bin: load(binRoot, root) }
}

test('a Vista-and-later record yields the original path, the size and the deletion time', t => {
  const f = fixture(t)
  const file = f.write('视频 travel clip.mp4')
  const deletedAt = Date.UTC(2026, 10, 20, 8, 30, 0)
  const iPath = path.join(f.folder, '$Ia1b2c3.mp4')
  fs.writeFileSync(iPath, metadataBuffer(path.resolve(file), SIZE, deletedAt))

  const record = f.bin.readRecord(iPath)
  assert.equal(record.iPath, iPath)
  assert.equal(record.originalPath, path.resolve(file))
  assert.equal(record.size, SIZE)
  assert.equal(record.deletedAt, deletedAt)
  // The content file shares everything after the $ prefix.
  assert.equal(record.rPath, path.join(f.folder, '$Ra1b2c3.mp4'))
  assert.equal(f.bin.hasLiveContent(record), false, 'no $R was written for this record')
})

test('a legacy record yields its fixed-width ANSI path and no time', t => {
  const f = fixture(t)
  const bytes = Buffer.alloc(24 + 520)
  bytes.writeBigInt64LE(1n, 0)
  bytes.writeBigInt64LE(512n, 8)
  bytes.write('C:\\old\\movie.avi', 24, 'latin1')
  const iPath = path.join(f.folder, '$Ilegacy.avi')
  fs.writeFileSync(iPath, bytes)

  const record = f.bin.readRecord(iPath)
  assert.equal(record.originalPath, 'C:\\old\\movie.avi')
  assert.equal(record.size, 512)
  assert.equal(record.deletedAt, 0)
})

test('a missing, short or truncated record reads as null, never as a half-parsed path', t => {
  const f = fixture(t)
  assert.equal(f.bin.readRecord(path.join(f.folder, '$Inever-there.mp4')), null)

  const short = path.join(f.folder, '$Ishort.mp4')
  fs.writeFileSync(short, Buffer.alloc(23))
  assert.equal(f.bin.readRecord(short), null)

  // The length field promises more path than the file holds.
  const truncated = path.join(f.folder, '$Itruncated.mp4')
  const bytes = metadataBuffer(path.join(f.library, 'clip.mp4'), SIZE)
  bytes.writeInt32LE(4000, 24)
  fs.writeFileSync(truncated, bytes)
  assert.equal(f.bin.readRecord(truncated), null)
})

test('a snapshot bounds a verification to the records that appeared after it', t => {
  const f = fixture(t)
  f.recycle(f.write('older.mp4'))
  const snapshot = f.bin.snapshotBinNames(f.volume)

  const newer = f.recycle(f.write('newer.mp4'))
  // The module runs in its own realm, so its arrays are copied into this one
  // before deep comparison.
  assert.deepEqual([...f.bin.recordsSince(snapshot).map(record => record.iPath)], [newer],
    'only the record written after the snapshot is read')
  // A snapshot taken now already holds the record, so nothing more appeared.
  const since = f.bin.snapshotBinNames(f.volume)
  assert.deepEqual([...f.bin.recordsSince(since)], [])
})

test('a record that reused a snapshot name is invisible to the diff, and visible to a search', async t => {
  const f = fixture(t)
  // Windows names records `$I` plus six random hex digits; on a bin of
  // thousands a new record can land on a name the snapshot already holds.
  const first = f.write('first.mp4')
  f.recycle(first, 'abc123')
  const snapshot = f.bin.snapshotBinNames(f.volume)
  const second = f.write('second.mp4')
  const reused = f.recycle(second, 'abc123')

  // The caller must not read this as "not in the bin": the diff is a fast
  // path, a miss is confirmed against the volume.
  assert.deepEqual([...f.bin.recordsSince(snapshot)], [])
  const found = await f.bin.findRecord(f.volume, { name: 'second.mp4', size: SIZE, path: second })
  assert.equal(found.iPath, reused)
})

test('an exact original path outranks a file name, sizes must agree, and one record proves one file', t => {
  const f = fixture(t)
  const outer = path.join(f.library, 'clip.mp4')
  const inner = path.join(f.library, 'season two', 'clip.mp4')
  const records = [f.bin.readRecord(f.recycle(f.write('clip.mp4'))), f.bin.readRecord(f.recycle(f.write(path.join('season two', 'clip.mp4'))))]
  // The list is in the other order than the queries, so a zip would miss.
  const [outerProof, innerProof] = f.bin.matchRecords([
    { name: 'clip.mp4', size: SIZE, path: outer },
    { name: 'clip.mp4', size: SIZE, path: inner },
  ], records)
  assert.equal(outerProof.originalPath, outer)
  assert.equal(innerProof.originalPath, inner)

  // Without a path the record is matched on its leaf name alone.
  const [anyClip] = f.bin.matchRecords([{ name: 'clip.mp4', size: SIZE }], records)
  assert.equal(path.basename(anyClip.originalPath), 'clip.mp4')

  assert.equal(f.bin.matchRecords([{ name: 'clip.mp4', size: SIZE + 1, path: outer }], records)[0], null,
    'a different size is a different file')

  const [claimed, unproven] = f.bin.matchRecords([
    { name: 'clip.mp4', size: SIZE, path: outer },
    { name: 'clip.mp4', size: SIZE, path: path.join(f.library, 'elsewhere', 'clip.mp4') },
  ], [records[0]])
  assert.equal(claimed, records[0])
  assert.equal(unproven, null, 'the same record cannot stand in for a second file')
})

test('a record whose content file is gone proves nothing', t => {
  const f = fixture(t)
  const file = f.write('clip.mp4')
  const record = f.bin.readRecord(f.recycle(file))
  fs.rmSync(record.rPath)

  const [proof] = f.bin.matchRecords([{ name: 'clip.mp4', size: SIZE, path: file }], [record])
  assert.equal(proof, null)
})

test('findRecord stops at the exact record, settles for name and size, and skips dead records', async t => {
  const f = fixture(t)
  const elsewhere = f.bin.readRecord(f.recycle(f.write(path.join('other folder', 'clip.mp4'))))
  const file = f.write('clip.mp4')
  const exact = f.bin.readRecord(f.recycle(file))
  const drive = f.volume

  const found = await f.bin.findRecord(drive, { name: 'clip.mp4', size: SIZE, path: file })
  assert.equal(found.iPath, exact.iPath, 'the record for this very path wins over the same-named one')

  fs.rmSync(found.rPath)
  const fallback = await f.bin.findRecord(drive, { name: 'clip.mp4', size: SIZE, path: file })
  assert.equal(fallback.iPath, elsewhere.iPath, 'without the path match, name and size identify a record')
  fs.rmSync(elsewhere.rPath)
  assert.equal(await f.bin.findRecord(drive, { name: 'clip.mp4', size: SIZE, path: file }), null)
})

test('findRecordsForPath returns every record of one original path, the census sums their sizes', async t => {
  const f = fixture(t)
  const file = f.write('deleted twice.mp4')
  // Deleted, restored by hand, deleted again: two records, one path.
  const first = f.bin.readRecord(f.recycle(file, 'aaaaaa'))
  const second = f.bin.readRecord(f.recycle(f.write('deleted twice.mp4'), 'bbbbbb'))
  f.recycle(f.write('other.mp4', 4096))

  const found = await f.bin.findRecordsForPath(f.volume, file)
  assert.deepEqual([...found].map(record => path.basename(record.iPath)).sort(), ['$Iaaaaaa.mp4', '$Ibbbbbb.mp4'])

  assert.equal(await f.bin.measureUsedBytes(f.volume), SIZE + SIZE + 4096)
  assert.equal((await f.bin.readBinRecords(f.volume)).length, 3)
})

test('a record without its content file is not part of the bin: not found, not counted', async t => {
  const f = fixture(t)
  // What the shell's restore verb leaves behind: the record stays, the
  // content is gone.
  const file = f.write('clip.mp4')
  fs.writeFileSync(path.join(f.folder, '$Iorphan.mp4'), metadataBuffer(path.resolve(file), SIZE))
  fs.rmSync(file)

  const drive = f.volume
  assert.equal(await f.bin.findRecord(drive, { name: 'clip.mp4', size: SIZE, path: file }), null)
  assert.equal((await f.bin.findRecordsForPath(drive, file)).length, 0)
  assert.equal((await f.bin.readBinRecords(drive)).length, 0)
  assert.equal(await f.bin.measureUsedBytes(drive), 0)
})

test('every volume maps to the override while it is set, and to its own bin otherwise', t => {
  const f = fixture(t)
  const volume = path.parse(path.resolve(f.library)).root
  assert.equal(f.bin.binRootFor(volume), path.resolve(f.binRoot))
  assert.equal(f.bin.driveRootOf(path.join(f.library, 'clip.mp4')), volume)

  // The override answers for volume roots only. A file path passed where a
  // root belongs gets the bin it names — none — instead of the fake one, so
  // such a mix-up fails in the tests the way it would on a real machine.
  const file = path.join(f.library, 'clip.mp4')
  assert.equal(f.bin.binRootFor(file), path.join(file, '$Recycle.Bin'))

  const real = load(undefined, f.root)
  assert.equal(real.binRootFor(volume), path.join(volume, '$Recycle.Bin'))
})
