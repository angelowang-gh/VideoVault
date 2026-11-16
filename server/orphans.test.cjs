'use strict'

// Regression tests for the orphaned-data report: entries whose video file no
// longer exists (metadata, tags, watch progress, cached images) must be
// listed and cleanable, while live videos and recycle-bin records are never
// touched.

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
const compiledServer = require('./server-bundle.cjs')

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
  const remotes = new Map()
  let requestNumber = 0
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
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { body, headers, remoteAddress } = {}) {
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

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-orphans-'))
  const behavior = {}
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const videoPath = path.join(dirA, 'keepme.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(2048, 7))
  const id = generateVideoId(videoPath)
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: dirA } })
  assert.equal(scan.status, 200, scan.text)
  const warm = await server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)
  // Give the live video some metadata the cleanup must preserve.
  const state = server.state.getState()
  state.videoMeta[id] = { rating: 2, country: 'Japan', scene: '', person: '', duration: 30 }
  server.state.setState(state)
  const dataDir = path.join(root, 'data')
  return { root, id, videoPath, dirA, dataDir, server }
}

// Plants leftover data for a video id that exists nowhere on disk.
function plantOrphan(f, id) {
  const state = f.server.state.getState()
  state.videoMeta[id] = { rating: 3, country: 'Japan', scene: '', person: '', duration: 60 }
  state.videoTags[id] = []
  state.watchState[id] = { position: 10, duration: 60, watched: false, lastPlayedAt: 1 }
  f.server.state.setState(state)
  const dataDir = f.dataDir
  for (const dir of ['thumbnails', 'remuxed', path.join('shots', id)]) {
    fs.mkdirSync(path.join(dataDir, dir), { recursive: true })
  }
  fs.writeFileSync(path.join(dataDir, 'thumbnails', `${id}.jpg`), 'thumb')
  fs.writeFileSync(path.join(dataDir, 'thumbnails', `${id}.cover.jpg`), 'cover')
  fs.writeFileSync(path.join(dataDir, 'shots', id, '1.jpg'), 'shot')
  fs.writeFileSync(path.join(dataDir, 'remuxed', `${id}.mp4`), 'remux')
}

test('the report lists metadata and caches whose video is gone', async t => {
  const f = await fixture(t)
  const orphanId = 'v_orphan1'
  plantOrphan(f, orphanId)

  const response = await f.server.request('GET', '/api/library/orphans')
  assert.equal(response.status, 200, response.text)
  const entry = response.body.data.entries.find(e => e.id === orphanId)
  assert.ok(entry, 'the orphan must be reported')
  assert.deepEqual(entry.kinds, ['cover', 'meta', 'remux', 'shots', 'tags', 'thumbnail', 'watch'])
  assert.ok(!response.body.data.entries.some(e => e.id === f.id), 'live videos are never orphans')
})

test('cleanup removes the orphan records and caches, skipping live videos', async t => {
  const f = await fixture(t)
  const orphanId = 'v_orphan1'
  plantOrphan(f, orphanId)

  // The write is irreversible and scrubs the backups, so it needs the token
  // the preview issued for exactly this impact.
  const bare = await f.server.request('POST', '/api/library/orphans/cleanup', {
    body: { ids: [orphanId, f.id] },
  })
  assert.equal(bare.status, 409, bare.text)

  const preview = await f.server.request('POST', '/api/library/orphans/cleanup/preview', {
    body: { ids: [orphanId, f.id] },
  })
  assert.equal(preview.status, 200, preview.text)
  assert.equal(preview.body.data.targets, 1, 'only the missing file is a target')
  assert.equal(preview.body.data.live, 1, 'the live id is excluded from the impact')

  const response = await f.server.request('POST', '/api/library/orphans/cleanup', {
    body: { ids: [orphanId, f.id], previewToken: preview.body.data.previewToken },
  })
  assert.equal(response.status, 200, response.text)
  assert.equal(response.body.data.cleaned, 1, 'the live video must be skipped')

  const state = f.server.state.getState()
  assert.equal(state.videoMeta[orphanId], undefined, 'the orphan metadata is gone')
  assert.equal(state.watchState[orphanId], undefined)
  assert.equal(state.videoMeta[f.id].rating, 2, 'the live video metadata stays')
  assert.equal(fs.existsSync(path.join(f.dataDir, 'thumbnails', `${orphanId}.jpg`)), false)
  assert.equal(fs.existsSync(path.join(f.dataDir, 'shots', orphanId)), false)
  assert.equal(fs.existsSync(path.join(f.dataDir, 'remuxed', `${orphanId}.mp4`)), false)

  const after = await f.server.request('GET', '/api/library/orphans')
  assert.equal(after.body.data.entries.some(e => e.id === orphanId), false, 'the cleaned orphan is no longer reported')
})

test('cleanup refuses remote clients and invalid payloads', async t => {
  const f = await fixture(t)
  // A cross-origin forgery from a LAN client carries a mismatching Origin.
  const remote = await f.server.request('POST', '/api/library/orphans/cleanup',
    { body: { ids: ['v_orphan1'] }, remoteAddress: '192.0.2.15', headers: { Origin: 'http://evil.example' } })
  assert.equal(remote.status, 403)

  for (const body of [{}, { ids: [] }, { ids: ['not-an-id'] }]) {
    const response = await f.server.request('POST', '/api/library/orphans/cleanup', { body })
    assert.equal(response.status, 400, JSON.stringify(body))
  }
})

test('the report flags offline folders and cleanup is refused', async t => {
  const f = await fixture(t)
  const orphanId = 'v_orphan1'
  plantOrphan(f, orphanId)

  // The drive holding the library goes offline.
  fs.rmSync(f.dirA, { recursive: true, force: true })

  const report = await f.server.request('GET', '/api/library/orphans')
  assert.equal(report.status, 200, report.text)
  assert.equal(report.body.data.scanHealth.complete, false, 'the scan must be flagged incomplete')
  assert.equal(report.body.data.scanHealth.paths[0].status, 'offline')

  const health = await f.server.request('GET', '/api/library/scan-health')
  assert.equal(health.status, 200, health.text)
  assert.equal(health.body.data.complete, false)

  // Everything under the offline folder poses as orphaned; a cleanup run in
  // this state would erase real organization data and scrub the backups.
  const cleanup = await f.server.request('POST', '/api/library/orphans/cleanup', { body: { ids: [orphanId] } })
  assert.equal(cleanup.status, 409, cleanup.text)
  const state = f.server.state.getState()
  assert.equal(state.videoMeta[orphanId].rating, 3, 'the orphan metadata is untouched')
  assert.equal(state.watchState[`default:${orphanId}`].position, 10, 'the orphan watch state is untouched')
})

test('an offline folder keeps its snapshot entries and migrations are skipped', async t => {
  const f = await fixture(t)
  fs.rmSync(f.dirA, { recursive: true, force: true })

  const catalog = await f.server.request('GET', '/api/videos')
  assert.equal(catalog.status, 200, catalog.text)
  assert.deepEqual(catalog.body.data.migrations, [], 'an incomplete scan never migrates')

  const snapshot = f.server.state.getSnapshot()
  assert.ok(snapshot[f.id], 'the offline video must stay in the snapshot')
  assert.equal(snapshot[f.id].path, f.videoPath)
})
