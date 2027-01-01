'use strict'

// Batch-operation atomicity: files-first leaves one interrupted shape per
// operation (files mutated, database not committed), and the startup recovery
// must finish exactly that shape — and only that shape. A committed
// purge/migration keeps its trash record, and a file that never moved keeps
// its database rows.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const { createRequire: createProjectRequire } = require('node:module')
const projectRequire = createProjectRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = require('./server-bundle.cjs')
const events = projectRequire('events')

function makeFakeSpawn() {
  return () => {
    const child = new events.EventEmitter()
    child.unref = () => {}
    return child
  }
}

// The fs the sandbox sees. One drive cannot produce EXDEV, so a cross-device
// move is out of reach here unless rename says so: the hook answers for each
// rename and a truthy answer becomes EXDEV. The other hooks sit in front of
// the calls such a move is made of, so a test can fail one of them on cue.
// What a hook throws is re-made in the sandbox's own Error class on the way
// in: one from this realm fails the bundle's instanceof check, and the
// message the test wants to see is lost to "move failed".
function wrapFs(hooks, SandboxError) {
  if (!hooks) return null
  const real = fs.promises
  const through = async (work, args) => {
    try { return await work(...args) } catch (err) {
      throw Object.assign(new SandboxError(err?.message), { code: err?.code })
    }
  }
  const promises = Object.create(real)
  promises.rename = (from, to) => through(async () => {
    if (await hooks.rename?.(from, to)) throw failure(`cross-device link not permitted: ${from} -> ${to}`, 'EXDEV')
    return real.rename(from, to)
  }, [from, to])
  for (const name of ['copyFile', 'rm']) {
    promises[name] = (...args) => through(async () => {
      await hooks[name]?.(...args)
      return real[name](...args)
    }, args)
  }
  // `promises` is a getter on the real module, so it is redefined rather than assigned.
  const wrapped = Object.create(fs)
  Object.defineProperty(wrapped, 'promises', { value: promises, enumerable: true, writable: true, configurable: true })
  wrapped.rmSync = (target, options) => {
    try { hooks.rmSync?.(target) } catch (err) {
      throw Object.assign(new SandboxError(err?.message), { code: err?.code })
    }
    return fs.rmSync(target, options)
  }
  return { fs: wrapped, promises }
}

// Every cross-directory rename inside the library is a cross-device one.
const acrossDrives = library => (from, to) => from.startsWith(library) && path.dirname(from) !== path.dirname(to)
const failure = (message, code) => Object.assign(new Error(message), { code })

async function startServer(tempRoot, fsHooks) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const module = { exports: {} }
  // The context is kept so the fs hooks can throw in the sandbox's realm
  // (its Error is not a property of the contextified object; it is read from
  // inside).
  const sandbox = vm.createContext({
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    process: makeIsolatedProcess( {
      cwd: { value: () => tempRoot },
      env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
    }),
    Buffer, TextDecoder, TextEncoder, console,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
  })
  const wrappedFs = wrapFs(fsHooks, vm.runInContext('Error', sandbox))
  sandbox.require = id => {
    if (id === 'express') return wrappedExpress
    if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
    if (wrappedFs && (id === 'fs' || id === 'node:fs')) return wrappedFs.fs
    if (wrappedFs && id === 'fs/promises') return wrappedFs.promises
    if (id === 'child_process' || id === 'node:child_process') {
      return { ...projectRequire('child_process'), spawn: makeFakeSpawn() }
    }
    return projectRequire(id)
  }
  vm.runInContext(compiledServer, sandbox, { filename: sourcePath, timeout: 15000 })
  assert.equal(typeof capturedApp, 'function')
  const closeDatabase = module.exports.__closeDatabase
  const server = http.createServer(capturedApp)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, body) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: payload === undefined ? {} : {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed = null
            try { parsed = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
            resolve({ status: res.statusCode, text, body: parsed })
          })
        })
        req.on('error', reject)
        req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

