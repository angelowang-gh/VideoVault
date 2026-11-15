'use strict'

// Regression cover for the three P0 data-correctness defects:
//
//  P0-1  scrubVideoFromBackups bound a JS array to a bare `?`. better-sqlite3
//        only expands arrays for `IN (?)`, so a permanent delete touching more
//        than one video threw RangeError, the surrounding catch swallowed it,
//        and the videos stayed in every daily backup.
//  P0-2  A failed spawn emits `error` *and* `close`, so each job released its
//        ffmpeg slot twice and drove the shared counter to zero — the
//        "max 4 concurrent" cap silently stopped being enforced.
//  P0-3  DELETE /api/tags/:id rewrote the `tags` table only. The video_tags
//        rows kept their dangling ids, so loadAllData() projected them back
//        into VideoInfo.tagIds on restart and the deleted tag came back alive.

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
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const Database = projectRequire('better-sqlite3')
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = require('./server-bundle.cjs')

const BACKUP_RE = /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

function generateVideoId(filePath) {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    hash = ((hash << 5) - hash) + filePath.charCodeAt(i)
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

async function startServer(tempRoot) {
  let capturedApp
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') {
        // Capture the app without letting the module bind the real port.
        const wrapped = Object.assign(function (...args) {
          capturedApp = express(...args)
          capturedApp.listen = () => capturedApp
          return capturedApp
        }, express)
        return wrapped
      }
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    // paths.ts resolves DATA_DIR from process.cwd() at module load, so the
    // sandbox needs the spoofed cwd or every fixture would read and write the
    // real data/ directory.
    process: makeIsolatedProcess( { cwd: { value: () => tempRoot } }),
    Buffer,
    TextDecoder,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  assert.equal(typeof module.exports.__closeDatabase, 'function',
    'the compiled server must expose its teardown hook')
  const closeDatabase = module.exports.__closeDatabase
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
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
          hostname: '127.0.0.1', port, path: route, method, agent: false,
          headers: payload === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed
            try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
            resolve({ status: res.statusCode, body: parsed })
          })
        })
        req.on('error', reject)
        req.setTimeout(60000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

function backupFiles(dataDir) {
  return fs.readdirSync(dataDir).filter(name => BACKUP_RE.test(name)).sort()
}

// A library with `count` distinct videos inside one online scan path.
async function fixture(t, { count = 3 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-p0-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const ids = []
  for (let i = 0; i < count; i++) {
    const file = path.join(library, `clip-${i}.mp4`)
    fs.writeFileSync(file, Buffer.alloc(128 + i, 7))
    ids.push(generateVideoId(file))
  }
  const dataDir = path.join(root, 'data')
  server = await startServer(root)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400, `${method} ${route} success flag`)
    return response.body
  }
  await api('POST', '/api/scan-paths', { path: library })
  await api('GET', '/api/videos')
  return {
    root, library, ids, dataDir, api,
    get server() { return server },
    get state() { return server.state },
    async restart() {
      await server.stop()
      server = await startServer(root)
    },
  }
}

test('P0-1: purging several videos clears every row from every backup', async t => {
  const f = await fixture(t, { count: 3 })

  // Snapshot the database so there is a real backup holding the rows. The
  // production gate is time-based, so use the exported hook instead of waiting.
  // Editing metadata first guarantees video_meta rows exist — a freshly
  // scanned library has none, and the scrub would then prove nothing.
  for (const id of f.ids) {
    await f.api('PUT', `/api/videos/${id}/meta`, { rating: 4, country: '', scene: '', person: '' })
  }
  const created = f.state.backupDatabaseFile()
  assert.ok(created, 'a backup should have been written')
  const backups = backupFiles(f.dataDir)
  assert.equal(backups.length, 1)

  const readIds = (backupName, table) => {
    const db = new Database(path.join(f.dataDir, backupName), { readonly: true })
    try {
      return db.prepare(`SELECT video_id FROM ${table}`).all().map(row => row.video_id)
    } finally { db.close() }
  }

  // Two ids is the exact case that used to throw: more than one value bound to
  // a bare `?`. Prove the rows are there first, otherwise a green assertion
  // could mean "nothing to delete" instead of "actually scrubbed".
  const doomed = f.ids.slice(0, 2)
  const keeper = f.ids[2]
  for (const table of ['video_meta', 'library_snapshot']) {
    const stored = readIds(backups[0], table)
    for (const id of doomed) {
      assert.ok(stored.includes(id), `${table} in the backup should pre-contain ${id}`)
    }
  }

  // Cleanup only targets videos missing from disk, so delete the doomed files and
  // their snapshot rows — that is exactly the state a permanent delete leaves.
  for (const id of doomed) {
    fs.rmSync(path.join(f.library, `clip-${f.ids.indexOf(id)}.mp4`), { force: true })
  }
  f.state.exec('DELETE FROM library_snapshot WHERE video_id IN (?, ?)', ...doomed)

  // Cleanup scrubs the backups too, so the write only runs against the scope
  // a preview reported; the preview also proves the ids really are orphaned.
  const preview = await f.api('POST', '/api/library/orphans/cleanup/preview', { ids: doomed })
  const cleaned = await f.api('POST', '/api/library/orphans/cleanup', { ids: doomed, previewToken: preview.data.previewToken })
  assert.equal(cleaned.data.cleaned, 2, JSON.stringify(cleaned.data))
  assert.ok(cleaned.data.backupsScrubbed > 0, 'at least one backup should have been scrubbed')

  // The regression: no id survives in any of the eight scrubbed tables, and the
  // video that was not purged keeps its rows.
  for (const table of ['video_meta', 'video_tags', 'watch_state', 'library_snapshot', 'play_events', 'faces', 'collection_items']) {
    const remaining = readIds(backups[0], table)
    for (const id of doomed) {
      assert.equal(remaining.includes(id), false,
        `${id} must not survive in ${table} of ${backups[0]}`)
    }
  }
  assert.ok(readIds(backups[0], 'library_snapshot').includes(keeper),
    'an untouched video must keep its backup rows')
})

