'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const { createFakeRecycleBin } = require('./test-recycle-bin.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
// Compile the actual routes without importing the production port-3001 listener.
const compiledServer = require('./server-bundle.cjs')

// Mirrors the server's generateVideoId: assertions need the id a moved file gets.
function generateVideoId(filePath) {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

// The recycle-bin step shells out to PowerShell. Tests answer it with a fake
// bin (test-recycle-bin.cjs) that nothing real can reach: VIDEOVAULT_RECYCLE_BIN_ROOT
// points the server at a directory of the fixture, and the fake spawn moves
// each deleted file into it as a $I/$R pair, the way the shell would.

async function startServer(tempRoot, behavior, binRoot) {
  let capturedApp
  const remotes = new Map()
  let requestNumber = 0
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess({
    cwd: { value: () => tempRoot },
    env: { value: { ...process.env, VIDEOVAULT_RECYCLE_BIN_ROOT: binRoot } },
  })
  const spawn = createFakeRecycleBin({ binRoot, behavior })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'child_process' || id === 'node:child_process') {
        return { ...projectRequire('child_process'), spawn }
      }
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    process: isolatedProcess,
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
  const closeDatabase = typeof module.exports.__closeDatabase === 'function'
    ? module.exports.__closeDatabase
    : null
  // One-shot header lets fixtures spoof req.socket.remoteAddress, mirroring
  // how a LAN client would reach the endpoints.
  const server = http.createServer((req, res) => {
    const remote = remotes.get(req.headers['x-fixture-request'])
    remotes.delete(req.headers['x-fixture-request'])
    delete req.headers['x-fixture-request']
    if (remote) Object.defineProperty(req.socket, 'remoteAddress', { value: remote })
    capturedApp(req, res)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    behavior,
    async stop() {
      if (typeof closeDatabase === "function") closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { body, remoteAddress, headers } = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
            }),
            ...headers,
            'x-fixture-request': key,
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let body = null
            try { body = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
            resolve({ status: res.statusCode, text, body })
          })
        })
        req.on('error', reject)
        req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t, { videoName = 'clip.mp4' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-video-files-'))
  const behavior = { deleteFiles: false, scripts: [] }
  const binRoot = path.join(root, 'fake-recycle-bin')
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  const dirB = path.join(root, 'library-b')
  fs.mkdirSync(dirA)
  fs.mkdirSync(dirB)
  const videoPath = path.join(dirA, videoName)
  fs.writeFileSync(videoPath, Buffer.alloc(2048, 7))
  const id = generateVideoId(videoPath)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, { body })
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  server = await startServer(root, behavior, binRoot)
  const f = {
    root, id, api, videoPath, dirA, dirB, behavior, server, binRoot,
    // Batch move is 202 + progress poll now; this collapses the job contract
    // back into the single `{ moved, failed }` shape the assertions use.
    async moveBatch(body) {
      const started = await api('POST', '/api/videos/batch-move', body, 202)
      for (;;) {
        const progress = await api('GET', `/api/videos/batch-move/progress?batchId=${encodeURIComponent(started.batchId)}`)
        if (progress.state === 'done') return { moved: progress.moved, failed: progress.failed }
        if (progress.state === 'failed') throw new Error(progress.error ?? 'Batch move failed')
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    },
    dataDir: path.join(root, 'data'),
    readState: () => JSON.parse(JSON.stringify(server.state.getState())),
    snapshot: () => server.state.getSnapshot(),
    trashRows: () => server.state.select('SELECT video_id, recycle_record FROM recently_deleted'),
    async restart() {
      await server.stop()
      server = await startServer(root, behavior, binRoot)
      f.server = server
    },
    async seed(update) {
      const data = f.readState()
      update(data)
      server.state.setState(data)
      await f.restart()
    },
  }
  await api('POST', '/api/scan-paths', { path: dirA })
  await api('POST', '/api/scan-paths', { path: dirB })
  // Warm the library snapshot, mirroring a real session that has listed the library.
  await api('GET', '/api/videos')
  return f
}

