'use strict'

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
const sourcePath = path.join(__dirname, 'index.ts')
// Compile the actual routes without importing the production port-3001 listener.
const compiledServer = require('./server-bundle.cjs')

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
  const remotes = new Map()
  let requestNumber = 0
  const writes = []
  const observedFs = Object.create(fs)
  for (const method of ['writeFileSync', 'writeFile']) {
    observedFs[method] = (...args) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : args[0]
      assert.equal(typeof file, 'string', 'fixture saves should use a file path')
      const relative = path.relative(tempRoot, file)
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
        'the isolated server must never write outside its temporary fixture')
      writes.push(file)
      return fs[method](...args)
    }
  }
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  // This fixture drives the app-owned trash branch (`platform: 'linux'`) on
  // purpose: the Windows branch deletes the fixture into the machine's REAL
  // recycle bin and then finds it again by walking every `$I*` record on every
  // volume. That makes the suite depend on how much history this PC happens to
  // keep in C:\$Recycle.Bin — it went from "occasionally slow" to a hard
  // 60s-timeout once that bin reached ~2000 entries, and it left every run with
  // a dozen extra records. The app trash path is a genuine production path
  // (macOS/Linux), is deterministic, and these assertions are about the routes
  // (stash → restore → metadata comes back), not about the PowerShell script.
  // The Windows branch itself is covered without the real bin: its helpers
  // run against a fake bin in windows-recycle.test.cjs, and the routes do too
  // in video-files.test.cjs and duplicates-resolve.test.cjs, through the
  // VIDEOVAULT_RECYCLE_BIN_ROOT seam.
  const isolatedProcess = makeIsolatedProcess({
    cwd: { value: () => tempRoot },
    platform: { value: 'linux' },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'fs' || id === 'node:fs') return observedFs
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
  const port = server.address().port
  return {
    state: module.exports.__test,
    writes,
    resetIO() { writes.length = 0 },
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, body, { remoteAddress, headers } = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }),
            ...headers,
            'x-fixture-request': key,
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.setTimeout(60000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-trash-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videoPath = path.join(library, 'keepme.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(128, 7))
  const id = generateVideoId(videoPath)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  server = await startServer(root)
  const f = {
    root, library, id, api, videoPath, dataDir: path.join(root, 'data'),
    server,
    async restart() {
      await server.stop()
      server = await startServer(root)
      f.server = server
    },
  }
  await api('POST', '/api/scan-paths', { path: library })
  await api('GET', '/api/videos')
  // Give the video a rating, tags and watch progress so the restore can prove
  // the metadata stash comes back with the file.
  const tag = await api('POST', '/api/tags', { name: 'Keep', color: 'red' })
  await api('PUT', `/api/videos/${id}/classification`, { tagIds: [tag.id], meta: { rating: 4, country: 'Japan', scene: 'Travel', person: '' } })
  await api('PUT', `/api/videos/${id}/progress`, { position: 77, duration: 600 })
  return f
}

test('deleting stashes a restorable record; restore brings the file and metadata back', async t => {
  const f = await fixture(t)

  const deleted = await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  assert.deepEqual(deleted.deleted, [f.id])
  assert.equal(fs.existsSync(f.videoPath), false, 'the file went to the recycle bin')

  const trash = await f.api('GET', '/api/trash')
  assert.equal(trash.items.length, 1)
  const record = trash.items[0]
  assert.equal(record.videoId, f.id)
  assert.equal(record.name, 'keepme.mp4')
  assert.equal(record.path, f.videoPath)

  // The video itself is gone from the library while deleted.
  const catalogWhileDeleted = await f.api('GET', '/api/videos')
  assert.equal(catalogWhileDeleted.videos.find(v => v.id === f.id), undefined)

  const restored = await f.api('POST', `/api/trash/${f.id}/restore`, {})
  assert.equal(restored.videoId, f.id)
  assert.ok(fs.existsSync(f.videoPath), 'the file came back to its original path')

  assert.equal((await f.api('GET', '/api/trash')).items.length, 0, 'the record is consumed by the restore')

  const catalog = await f.api('GET', '/api/videos')
  const video = catalog.videos.find(v => v.id === f.id)
  assert.ok(video, 'the restored video is registered again under the same id')
  assert.equal(video.meta.rating, 4, 'the rating travels with the restore')
  assert.deepEqual(video.tagIds.length, 1, 'the tag membership travels with the restore')
  assert.equal(video.watch.position, 77, 'watch progress travels with the restore')

  assert.equal((await f.api('GET', '/api/trash')).items.length, 0)
})

test('discarding a record removes only the restore entry', async t => {
  const f = await fixture(t)
  await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })

  await f.api('DELETE', `/api/trash/${f.id}`)
  assert.equal((await f.api('GET', '/api/trash')).items.length, 0)
  assert.equal(fs.existsSync(f.videoPath), false, 'discarding leaves the file in the recycle bin')

  await f.api('DELETE', `/api/trash/${f.id}`, undefined, 404)
})