// `fsHooks` rides in front of the sandbox's fs. `restart` boots the bundle
// again on the same data directory — the restart a crashed run comes back
// from — and takes its own hooks, since the recovery is what runs there.
async function fixture(t, files, fsHooks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-batchops-'))
  const f = { root, paths: {}, ids: {} }
  t.after(async () => {
    try { await f.server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library, { recursive: true })
  const paths = {}
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(library, name)
    fs.writeFileSync(file, bytes)
    paths[name] = file
  }
  const boot = async hooks => {
    if (f.server) await f.server.stop()
    f.server = await startServer(root, hooks)
    f.state = f.server.state
  }
  f.restart = boot
  f.library = library
  f.paths = paths
  await boot(fsHooks)
  const scan = await f.server.request('POST', '/api/scan-paths', { path: library })
  assert.equal(scan.status, 200)
  const catalog = await f.server.request('GET', '/api/videos')
  assert.equal(catalog.status, 200)
  const ids = {}
  for (const [name, file] of Object.entries(paths)) {
    const video = catalog.body.data.videos.find(entry => entry.path === file)
    assert.ok(video, `${name} must be indexed`)
    ids[name] = video.id
  }
  f.ids = ids
  return f
}

const scalar = (state, sql, key) => state.select(sql)[0][key]

async function catalogOf(f) {
  const catalog = await f.server.request('GET', '/api/videos')
  assert.equal(catalog.status, 200, catalog.text)
  return catalog.body.data.videos
}

async function startMove(f, names, target) {
  const started = await f.server.request('POST', '/api/videos/batch-move', {
    videoIds: names.map(name => f.ids[name]), targetPath: target,
  })
  assert.equal(started.status, 202, started.text)
  return started.body.data.batchId
}

async function waitBatch(f, batchId) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const progress = await f.server.request('GET', `/api/videos/batch-move/progress?batchId=${encodeURIComponent(batchId)}`)
    assert.equal(progress.status, 200, progress.text)
    if (progress.body.data.state === 'done' || progress.body.data.state === 'failed') return progress.body.data
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail('the batch move did not settle')
}

test('an interrupted batch delete finishes at startup: trash record, purge, snapshot row gone', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(2048, 1), 'b.mp4': Buffer.alloc(2048, 2) })
  // The interrupted shape: the file was recycled (gone from disk) but the
  // process died before the database transaction committed. The journal is
  // the only witness.
  fs.unlinkSync(f.paths['a.mp4'])
  f.state.journalBatchDelete([{
    videoId: f.ids['a.mp4'], path: f.paths['a.mp4'], name: 'a.mp4', size: 2048,
  }])

  f.state.completeBatchOps()

  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM recently_deleted WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1,
    'the trash record must exist so the file stays restorable from the recycle bin')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM video_meta WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 0,
    'the purged video must carry no metadata rows')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 0,
    'the library snapshot row must be gone')
  // The journal is consumed: re-running the recovery must not re-stash
  // (which would downgrade the trash record the first pass kept).
  f.state.completeBatchOps()
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM recently_deleted WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1,
    'the recovery is idempotent')
})

test('a journaled delete whose file still exists leaves the database alone', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(2048, 1) })
  // The recycle failed for this file (locked, cancelled): the file is still
  // at its path, so the database must keep every row. The snapshot row is
  // what the recovery's committed-check looks at.
  f.state.journalBatchDelete([{
    videoId: f.ids['a.mp4'], path: f.paths['a.mp4'], name: 'a.mp4', size: 2048,
  }])

  f.state.completeBatchOps()

  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1,
    'a file that never left must keep its snapshot row')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM recently_deleted WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 0,
    'no trash record may appear for a video that was never recycled')
})