test('batch delete refuses remote clients without touching anything', async t => {
  const f = await fixture(t)
  const before = f.readState()
  const rejected = await f.server.request('POST', '/api/videos/batch-delete',
    { body: { videoIds: [f.id] }, remoteAddress: '192.0.2.15' })
  assert.equal(rejected.status, 403)
  assert.deepEqual(rejected.body, { success: false, error: 'Deleting videos is only available to local clients' })
  assert.deepEqual(f.readState(), before)
  assert.ok(fs.existsSync(f.videoPath))
})

test('batch delete validates ids and unknown videos without side effects', async t => {
  const f = await fixture(t)
  const before = f.readState()
  for (const body of [{ videoIds: [] }, { videoIds: ['bad id'] }, { videoIds: [42] }]) {
    const response = await f.server.request('POST', '/api/videos/batch-delete', { body })
    assert.equal(response.status, 400, `payload ${JSON.stringify(body)}`)
    assert.deepEqual(response.body, { success: false, error: 'A non-empty videoIds array is required' })
  }
  const unknown = await f.server.request('POST', '/api/videos/batch-delete',
    { body: { videoIds: ['v_nonexistent'] } })
  assert.equal(unknown.status, 404)
  assert.deepEqual(f.readState(), before, 'rejected deletes must not save')
  assert.ok(fs.existsSync(f.videoPath))
})

test('deleting a video recycles the file and purges every trace of it', { skip: process.platform !== 'win32' && 'Windows recycle-bin behavior (PowerShell + $I/$R records); the linux app-trash path has no PowerShell or $I files' }, async t => {
  const f = await fixture(t)
  const faceId = 'face_1'
  await f.seed(data => {
    data.tags.push({ id: 't_keep', name: 'Keep', color: 'red' })
    data.videoMeta[f.id] = { rating: 4, country: 'Japan', scene: 'Travel', person: 'Alice', duration: 600 }
    data.videoTags[f.id] = ['t_keep']
    data.watchState[f.id] = { position: 100, duration: 600, watched: false, lastPlayedAt: 1 }
    data.faceProcessed[f.id] = true
    data.faces[faceId] = { id: faceId, videoId: f.id, clusterId: 'c1', descriptor: [0.1, 0.2], createdAt: 1 }
    data.faceClusters.c1 = { id: 'c1', name: 'Alice', centroid: [0.1], faceIds: [faceId], createdAt: 1 }
  })
  fs.writeFileSync(path.join(f.dataDir, 'faces', `${faceId}.jpg`), 'face thumb')
  fs.writeFileSync(path.join(f.dataDir, 'thumbnails', `${f.id}.jpg`), 'thumb')
  fs.writeFileSync(path.join(f.dataDir, 'thumbnails', `${f.id}.cover.jpg`), 'cover')
  fs.mkdirSync(path.join(f.dataDir, 'shots', f.id), { recursive: true })
  fs.writeFileSync(path.join(f.dataDir, 'shots', f.id, '0.jpg'), 'shot')
  const snapshotBefore = f.snapshot()
  assert.ok(snapshotBefore[f.id], 'the warm GET recorded the video in the snapshot')
  f.behavior.deleteFiles = true

  const result = await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  assert.deepEqual(result, { deleted: [f.id], kept: [], permanentDeleted: [] })

  assert.equal(fs.existsSync(f.videoPath), false, 'the file must leave the disk')
  // The trash row keeps the bin's own record for the file, so a restore or a
  // purge goes straight to it instead of searching the bin.
  const [row] = f.trashRows()
  assert.equal(row.video_id, f.id)
  assert.ok(row.recycle_record && fs.existsSync(row.recycle_record), 'the bin record is stored with the trash row')
  assert.equal(path.basename(row.recycle_record).slice(0, 2), '$I')
  const data = f.readState()
  assert.equal(data.videoMeta[f.id], undefined)
  assert.equal(data.videoTags[f.id], undefined)
  assert.equal(data.watchState[f.id], undefined)
  assert.equal(data.faceProcessed[f.id], undefined)
  assert.equal(data.faces[faceId], undefined)
  assert.deepEqual(data.faceClusters.c1.faceIds, [], 'deleted faces leave their cluster')
  assert.equal(fs.existsSync(path.join(f.dataDir, 'faces', `${faceId}.jpg`)), false)
  assert.equal(fs.existsSync(path.join(f.dataDir, 'thumbnails', `${f.id}.jpg`)), false)
  assert.equal(fs.existsSync(path.join(f.dataDir, 'thumbnails', `${f.id}.cover.jpg`)), false)
  assert.equal(fs.existsSync(path.join(f.dataDir, 'shots', f.id)), false)
  const snapshotAfter = f.snapshot()
  assert.equal(snapshotAfter[f.id], undefined, 'a later same-size file must not adopt the deleted identity')
})

