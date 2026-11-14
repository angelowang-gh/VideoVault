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

// Mirrors the server's generateVideoId: the fixture must derive real ids from real paths.
function generateVideoId(filePath) {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

async function startServer(tempRoot) {
  let capturedApp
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
  const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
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
  const server = http.createServer(capturedApp)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    writes,
    state: module.exports.__test,
    resetIO() { writes.length = 0 },
    async stop() {
      if (typeof closeDatabase === "function") closeDatabase()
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
            try {
              resolve({
                status: res.statusCode,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.setTimeout(5000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-watch-state-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videoPath = path.join(library, 'clip.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(1024, 1))
  const id = generateVideoId(videoPath)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  server = await startServer(root)
  const f = {
    root, id, api, videoPath, library, server,
    dataFile: path.join(root, 'data', 'app-data.json'),
    async restart() {
      await server.stop()
      server = await startServer(root)
      f.server = server
    },
  }
  await api('POST', '/api/scan-paths', { path: library })
  return f
}

function assertWatchShape(watch, { position, duration, watched }) {
  assert.equal(typeof watch.lastPlayedAt, 'number')
  assert.ok(watch.lastPlayedAt > 0)
  assert.deepEqual(
    { position: watch.position, duration: watch.duration, watched: watch.watched },
    { position, duration, watched },
  )
}

test('progress is persisted, returned by the video list, and survives a restart', async t => {
  const f = await fixture(t)
  f.server.resetIO()

  const watch = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 120, duration: 600 })
  assertWatchShape(watch, { position: 120, duration: 600, watched: false })

  const listed = await f.api('GET', '/api/videos')
  assertWatchShape(listed.videos.find(v => v.id === f.id).watch, { position: 120, duration: 600, watched: false })

  await f.restart()
  const relisted = await f.api('GET', '/api/videos')
  assertWatchShape(relisted.videos.find(v => v.id === f.id).watch, { position: 120, duration: 600, watched: false })
})

test('reaching about 95 percent marks the video watched, and the flag sticks while rewatching', async t => {
  const f = await fixture(t)
  const finished = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 596, duration: 600 })
  assert.equal(finished.watched, true, '5 seconds before the end counts as finished')
  const ninetyFive = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 571, duration: 600 })
  assert.equal(ninetyFive.watched, true, '95 percent counts as finished')

  const mid = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 100, duration: 600 })
  assert.equal(mid.watched, true, 'an auto-confirmed watch must not be revoked by replaying earlier parts')
})

test('manual watched toggle overrides progress, and unwatching clears the record', async t => {
  const f = await fixture(t)
  const marked = await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: true })
  assertWatchShape(marked, { position: 0, duration: 0, watched: true })

  const progress = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 60, duration: 600 })
  assert.equal(progress.watched, true, 'manual watched stays confirmed')

  const cleared = await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: false })
  assert.equal(cleared, null, 'unwatching removes the watch record')
  const listed = await f.api('GET', '/api/videos')
  assert.deepEqual(listed.videos.find(v => v.id === f.id).watch, null)
})

test('progress follows server arrival order, never the client clock', async t => {
  const f = await fixture(t)
  // A device with a slow clock (an unsynchronised TV box) sends playedAt far in
  // the past; it must still own the progress instead of being rejected forever.
  const slow = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 30, duration: 600, playedAt: 1 })
  assertWatchShape(slow, { position: 30, duration: 600, watched: false })

  const fast = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 300, duration: 600, playedAt: Date.now() + 86400000 })
  assertWatchShape(fast, { position: 300, duration: 600, watched: false })

  // A late report is simply the latest arrival on this server; comparing it
  // against the stored wall clock would have discarded it.
  const late = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 310, duration: 600, playedAt: 1 })
  assertWatchShape(late, { position: 310, duration: 600, watched: false })
})

test('a late report from the same playback session cannot move progress backwards', async t => {
  const f = await fixture(t)
  const start = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 30, duration: 600, session: 'device-a', seq: 7 })
  assertWatchShape(start, { position: 30, duration: 600, watched: false })

  const newer = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 80, duration: 600, session: 'device-a', seq: 9 })
  assertWatchShape(newer, { position: 80, duration: 600, watched: false })

  // The 30% report was stuck in a tunnel and arrives after the 80% one: its
  // seq is older, so it is dropped and the authoritative state is echoed back.
  const stale = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 30, duration: 600, session: 'device-a', seq: 8 })
  assertWatchShape(stale, { position: 80, duration: 600, watched: false })

  const listed = await f.api('GET', '/api/videos')
  assert.equal(listed.videos.find(v => v.id === f.id).watch.position, 80, 'the stale report was not persisted')

  // A different session is another device: arrival order still decides.
  const other = await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 85, duration: 600, session: 'device-b', seq: 1 })
  assertWatchShape(other, { position: 85, duration: 600, watched: false })
})

test('clearing the watch history wipes every record in exactly one save', async t => {
  const f = await fixture(t)
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 100, duration: 600 })
  await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: true })
  f.server.resetIO()

  const result = await f.api('POST', '/api/watch-state/clear', {})
  assert.equal(result.cleared, 1, 'both writes targeted the same video, so one record is counted')

  const listed = await f.api('GET', '/api/videos')
  assert.deepEqual(listed.videos.find(v => v.id === f.id).watch, null)

  // Clearing an already-empty history reports zero.
  const second = await f.api('POST', '/api/watch-state/clear', {})
  assert.equal(second.cleared, 0)
})

test('progress requests are validated and rejected bodies never save', async t => {
  const f = await fixture(t)
  // One accepted request seeds watch state so a state comparison is possible.
  await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: true })
  const before = f.server.state.getState()

  const invalidProgressBodies = [
    { position: -1, duration: 600 },
    { position: '120', duration: 600 },
    { duration: 600 },
    { position: 120, duration: 0 },
    { position: 120, duration: -5 },
    { position: 120, session: 42 },
    { position: 120, seq: -1 },
    { position: 120, seq: 1.5 },
  ]
  for (const body of invalidProgressBodies) {
    await f.api('PUT', `/api/videos/${f.id}/progress`, body, 400)
  }
  await f.api('PUT', '/api/videos/not-an-id/progress', { position: 120, duration: 600 }, 400)
  await f.api('PUT', `/api/videos/${f.id}/watched`, {}, 400)
  await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: 'yes' }, 400)
  assert.deepEqual(f.server.writes, [], 'rejected requests must not write any JSON-era files')
  assert.deepEqual(f.server.state.getState(), before, 'rejected requests must not change stored data')
})

test('cold startup creates only the database until something is written', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-watch-cold-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const server = await startServer(root)
  try {
    assert.deepEqual(fs.readdirSync(root), ['data'], 'module load must not touch anything outside data/')
    // The data dir holds the database plus the thumbnail/face/shot cache
    // directories; no legacy JSON files may appear.
    assert.deepEqual(
      fs.readdirSync(path.join(root, 'data')).filter(name =>
        !name.startsWith('videovault.db') && !['thumbnails', 'faces', 'shots'].includes(name)),
      [], 'module load must not write legacy JSON files')
    const response = await server.request('GET', '/api/videos')
    assert.equal(response.status, 200)
  } finally {
    await server.stop()
  }
})