test('an interrupted batch move migrates the id at startup', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(2048, 1) })
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const toPath = path.join(target, 'a.mp4')
  // The interrupted shape: the file already moved, the id migration never ran.
  fs.renameSync(f.paths['a.mp4'], toPath)
  f.state.journalBatchMove([{
    videoId: f.ids['a.mp4'], from: f.paths['a.mp4'], to: toPath, name: 'a.mp4', size: 2048,
  }])

  f.state.completeBatchOps()

  const catalog = await f.server.request('GET', '/api/videos')
  assert.equal(catalog.status, 200)
  const videos = catalog.body.data.videos
  const moved = videos.find(entry => entry.path === toPath)
  assert.ok(moved, 'the moved file must be served under its new path-derived id')
  assert.notEqual(moved.id, f.ids['a.mp4'], 'the id must be the new path-derived one')
  assert.equal(videos.some(entry => entry.id === f.ids['a.mp4']), false,
    'the old id must be fully migrated away')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${moved.id}'`, 'n'), 1,
    'the snapshot row follows the new id')
  // Re-running must stay idempotent (the old-id records are gone).
  f.state.completeBatchOps()
  const again = await f.server.request('GET', '/api/videos')
  assert.equal(again.body.data.videos.some(entry => entry.id === moved.id), true,
    'a second recovery pass must not disturb the migrated state')
})

test('two overlapping delete journals are both recovered instead of the last one winning', async t => {
  const f = await fixture(t, {
    'a.mp4': Buffer.alloc(2048, 1), 'b.mp4': Buffer.alloc(2048, 2),
    'c.mp4': Buffer.alloc(2048, 3), 'd.mp4': Buffer.alloc(2048, 4),
  })
  // Two independent batches interrupted: each journal entry used to share one
  // key, so the second write erased the first batch's pending compensation.
  fs.unlinkSync(f.paths['a.mp4'])
  fs.unlinkSync(f.paths['b.mp4'])
  f.state.journalBatchDelete([{ videoId: f.ids['a.mp4'], path: f.paths['a.mp4'], name: 'a.mp4', size: 2048 }])
  f.state.journalBatchDelete([{ videoId: f.ids['b.mp4'], path: f.paths['b.mp4'], name: 'b.mp4', size: 2048 }])

  f.state.completeBatchOps()

  for (const name of ['a.mp4', 'b.mp4']) {
    assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM recently_deleted WHERE video_id = '${f.ids[name]}'`, 'n'), 1,
      `${name}'s trash record must be written by the recovery`)
    assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids[name]}'`, 'n'), 0,
      `${name}'s snapshot row must be purged by the recovery`)
  }
})

