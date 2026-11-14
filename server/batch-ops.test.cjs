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

async function startServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
      if (id === 'child_process' || id === 'node:child_process') {
        return { ...projectRequire('child_process'), spawn: makeFakeSpawn() }
      }
      return projectRequire(id)
    },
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
  }, { filename: sourcePath, timeout: 15000 })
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

async function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-batchops-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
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
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { path: library })
  assert.equal(scan.status, 200)
  const catalog = await server.request('GET', '/api/videos')
  assert.equal(catalog.status, 200)
  const ids = {}
  for (const [name, file] of Object.entries(paths)) {
    const video = catalog.body.data.videos.find(entry => entry.path === file)
    assert.ok(video, `${name} must be indexed`)
    ids[name] = video.id
  }
  return { root, library, paths, ids, server, state: server.state }
}

const scalar = (state, sql, key) => state.select(sql)[0][key]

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
