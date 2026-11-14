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
    request(method, route, body, extraHeaders) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = http.request({
          hostname: '127.0.0.1', port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }),
            ...extraHeaders,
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-play-events-'))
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
    events() {
      return server.state.select(
        'SELECT video_id, started_at, last_active_at, last_position, seconds_watched FROM play_events ORDER BY started_at, id')
    },
    async restart() {
      await server.stop()
      server = await startServer(root)
      f.server = server
    },
  }
  await api('POST', '/api/scan-paths', { path: library })
  return f
}

test('progress reports build one session; seeks and rewinds never credit watch time', async t => {
  const f = await fixture(t)

  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 10, duration: 600 })
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 25, duration: 600 })
  let events = f.events()
  assert.equal(events.length, 1, 'reports inside the session gap extend the same row')
  assert.equal(events[0].seconds_watched, 15, '5s-report deltas accumulate')
  assert.equal(events[0].last_position, 25)

  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 200, duration: 600 })
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 190, duration: 600 })
  events = f.events()
  assert.equal(events.length, 1, 'a seek stays inside the same session')
  assert.equal(events[0].seconds_watched, 15, 'forward jumps and rewinds credit nothing')

  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 205, duration: 600 })
  assert.equal(f.events()[0].seconds_watched, 30, 'normal playback after a seek resumes crediting')
})

test('a stale session opens a new event, and watch-stats aggregates the log', async t => {
  const f = await fixture(t)
  // Plant a session whose last report predates the session gap.
  const stale = Date.now() - 11 * 60 * 1000
  f.server.state.exec(
    'INSERT INTO play_events (video_id, started_at, last_active_at, last_position, seconds_watched) VALUES (?, ?, ?, ?, ?)',
    f.id, stale, stale, 50, 40)

  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 60, duration: 600 })
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 75, duration: 600 })
  const events = f.events()
  assert.equal(events.length, 2, 'the silence started a fresh session row')
  assert.equal(events[1].seconds_watched, 15)

  const stats = await f.api('GET', '/api/watch-stats?days=7')
  assert.equal(stats.daily.length, 7)
  assert.equal(stats.totals.all, 55, 'all-time total covers every session')
  assert.equal(stats.totals.plays, 2)
  assert.equal(stats.top.length, 1)
  assert.deepEqual(
    { videoId: stats.top[0].videoId, seconds: stats.top[0].seconds, plays: stats.top[0].plays },
    { videoId: f.id, seconds: 55, plays: 2 },
  )
  assert.ok(stats.daily[stats.daily.length - 1].seconds >= 15, 'today contributes to the daily curve')

  // The log is a real table: it must survive a restart.
  await f.restart()
  assert.equal(f.events().length, 2)
  const after = await f.api('GET', '/api/watch-stats?days=30')
  assert.equal(after.totals.all, 55)
})

test('unwatching one video and clearing history remove the session log too', async t => {
  const f = await fixture(t)
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 100, duration: 600 })
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 120, duration: 600 })
  assert.equal(f.events().length, 1)

  await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: false })
  assert.deepEqual(f.events(), [], 'removing the history record removes its statistics')

  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 30, duration: 600 })
  await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: true })
  assert.equal(f.events().length, 1)
  const cleared = await f.api('POST', '/api/watch-state/clear', {})
  assert.equal(cleared.cleared, 1)
  assert.deepEqual(f.events(), [], 'clearing history wipes play_events in the same stroke')
})

test('clearing history or statistics is host-only, not a same-origin write', async t => {
  const f = await fixture(t)
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 100, duration: 600 })
  assert.equal(f.events().length, 1)
  for (const route of ['/api/watch-state/clear', '/api/watch-events/clear']) {
    const response = await f.server.request('POST', route, {}, { Origin: 'https://attacker.example' })
    assert.equal(response.status, 403, route)
    assert.match(response.body.error, /only available to local clients/)
  }
  assert.equal(f.events().length, 1, 'a refused clear keeps every session')
})

test('log-only clear resets statistics but keeps progress and watched flags', async t => {
  const f = await fixture(t)
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 100, duration: 600 })
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: 120, duration: 600 })
  const before = await f.api('GET', '/api/watch-stats?days=7')
  assert.equal(before.totals.plays, 1)

  const cleared = await f.api('POST', '/api/watch-events/clear', {})
  assert.equal(cleared.cleared, 1)
  assert.deepEqual(f.events(), [], 'the session log is empty')

  const videos = (await f.api('GET', '/api/videos')).videos
  assert.equal(videos[0].watch.position, 120, 'resume position survives a stats-only clear')
  const after = await f.api('GET', '/api/watch-stats?days=7')
  assert.equal(after.totals.plays, 0)
  assert.equal(after.totals.all, 0)
})

test('rejected progress requests never create session rows', async t => {
  const f = await fixture(t)
  await f.api('PUT', `/api/videos/${f.id}/progress`, { position: -1, duration: 600 }, 400)
  await f.api('PUT', `/api/videos/${f.id}/progress`, { duration: 600 }, 400)
  await f.api('PUT', '/api/videos/not-an-id/progress', { position: 10, duration: 600 }, 400)
  assert.deepEqual(f.events(), [])
})