test('a journal whose video only carries tags or watch progress is still finished', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(2048, 1) })
  const id = f.ids['a.mp4']
  // Strip the two rows the old committed-check looked at, leaving only the
  // records it ignored — the exact shape that used to be skipped and then
  // cleared, orphaning those rows forever.
  f.state.exec('DELETE FROM library_snapshot WHERE video_id = ?', id)
  f.state.exec('DELETE FROM video_meta WHERE video_id = ?', id)
  f.state.exec('INSERT INTO video_tags (video_id, tags) VALUES (?, ?)', id, JSON.stringify(['t_orphan']))
  f.state.exec('INSERT INTO watch_state (video_id, position, duration, watched, last_played_at) VALUES (?, ?, ?, ?, ?)',
    id, 12, 120, 0, 1)
  f.state.reload()
  fs.unlinkSync(f.paths['a.mp4'])
  f.state.journalBatchDelete([{ videoId: id, path: f.paths['a.mp4'], name: 'a.mp4', size: 2048 }])

  f.state.completeBatchOps()

  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM video_tags WHERE video_id = '${id}'`, 'n'), 0,
    'tag membership must not be left orphaned')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM watch_state WHERE video_id = '${id}'`, 'n'), 0,
    'watch progress must not be left orphaned')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM recently_deleted WHERE video_id = '${id}'`, 'n'), 1,
    'the recycled file still needs its restorable trash record')
})

// A cross-device move copies first and removes the source last, so a process
// that dies in the middle leaves a shape on disk that the recovery has to
// read right: never lose the source, never take a half-written copy for the
// real thing, and never take a same-named file for the copy either.

test('a move interrupted while copying survives a restart: the partial copy goes, the source and its rows stay', async t => {
  // The process dies with the copy half done: the first kilobyte lands, then
  // nothing comes back.
  const stalled = Promise.withResolvers()
  const copying = Promise.withResolvers()
  let library
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) }, {
    rename: (...args) => acrossDrives(library)(...args),
    copyFile: async (from, to) => {
      fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 1024))
      copying.resolve(to)
      return stalled.promise
    },
  })
  library = f.library
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const source = f.paths['a.mp4']
  const destination = path.join(target, 'a.mp4')

  await startMove(f, ['a.mp4'], target)
  const part = await copying.promise

  // The interrupted shape, exactly as a force-killed run leaves it.
  assert.equal(path.dirname(part), target, 'the copy is staged in the target folder')
  assert.equal(path.extname(part), '.part')
  assert.equal(fs.statSync(part).size, 1024)
  assert.equal(fs.existsSync(destination), false)
  assert.equal(fs.readFileSync(source).equals(Buffer.alloc(4096, 1)), true)

  // The restart: the same data directory, a fresh process.
  await f.restart()
  f.state.completeBatchOps()

  assert.equal(fs.existsSync(part), false, 'the partial copy must be swept')
  assert.equal(fs.existsSync(destination), false, 'a half-written copy must not become the destination')
  assert.equal(fs.readFileSync(source).equals(Buffer.alloc(4096, 1)), true, 'the source must come through untouched')
  const videos = await catalogOf(f)
  assert.equal(videos.some(video => video.id === f.ids['a.mp4'] && video.path === source), true, 'the video is still served under its own id')
  assert.equal(videos.some(video => video.path === destination), false)
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1,
    'nothing moved, so nothing may migrate')
  assert.equal(f.state.moveJournals().length, 0, 'a settled journal is consumed')

  // Running the recovery again changes nothing.
  f.state.completeBatchOps()
  assert.equal(fs.existsSync(source), true)
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1)
})

test('a move interrupted after its copy was renamed into place finishes at the restart', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) })
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const source = f.paths['a.mp4']
  const destination = path.join(target, 'a.mp4')
  // The verified copy is in place and named right; only the source is still
  // there, and the journal says the move had begun.
  fs.copyFileSync(source, destination)
  f.state.journalBatchMove([{ videoId: f.ids['a.mp4'], from: source, to: destination, name: 'a.mp4', size: 4096, phase: 'moving' }])

  f.state.completeBatchOps()

  assert.equal(fs.existsSync(source), false, 'the redundant source is removed once the copy is known good')
  assert.equal(fs.readFileSync(destination).equals(Buffer.alloc(4096, 1)), true)
  const videos = await catalogOf(f)
  const moved = videos.find(video => video.path === destination)
  assert.ok(moved, 'the file is served where it now lives')
  assert.notEqual(moved.id, f.ids['a.mp4'])
  assert.equal(videos.some(video => video.id === f.ids['a.mp4']), false, 'the old id is fully migrated away')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${moved.id}'`, 'n'), 1)
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 0)
  assert.equal(f.state.moveJournals().length, 0)

  f.state.completeBatchOps()
  assert.equal((await catalogOf(f)).some(video => video.id === moved.id), true, 'a second pass must not disturb the migrated state')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${moved.id}'`, 'n'), 1)
})

test('a source that will not go at recovery keeps the journal, and the next start finishes the move', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) })
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const source = f.paths['a.mp4']
  const destination = path.join(target, 'a.mp4')
  fs.copyFileSync(source, destination)
  f.state.journalBatchMove([{ videoId: f.ids['a.mp4'], from: source, to: destination, name: 'a.mp4', size: 4096, phase: 'moving' }])

  const error = t.mock.method(console, 'error', () => {})
  await f.restart({ rmSync: file => { if (file === source) throw failure('resource busy', 'EBUSY') } })
  f.state.completeBatchOps()

  assert.equal(fs.existsSync(source), true)
  assert.equal(fs.existsSync(destination), true)
  assert.equal(f.state.moveJournals().length, 1, 'an unresolved item keeps its journal for the next start')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1,
    'the rows stay with the source until the move is really finished')
  assert.equal(error.mock.calls.length, 1, 'the stuck source is reported once')
  error.mock.restore()

  // The next start: the file is free now.
  await f.restart()
  f.state.completeBatchOps()

  assert.equal(fs.existsSync(source), false)
  assert.equal(fs.existsSync(destination), true)
  assert.equal((await catalogOf(f)).some(video => video.path === destination), true)
  assert.equal(f.state.moveJournals().length, 0)
})