test('trash reveal refuses unknown ids, missing folders and remote clients', async t => {
  const f = await fixture(t)
  await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })

  await f.api('POST', `/api/trash/v_unknown/reveal`, {}, 404)

  // The folder of the recycled file is gone: nothing left to open.
  fs.rmSync(f.library, { recursive: true, force: true, maxRetries: 3 })
  await f.api('POST', `/api/trash/${f.id}/reveal`, {}, 404)

  const remote = await f.server.request('POST', `/api/trash/${f.id}/reveal`, {},
    { remoteAddress: '192.0.2.15', headers: { Origin: 'http://evil.example' } })
  assert.equal(remote.status, 403)
})

test('purging destroys the recycle bin entry and removes the restore record', async t => {
  const f = await fixture(t)
  // A daily backup taken while the video is alive is the "archaeology" copy a
  // later purge must scrub.
  const backupPath = f.server.state.backupDatabaseFile()
  assert.ok(backupPath, 'a daily backup was created')
  const Database = projectRequire('better-sqlite3')
  const beforeDb = new Database(backupPath)
  const before = beforeDb.prepare('SELECT COUNT(*) AS n FROM video_meta WHERE video_id = ?').get(f.id)
  beforeDb.close()
  assert.ok(before.n >= 1, 'the backup holds the video rows while the video exists')

  await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  assert.equal(fs.existsSync(f.videoPath), false, 'the file is in the recycle bin before the purge')

  // The purge is the one irreversible operation, so it reports its scope and
  // refuses to run without the matching token.
  const impact = await f.api('GET', `/api/trash/${f.id}/purge-impact`)
  assert.equal(impact.videoId, f.id)
  assert.ok(impact.previewToken)
  await f.api('POST', `/api/trash/${f.id}/purge`, {}, 409)

  const purged = await f.api('POST', `/api/trash/${f.id}/purge`, { previewToken: impact.previewToken })
  assert.equal(purged.purged, 1, 'the recycle bin entry must be located and destroyed')
  assert.ok(purged.backupsScrubbed >= 1, 'the daily backup must be scrubbed')
  assert.equal((await f.api('GET', '/api/trash')).items.length, 0, 'the record is consumed by the purge')

  const check = new Database(backupPath)
  const after = check.prepare('SELECT COUNT(*) AS n FROM video_meta WHERE video_id = ?').get(f.id)
  check.close()
  assert.equal(after.n, 0, 'the backup no longer holds the video rows')

  await f.api('POST', `/api/trash/${f.id}/purge`, {}, 404)
})

test('trash endpoints reject unknown ids and remote clients', async t => {
  const f = await fixture(t)

  await f.api('POST', '/api/trash/v_unknown/restore', {}, 404)
  await f.api('DELETE', '/api/trash/v_unknown', undefined, 404)

  const rejected = await f.server.request('POST', '/api/trash/v_unknown/restore',
    { body: {}, headers: { 'x-remote': '1' } })
  assert.equal(rejected.status, 404, 'restore checks the record before anything else')
})

test('trash records survive a server restart', async t => {
  const f = await fixture(t)
  await f.api('POST', '/api/videos/batch-delete', { videoIds: [f.id] })
  await f.restart()
  const trash = await f.api('GET', '/api/trash')
  assert.equal(trash.items.length, 1)
  assert.equal(trash.items[0].videoId, f.id)
  assert.equal(trash.items[0].path, f.videoPath)
})