test('the PowerShell delete script escapes apostrophes in file names', { skip: process.platform !== 'win32' && 'Windows recycle-bin behavior (PowerShell + $I/$R records); the linux app-trash path has no PowerShell or $I files' }, async t => {
  const f = await fixture(t, { videoName: "O'Brien clip.mp4" })
  const scripts = []
  f.behavior.scripts = scripts
  f.behavior.deleteFiles = true
  await f.api('GET', '/api/videos')
  await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  assert.ok(scripts.length > 0, 'the delete route must reach PowerShell')
  // Inside a PowerShell single-quoted string the only escape is a doubled
  // quote; a path with one apostrophe must appear as two.
  const script = scripts.find(value => value.includes("O''Brien clip.mp4"))
  assert.ok(script, `expected a doubled quote in: ${scripts.join('\n---\n')}`)
  assert.ok(!/O'Brien clip\.mp4'/.test(script), 'an unescaped quote would break out of the string')
})

test('a recycle-bin miss keeps the video and its metadata untouched', { skip: process.platform !== 'win32' && 'Windows recycle-bin behavior (PowerShell + $I/$R records); the linux app-trash path has no PowerShell or $I files' }, async t => {
  const f = await fixture(t)
  await f.seed(data => { data.videoMeta[f.id] = { rating: 2, country: '', scene: '', person: '' } })
  // behavior.deleteFiles stays false: the shell command runs but deletes nothing,
  // the way a cancelled or locked recycle-bin request leaves the file behind.
  const result = await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  assert.deepEqual(result, { deleted: [], kept: [{ id: f.id, error: 'file still exists (locked or cancelled)' }], permanentDeleted: [] })
  assert.ok(fs.existsSync(f.videoPath))
  const data = f.readState()
  assert.equal(data.videoMeta[f.id].rating, 2, 'metadata of a kept video must survive')
})

test('a file the bin did not take is reported as permanently deleted and gets no trash record', { skip: process.platform !== 'win32' && 'Windows recycle-bin behavior (PowerShell + $I/$R records); the linux app-trash path has no PowerShell or $I files' }, async t => {
  const f = await fixture(t)
  await f.seed(data => { data.videoMeta[f.id] = { rating: 3, country: '', scene: '', person: '' } })
  // The shell deleted the file for good — a full bin answered with "permanently
  // delete" — so no $I record exists for it.
  f.behavior.deleteFiles = true
  f.behavior.permanent = true

  const result = await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  assert.deepEqual(result, { deleted: [f.id], kept: [], permanentDeleted: [{ id: f.id, name: 'clip.mp4' }] })
  assert.equal(fs.existsSync(f.videoPath), false)
  assert.equal(f.trashRows().length, 0, 'nothing may claim the file is restorable')
  assert.equal(f.readState().videoMeta[f.id], undefined)
})

test('restore and purge act on the bin record the trash row stored', { skip: process.platform !== 'win32' && 'Windows recycle-bin behavior (PowerShell + $I/$R records); the linux app-trash path has no PowerShell or $I files' }, async t => {
  const f = await fixture(t)
  await f.seed(data => { data.videoMeta[f.id] = { rating: 5, country: '', scene: '', person: '' } })
  f.behavior.deleteFiles = true
  const contentOf = record => path.join(path.dirname(record), `$R${path.basename(record).slice(2)}`)

  await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  const first = f.trashRows()[0].recycle_record
  assert.ok(first && fs.existsSync(contentOf(first)), 'the bin holds the file as a $I/$R pair')

  const restored = await f.api('POST', `/api/trash/${f.id}/restore`, {})
  assert.equal(restored.videoId, f.id)
  assert.ok(fs.existsSync(f.videoPath), 'the file is back at its original path')
  assert.equal(fs.existsSync(first), false, 'the restore consumed the bin record')
  assert.equal(f.readState().videoMeta[f.id].rating, 5, 'the stashed metadata came back with it')
  assert.equal(f.trashRows().length, 0)

  // Deleted a second time, the row names the new record, and the purge
  // destroys exactly that pair.
  await f.api('GET', '/api/videos')
  await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  const second = f.trashRows()[0].recycle_record
  assert.ok(second && second !== first && fs.existsSync(contentOf(second)))
  const impact = await f.api('GET', `/api/trash/${f.id}/purge-impact`)
  const purged = await f.api('POST', `/api/trash/${f.id}/purge`, { previewToken: impact.previewToken })
  assert.equal(purged.purged, 1)
  assert.equal(fs.existsSync(contentOf(second)), false, 'the recycled file is destroyed')
  assert.equal(fs.existsSync(second), false)
  assert.equal(f.trashRows().length, 0)
})