test('a same-named file the batch refused to touch is left alone, whatever its size', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) })
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const source = f.paths['a.mp4']
  const stranger = path.join(target, 'a.mp4')
  // Same name and same size as the video: only the missing mark tells it
  // apart from a finished copy.
  fs.writeFileSync(stranger, Buffer.alloc(4096, 2))
  f.state.journalBatchMove([{ videoId: f.ids['a.mp4'], from: source, to: stranger, name: 'a.mp4', size: 4096 }])

  f.state.completeBatchOps()

  assert.equal(fs.readFileSync(source).equals(Buffer.alloc(4096, 1)), true)
  assert.equal(fs.readFileSync(stranger).equals(Buffer.alloc(4096, 2)), true, 'a file that was never this move\'s must not be removed')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1)
  assert.equal(f.state.moveJournals().length, 0)
})

test('both files of a marked move stay when their sizes do not match the journal', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) })
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const source = f.paths['a.mp4']
  const stranger = path.join(target, 'a.mp4')
  fs.writeFileSync(stranger, Buffer.alloc(1000, 2))
  f.state.journalBatchMove([{ videoId: f.ids['a.mp4'], from: source, to: stranger, name: 'a.mp4', size: 4096, phase: 'moving' }])
  const warning = t.mock.method(console, 'warn', () => {})

  f.state.completeBatchOps()

  assert.equal(fs.existsSync(source), true, 'the source is not removed on a copy that does not check out')
  assert.equal(fs.existsSync(stranger), true, 'nor is the other file')
  assert.equal(warning.mock.calls.length, 1)
  assert.match(String(warning.mock.calls[0].arguments), /sizes do not match the journal/)
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1)
  assert.equal(f.state.moveJournals().length, 0, 'the files are where they were and the rows agree with them: nothing is pending')
})

test('an item that never moved keeps its source; a leftover partial copy is swept without it', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1), 'b.mp4': Buffer.alloc(2048, 2) })
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  f.state.journalBatchMove([{ videoId: f.ids['a.mp4'], from: f.paths['a.mp4'], to: path.join(target, 'a.mp4'), name: 'a.mp4', size: 4096 }])
  const sweeping = f.state.journalBatchMove([{ videoId: f.ids['b.mp4'], from: f.paths['b.mp4'], to: path.join(target, 'b.mp4'), name: 'b.mp4', size: 2048 }])
  // The source is gone too — removed by hand, say — so only the partial is
  // left to speak for the move, and it says nothing.
  fs.unlinkSync(f.paths['b.mp4'])
  const part = f.state.partialCopyPath(path.join(target, 'b.mp4'), sweeping)
  fs.writeFileSync(part, Buffer.alloc(1000, 2))

  f.state.completeBatchOps()

  assert.equal(fs.readFileSync(f.paths['a.mp4']).equals(Buffer.alloc(4096, 1)), true)
  assert.equal(fs.existsSync(path.join(target, 'a.mp4')), false)
  assert.equal(fs.existsSync(part), false, 'a partial copy nobody will finish is removed')
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1,
    'a video that never moved keeps its rows')
  assert.equal(f.state.moveJournals().length, 0)
})