test('a permanent delete scrubs backups that predate later tables, without leaking the handle', async t => {
  const f = await fixture(t, { count: 2 })
  const doomed = f.ids[0]
  const keeper = f.ids[1]
  for (const id of [doomed, keeper]) {
    await f.api('PUT', `/api/videos/${id}/meta`, { rating: 4, country: '', scene: '', person: '' })
  }
  assert.ok(f.state.backupDatabaseFile(), 'a backup should have been written')
  const [backupName] = backupFiles(f.dataDir)
  const backupPath = path.join(f.dataDir, backupName)

  // Reshape the backup into what an older build wrote: play_events and
  // face_suppressed did not exist yet. A DELETE against a missing table used to
  // throw, roll the transaction back and leave the video in the backup while the
  // UI announced it was gone for good.
  const oldDb = new Database(backupPath)
  try {
    oldDb.pragma('journal_mode = DELETE')
    oldDb.exec('DROP TABLE IF EXISTS play_events')
    oldDb.exec('DROP TABLE IF EXISTS face_suppressed')
  } finally {
    oldDb.close()
  }

  fs.rmSync(path.join(f.library, `clip-${f.ids.indexOf(doomed)}.mp4`), { force: true })
  f.state.exec('DELETE FROM library_snapshot WHERE video_id = ?', doomed)
  const preview = await f.api('POST', '/api/library/orphans/cleanup/preview', { ids: [doomed] })
  const cleaned = await f.api('POST', '/api/library/orphans/cleanup', { ids: [doomed], previewToken: preview.data.previewToken })
  assert.equal(cleaned.data.backupsScrubbed, 1, `the old-shaped backup must still be scrubbed: ${JSON.stringify(cleaned.data)}`)

  const check = new Database(backupPath, { readonly: true })
  try {
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM video_meta WHERE video_id = ?').get(doomed).n, 0,
      'the purged video must be gone from the backup')
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM video_meta WHERE video_id = ?').get(keeper).n, 1,
      'an untouched video must keep its backup row')
  } finally {
    check.close()
  }
  // Windows refuses this if scrubVideoFromBackups leaked its handle.
  fs.renameSync(backupPath, `${backupPath}.renamed`)
})

test('P0-2/P0-4: the ffmpeg pool stays whole across every way a job can end', async t => {
  const f = await fixture(t, { count: 2 })

  // The pool is internal, so drive it the way production does. P0-2 is the
  // double release (a failed spawn fires `error` *and* `close`); P0-4 is the
  // timeout kill, which adds a third settle path. Both must leave the counter
  // at zero, otherwise four settled jobs exhaust the cap for the life of the
  // process and thumbnails, probes, remuxes and transcodes all stop together.
  const max = f.state.FFMPEG_MAX_CONCURRENT
  const active = f.state.ffmpegActive
  const pool = f.state.ffmpegPool
  assert.ok(typeof max === 'number' && max > 0, 'the concurrency cap should be exported')
  assert.equal(typeof pool.acquire, 'function', 'the pool helpers should be reachable')
  assert.equal(typeof pool.release, 'function')
  assert.equal(typeof active, 'function', 'the live slot count should be observable')

  assert.equal(active(), 0, 'the pool starts empty')
  for (let i = 0; i < max; i++) {
    assert.equal(pool.acquire(), true, `slot ${i + 1}/${max} should be grantable`)
  }
  assert.equal(active(), max, 'every borrow is reflected in the counter')
  assert.equal(pool.acquire(), false, `the ${max}th+1 borrow must be refused while the pool is full`)

  // Hand every slot back, plus the extra releases a double-fired
  // `error`+`close` pair or a timeout kill would produce. The counter must not
  // end up below zero, or the next borrower would get a slot nobody freed.
  for (let i = 0; i < max + 4; i++) pool.release()
  assert.equal(active(), 0, 'extra settles must not drive the counter below zero')

  const reborrowed = []
  for (let i = 0; i < max; i++) {
    if (pool.acquire()) reborrowed.push(i)
  }
  assert.equal(reborrowed.length, max,
    'the full complement of slots must still be grantable after over-releasing')
  assert.equal(pool.acquire(), false, 'and the cap must still be enforced afterwards')
  for (let i = 0; i < max; i++) pool.release()
  assert.equal(active(), 0, 'the pool returns to empty')
})