test('batch move relocates the file and migrates its identity, metadata and caches', async t => {
  const f = await fixture(t)
  const faceId = 'face_1'
  await f.seed(data => {
    data.tags.push({ id: 't_keep', name: 'Keep', color: 'red' })
    data.videoMeta[f.id] = { rating: 5, country: 'UK', scene: 'Daily', person: '', duration: 300 }
    data.videoTags[f.id] = ['t_keep']
    data.watchState[f.id] = { position: 50, duration: 300, watched: true, lastPlayedAt: 2 }
    data.faceProcessed[f.id] = true
    data.faces[faceId] = { id: faceId, videoId: f.id, clusterId: 'c1', descriptor: [0.3], createdAt: 1 }
    data.faceClusters.c1 = { id: 'c1', name: 'Bob', centroid: [0.3], faceIds: [faceId], createdAt: 1 }
  })
  fs.writeFileSync(path.join(f.dataDir, 'thumbnails', `${f.id}.jpg`), 'thumb')
  fs.mkdirSync(path.join(f.dataDir, 'shots', f.id), { recursive: true })
  fs.writeFileSync(path.join(f.dataDir, 'shots', f.id, '0.jpg'), 'shot')
  const newPath = path.join(f.dirB, path.basename(f.videoPath))
  const newId = generateVideoId(newPath)

  const result = await f.moveBatch({ videoIds: [f.id], targetPath: f.dirB })
  assert.equal(result.moved.length, 1)
  assert.equal(result.moved[0].oldId, f.id)
  assert.equal(result.moved[0].newId, newId)
  assert.deepEqual(result.failed, [])
  assert.equal(fs.existsSync(f.videoPath), false)
  assert.ok(fs.existsSync(newPath), 'the file exists at the destination')

  const data = f.readState()
  assert.equal(data.videoMeta[f.id], undefined)
  assert.equal(data.videoMeta[newId].rating, 5, 'ratings follow the file')
  assert.deepEqual(data.videoTags[newId], ['t_keep'], 'tags are re-keyed, not duplicated')
  assert.equal(data.videoTags[f.id], undefined)
  // Watch rows are keyed per profile; the seed's bare-key row lands in the
  // default member's slice and follows the move like every other row.
  assert.equal(data.watchState[`default:${newId}`].position, 50)
  assert.equal(data.faces[faceId].videoId, newId, 'face records follow the file')
  assert.equal(fs.existsSync(path.join(f.dataDir, 'thumbnails', `${newId}.jpg`)), true)
  assert.equal(fs.existsSync(path.join(f.dataDir, 'shots', newId, '0.jpg')), true)
  const snapshot = f.snapshot()
  assert.equal(snapshot[f.id], undefined)
  assert.equal(snapshot[newId].path, newPath, 'the snapshot tracks the new location so reconcile never re-matches it')
})