test('a cross-device move lands through the staged copy and leaves nothing behind', async t => {
  const copies = []
  let library
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) }, {
    rename: (...args) => acrossDrives(library)(...args),
    copyFile: async (from, to) => { copies.push(to) },
  })
  library = f.library
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const destination = path.join(target, 'a.mp4')

  const outcome = await waitBatch(f, await startMove(f, ['a.mp4'], target))

  assert.equal(outcome.state, 'done', outcome.error)
  assert.deepEqual(outcome.failed, [])
  assert.equal(copies.length, 1, 'the copy is made once')
  assert.equal(path.dirname(copies[0]), target, 'it is staged beside the destination, not on it')
  assert.equal(copies[0].endsWith('.part'), true)
  assert.equal(fs.existsSync(f.paths['a.mp4']), false)
  assert.equal(fs.readFileSync(destination).equals(Buffer.alloc(4096, 1)), true)
  assert.deepEqual(fs.readdirSync(target), ['a.mp4'], 'no partial file outlives the move')
  const videos = await catalogOf(f)
  assert.equal(videos.some(video => video.path === destination), true)
  assert.equal(videos.some(video => video.id === f.ids['a.mp4']), false)
  assert.equal(f.state.moveJournals().length, 0)
})

test('a copy that fails leaves neither a partial file nor a destination, and the source stays', async t => {
  let library
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) }, {
    rename: (...args) => acrossDrives(library)(...args),
    copyFile: async (from, to) => {
      fs.writeFileSync(to, Buffer.alloc(1024, 1))
      throw failure('disk full', 'ENOSPC')
    },
  })
  library = f.library
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)

  const outcome = await waitBatch(f, await startMove(f, ['a.mp4'], target))

  assert.equal(outcome.state, 'done')
  assert.equal(outcome.failed.length, 1)
  assert.equal(outcome.failed[0].id, f.ids['a.mp4'])
  assert.match(outcome.failed[0].error, /disk full/)
  assert.deepEqual(fs.readdirSync(target), [], 'the half-written copy is removed')
  assert.equal(fs.readFileSync(f.paths['a.mp4']).equals(Buffer.alloc(4096, 1)), true)
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1)
  assert.equal(f.state.moveJournals().length, 0)
})

test('a staged copy that cannot be renamed into place is removed, and the source stays', async t => {
  let library
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) }, {
    rename: async (from, to) => {
      if (from.endsWith('.part')) throw failure('access denied', 'EPERM')
      return acrossDrives(library)(from, to)
    },
  })
  library = f.library
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)

  const outcome = await waitBatch(f, await startMove(f, ['a.mp4'], target))

  assert.equal(outcome.state, 'done')
  assert.equal(outcome.failed.length, 1)
  assert.match(outcome.failed[0].error, /access denied/)
  assert.deepEqual(fs.readdirSync(target), [], 'a verified copy that was not renamed into place is not left lying around')
  assert.equal(fs.readFileSync(f.paths['a.mp4']).equals(Buffer.alloc(4096, 1)), true)
  assert.equal(f.state.moveJournals().length, 0)
})

test('a source that will not go after the copy is in place fails by name, and the copy stays', async t => {
  let library
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) }, {
    rename: (...args) => acrossDrives(library)(...args),
    rm: async file => { if (file === f.paths['a.mp4']) throw failure('resource busy', 'EBUSY') },
  })
  library = f.library
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const destination = path.join(target, 'a.mp4')

  const outcome = await waitBatch(f, await startMove(f, ['a.mp4'], target))

  assert.equal(outcome.state, 'done')
  assert.equal(outcome.failed.length, 1)
  assert.match(outcome.failed[0].error, /the copy was verified but the source could not be removed/, 'the failure says which half did not happen')
  assert.equal(fs.readFileSync(f.paths['a.mp4']).equals(Buffer.alloc(4096, 1)), true)
  assert.equal(fs.readFileSync(destination).equals(Buffer.alloc(4096, 1)), true, 'the verified copy is in place')
  assert.deepEqual(fs.readdirSync(target), ['a.mp4'])
})