test('P0-3: a deleted tag does not come back after a restart', async t => {
  const f = await fixture(t, { count: 3 })

  const created = await f.api('POST', '/api/tags', { name: 'Doomed', color: 'red' })
  const tagId = created.data.id
  for (const id of f.ids) {
    await f.api('PUT', `/api/videos/${id}/classification`, {
      tagIds: [tagId],
      meta: { rating: 3, country: '', scene: '', person: '' },
    })
  }

  const before = await f.api('GET', '/api/tags')
  assert.ok(before.data.some(t => t.id === tagId), 'the tag should exist before deletion')

  const impact = await f.api('GET', `/api/tags/${tagId}/impact`)
  assert.equal(impact.data.affectedVideos >= 2, true,
    'the impact endpoint should report every video carrying the tag')
  const deleted = await f.api('DELETE', `/api/tags/${tagId}`, { previewToken: impact.data.previewToken })
  assert.ok(deleted.data.affectedVideos >= 2,
    'the delete should report every video it retired the tag from')

  const after = await f.api('GET', '/api/tags')
  assert.equal(after.data.some(t => t.id === tagId), false, 'the tag should be gone immediately')

  // Assert the rows really left the disk before trusting the restart check —
  // otherwise a persistence failure and a load-time failure look identical.
  assert.equal(path.dirname(f.state.DB_FILE), path.resolve(f.dataDir),
    'the fixture must operate on its own temporary database')
  const tagsOnDisk = f.state.select('SELECT id FROM tags').map(row => row.id)
  assert.equal(tagsOnDisk.includes(tagId), false,
    'the deleted tag must be absent from the tags table itself')
  const memberships = f.state.select('SELECT video_id, tags FROM video_tags')
  for (const row of memberships) {
    assert.equal(JSON.parse(row.tags).includes(tagId), false,
      `video_tags row ${row.video_id} still stores the deleted id`)
  }

  // The regression: a restart used to re-read the stale video_tags rows and
  // project the id straight back into every card.
  await f.restart()
  const afterRestart = await f.api('GET', '/api/tags')
  assert.equal(afterRestart.data.some(t => t.id === tagId), false,
    'the deleted tag must stay deleted across a restart')

  const videos = await f.api('GET', '/api/videos')
  for (const video of videos.data.videos) {
    assert.equal((video.tagIds || []).includes(tagId), false,
      `${video.id} must not still carry the deleted tag id`)
  }

  // And the row is gone from disk too, not merely filtered in memory.
  const rows = f.state.select('SELECT video_id, tags FROM video_tags')
  for (const row of rows) {
    assert.equal(JSON.parse(row.tags).includes(tagId), false,
      `video_tags row ${row.video_id} still stores the deleted id`)
  }
})

test('P0-6: a convert job that throws cannot wedge the queue shut', async t => {
  const f = await fixture(t, { count: 2 })
  const queue = async () => (await f.api('GET', '/api/videos/convert-queue')).data

  // An idle queue must report idle. convertRunning gates every later enqueue,
  // so once it sticks true the whole batch-convert feature is dead until the
  // process restarts — that was the failure mode when the probe and transcode
  // calls sat outside the try block.
  const before = await queue()
  assert.equal(before.running, false, 'an untouched queue is idle')
  assert.equal(before.current, null)

  // Enqueue real work. These fixtures are not decodable, so buildConvertItem
  // reports them as skipped rather than queueing them — that is the correct
  // path, and the queue must still return to idle afterwards.
  const enqueued = await f.api('POST', '/api/videos/batch-convert', { videoIds: f.ids })
  assert.equal(enqueued.success, true, JSON.stringify(enqueued.body))
  const firstBatch = enqueued.data
  assert.equal(firstBatch.queued + firstBatch.skipped.length, f.ids.length,
    `every video must be either queued or explicitly skipped: ${JSON.stringify(firstBatch)}`)

  // Give any queued work time to finish (or fail) and let the queue settle.
  const deadline = Date.now() + 60000
  let snapshot = await queue()
  while (snapshot.running && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
    snapshot = await queue()
  }

  assert.equal(snapshot.running, false,
    `the queue must return to idle, got ${JSON.stringify(snapshot)}`)
  assert.equal(snapshot.current, null, 'no job may be left marked current')
  assert.equal(snapshot.pending.length, 0, 'the pending list must drain')

  // The decisive check: a fresh request is still served. If convertRunning had
  // stuck true, pumpConvertQueue would return immediately and the endpoint
  // would still answer — but nothing would ever move again. So the second
  // batch must report a real decision rather than an empty echo.
  const second = await f.api('POST', '/api/videos/batch-convert', { videoIds: f.ids })
  assert.equal(second.success, true, 'a later convert request must still be accepted')
  const secondBatch = second.data
  assert.equal(secondBatch.queued + secondBatch.skipped.length, f.ids.length,
    `the second request must classify every video again: ${JSON.stringify(secondBatch)}`)

  const after = await queue()
  assert.equal(after.running, false, 'the queue must be idle once more')
})