test('batch move rejects bad targets and same-name collisions without losing files', async t => {
  const f = await fixture(t)
  const outside = path.join(f.root, 'outside')
  fs.mkdirSync(outside)
  const response1 = await f.server.request('POST', '/api/videos/batch-move',
    { body: { videoIds: [f.id], targetPath: outside } })
  assert.equal(response1.status, 400)
  assert.equal(response1.body.error, 'Target folder is not inside the loaded folders')

  const response2 = await f.server.request('POST', '/api/videos/batch-move',
    { body: { videoIds: [f.id], targetPath: path.join(f.root, 'missing-dir') } })
  assert.equal(response2.status, 400)
  assert.equal(response2.body.error, 'Target folder does not exist')

  // A name collision skips the colliding file but still reports a successful batch.
  fs.copyFileSync(f.videoPath, path.join(f.dirB, path.basename(f.videoPath)))
  const result = await f.moveBatch({ videoIds: [f.id], targetPath: f.dirB })
  assert.equal(result.moved.length, 0)
  assert.equal(result.failed[0].error, 'a file with the same name exists in the target folder')
  assert.ok(fs.existsSync(f.videoPath), 'the original file stays in place')
  assert.ok(fs.existsSync(path.join(f.dirB, path.basename(f.videoPath))))
})

test('moving into the same folder and empty targets are rejected without side effects', async t => {
  const f = await fixture(t)
  const before = f.readState()
  // "Already in the target folder" is a per-file failure inside the job, not a
  // request-level rejection: the batch completes with the file listed in
  // `failed` and nothing changed on disk.
  const result = await f.moveBatch({ videoIds: [f.id], targetPath: f.dirA })
  assert.deepEqual(result.failed, [{ id: f.id, error: 'already in the target folder' }])
  assert.deepEqual(result.moved, [])
  assert.deepEqual(f.readState(), before, 'a no-op move must not save')

  for (const body of [{ videoIds: [f.id] }, { videoIds: [f.id], targetPath: '' }]) {
    const rejected = await f.server.request('POST', '/api/videos/batch-move', { body })
    assert.equal(rejected.status, 400, `payload ${JSON.stringify(body)}`)
  }
  assert.deepEqual(f.readState(), before)
})

test('an idempotency key replays the first batch outcome instead of a false failure', async t => {
  const f = await fixture(t)
  f.behavior.deleteFiles = true
  const key = 'batch-delete-replay-1'
  const headers = { 'Idempotency-Key': key }
  const first = await f.server.request('POST', '/api/videos/batch-delete', {
    body: { videoIds: [f.id] }, headers,
  })
  assert.equal(first.status, 200, first.text)
  assert.deepEqual(first.body.data.deleted, [f.id])
  assert.deepEqual(first.body.data.kept, [])

  // The video and its file are gone now: replaying the same key must return the
  // recorded success instead of a fresh "file still exists" failure.
  const replay = await f.server.request('POST', '/api/videos/batch-delete', {
    body: { videoIds: [f.id] }, headers,
  })
  assert.equal(replay.status, 200, replay.text)
  assert.deepEqual(replay.body, first.body, 'the replay is identical to the first response')
})

// A cursor page carries 500 rows, so every counter the sidebar renders used to
// describe only that window ("500 videos" for a much larger library). The page
// response now ships whole-library aggregates; this pins the contract.
test('paged library responses carry whole-library counts, not just the page', async t => {
  const f = await fixture(t)
  const dirC = path.join(f.root, 'library-c')
  fs.mkdirSync(dirC)
  fs.writeFileSync(path.join(dirC, 'extra-one.mp4'), Buffer.alloc(1024, 3))
  fs.writeFileSync(path.join(dirC, 'extra-two.mp4'), Buffer.alloc(512, 4))
  await f.api('POST', '/api/scan-paths', { path: dirC })

  const page = await f.api('GET', '/api/videos?limit=1')
  assert.equal(page.videos.length, 1, 'the page itself stays limited to one row')
  assert.ok(page.nextCursor, 'more rows remain')
  assert.ok(page.counts, 'a paged response must include library counts')
  assert.equal(page.counts.total, 3)
  assert.equal(page.total, 3)
  assert.equal(page.counts.pathCounts[f.dirA], 1)
  assert.equal(page.counts.pathCounts[dirC], 2)
  assert.equal(page.counts.totalBytes, 2048 + 1024 + 512)
  assert.equal(page.counts.ratingCounts[0], 3, 'unrated videos still count')
  assert.equal(Object.values(page.counts.monthCounts).reduce((sum, n) => sum + n, 0), 3)
  assert.equal(Object.values(page.counts.yearCounts).reduce((sum, n) => sum + n, 0), 3)
})