test('a file that turns up at the destination during the copy is not overwritten, and the mark is taken back', async t => {
  // Two videos: the first loses its destination to a newcomer mid-copy, the
  // second is still being copied when the process dies. The batch is
  // interrupted after the first failed, so the journal it leaves behind
  // must not present that newcomer as the move's own copy.
  const stalled = Promise.withResolvers()
  const copying = Promise.withResolvers()
  let library
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1), 'b.mp4': Buffer.alloc(4096, 2) }, {
    rename: (...args) => acrossDrives(library)(...args),
    copyFile: async (from, to) => {
      if (from.endsWith('a.mp4')) {
        fs.writeFileSync(path.join(f.library, 'sub', 'a.mp4'), Buffer.from('a newcomer'))
        return
      }
      fs.writeFileSync(to, Buffer.alloc(1024, 2))
      copying.resolve(to)
      return stalled.promise
    },
  })
  library = f.library
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const newcomer = path.join(target, 'a.mp4')

  const batchId = await startMove(f, ['a.mp4', 'b.mp4'], target)
  const part = await copying.promise
  // The batch is still running: only the outcome of the first item is known.
  const running = (await f.server.request('GET', `/api/videos/batch-move/progress?batchId=${encodeURIComponent(batchId)}`)).body.data
  assert.equal(running.failed.length, 1, 'the first item failed on the newcomer')
  assert.match(running.failed[0].error, /same name exists in the target folder/)
  assert.equal(fs.readFileSync(newcomer, 'utf8'), 'a newcomer', 'rename must not replace a file that arrived meanwhile')
  assert.equal(fs.existsSync(f.paths['a.mp4']), true)
  const [journal] = f.state.moveJournals()
  assert.equal(journal.batchId, batchId)
  assert.equal(journal.items.find(item => item.from === f.paths['a.mp4']).phase, undefined,
    'a move that failed before its copy was in place must not stay marked')
  assert.equal(journal.items.find(item => item.from === f.paths['b.mp4']).phase, 'moving')

  // The restart runs the recovery on exactly that journal.
  await f.restart()
  f.state.completeBatchOps()

  assert.equal(fs.readFileSync(newcomer, 'utf8'), 'a newcomer', 'the recovery leaves the newcomer alone')
  assert.equal(fs.readFileSync(f.paths['a.mp4']).equals(Buffer.alloc(4096, 1)), true)
  assert.equal(fs.existsSync(part), false, 'the interrupted copy of the second item is swept')
  assert.equal(fs.readFileSync(f.paths['b.mp4']).equals(Buffer.alloc(4096, 2)), true)
  assert.equal(fs.existsSync(path.join(target, 'b.mp4')), false)
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['a.mp4']}'`, 'n'), 1)
  assert.equal(scalar(f.state, `SELECT COUNT(*) AS n FROM library_snapshot WHERE video_id = '${f.ids['b.mp4']}'`, 'n'), 1)
  assert.equal(f.state.moveJournals().length, 0)
})

test('a move that was being taken back when the process died is swept beside the source and ends where it is', async t => {
  const f = await fixture(t, { 'a.mp4': Buffer.alloc(4096, 1) })
  const target = path.join(f.library, 'sub')
  fs.mkdirSync(target)
  const source = f.paths['a.mp4']
  const destination = path.join(target, 'a.mp4')
  // The copy was in place and the source gone when the database side failed
  // and the files set off back — and the way back, a copy too, was cut short.
  fs.renameSync(source, destination)
  const batchId = f.state.journalBatchMove([{ videoId: f.ids['a.mp4'], from: source, to: destination, name: 'a.mp4', size: 4096, phase: 'moving' }])
  const part = f.state.partialCopyPath(source, batchId)
  fs.writeFileSync(part, Buffer.alloc(1024, 1))

  f.state.completeBatchOps()

  assert.equal(fs.existsSync(part), false, 'the interrupted copy back, beside the source, is swept')
  assert.equal(fs.existsSync(source), false, 'nothing half-written is put back in the source\'s place')
  assert.equal(fs.readFileSync(destination).equals(Buffer.alloc(4096, 1)), true)
  const moved = (await catalogOf(f)).find(video => video.path === destination)
  assert.ok(moved, 'the rows follow the file to where it ended up')
  assert.notEqual(moved.id, f.ids['a.mp4'])
  assert.equal(f.state.moveJournals().length, 0)
})
