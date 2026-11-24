'use strict'

// The trigram FTS index is now maintained incrementally: a metadata edit
// rewrites exactly one document, and whole-library reconciliation is sliced
// across event-loop ticks instead of running as one synchronous block. These
// tests pin both properties and benchmark the pass at tens of thousands of
// rows, where a full-index stall used to be felt as a frozen library.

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const now = () => Number(process.hrtime.bigint() / 1000000n)

function makeFakeSpawn() {
  return () => {
    const child = new (projectRequire('events').EventEmitter)()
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
  const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'child_process' || id === 'node:child_process') {
        return { ...projectRequire('child_process'), spawn: makeFakeSpawn() }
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
        server.close(error => (error ? reject(error) : resolve()))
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

async function makeRoot(t, label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `videovault-${label}-`))
  const server = await startServer(root)
  t.after(async () => {
    try { await server.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  return { root, server }
}

function api(server) {
  return async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(8)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function ftsCount(state) {
  return state.select('SELECT COUNT(*) AS n FROM search_fts')[0].n
}

test('a metadata edit rewrites one document, not the whole index', async t => {
  const { root, server } = await makeRoot(t, 'fts-incremental')
  const call = api(server)
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  for (const name of ['alpha.mp4', 'beta.mp4', 'gamma.mp4']) {
    fs.writeFileSync(path.join(library, name), Buffer.alloc(1024, 1))
  }
  await call('POST', '/api/scan-paths', { path: library })
  const page = await call('GET', '/api/videos?limit=50')
  const idFor = name => {
    const found = page.videos.find(video => video.name === name)
    assert.ok(found, `${name} must be scanned`)
    return found.id
  }
  const alpha = idFor('alpha.mp4')

  // Creating a tag goes through persistTags(), which queues the background
  // reconciliation — the same trigger a scan or a restore uses.
  await call('POST', '/api/tags', { name: 'Probe', color: 'blue' })
  await waitFor(() => ftsCount(server.state) === 3, 20000, 'the initial index build')

  const rowidsBefore = new Map(
    server.state.select('SELECT rowid, video_id FROM search_fts').map(row => [row.video_id, row.rowid]),
  )
  assert.equal(rowidsBefore.size, 3)

  await call('PUT', `/api/videos/${alpha}/meta`, { title: 'Neon Rain' })

  const rowidsAfter = new Map(
    server.state.select('SELECT rowid, video_id FROM search_fts').map(row => [row.video_id, row.rowid]),
  )
  assert.equal(rowidsAfter.size, 3, 'an edit must not add or drop documents')
  assert.notEqual(rowidsAfter.get(alpha), rowidsBefore.get(alpha), 'the edited document is rewritten')
  for (const [videoId, rowid] of rowidsBefore) {
    if (videoId === alpha) continue
    assert.equal(rowidsAfter.get(videoId), rowid, 'untouched documents keep their row (no whole-index rewrite)')
  }

  const hits = server.state.select('SELECT video_id FROM search_fts WHERE search_fts MATCH ?', '"neon"')
  assert.deepEqual(hits.map(hit => hit.video_id), [alpha])
  const searched = await call('GET', '/api/videos?searchQuery=neon')
  assert.deepEqual(searched.videos.map(video => video.name), ['alpha.mp4'])
})

test('a video that leaves the library table leaves the index', async t => {
  const { root, server } = await makeRoot(t, 'fts-delete')
  const call = api(server)
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  for (const name of ['alpha.mp4', 'beta.mp4', 'gamma.mp4']) {
    fs.writeFileSync(path.join(library, name), Buffer.alloc(1024, 1))
  }
  await call('POST', '/api/scan-paths', { path: library })
  const page = await call('GET', '/api/videos?limit=50')
  const alpha = page.videos.find(video => video.name === 'alpha.mp4').id
  await call('POST', '/api/tags', { name: 'Probe', color: 'blue' })
  await waitFor(() => ftsCount(server.state) === 3, 20000, 'the initial index build')

  // The scan-reconciliation path removes the row from the videos table; the
  // index pass must notice the disappeared id and delete its document instead
  // of keeping a ghost result.
  server.state.exec('DELETE FROM videos WHERE video_id = ?', alpha)
  await call('POST', '/api/tags', { name: 'Probe2', color: 'green' })
  await waitFor(() => ftsCount(server.state) === 2, 20000, 'the deleted document to leave the index')

  const rows = server.state.select('SELECT video_id FROM search_fts')
  assert.ok(!rows.some(row => row.video_id === alpha), 'the removed id must not stay searchable')
})

test('indexing twenty thousand videos stays off the request path', { timeout: 180000 }, async t => {
  const { server } = await makeRoot(t, 'fts-bench')
  const state = server.state
  const TOTAL = 20000
  state.exec(
    'INSERT INTO videos (scan_path, video_id, name, path, size, last_modified, extension) '
    + 'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?) '
    + "SELECT '/library', 'v_' || n, 'movie-' || n || '.mp4', '/library/movie-' || n || '.mp4', 1024, n * 1000, 'mp4' FROM seq",
    TOTAL,
  )
  // Tag every tenth video and seed one distinctive title: the bodies then look
  // like a real library rather than thirty thousand identical names.
  state.exec(
    'INSERT INTO video_meta (video_id, meta) '
    + 'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?) '
    + 'SELECT \'v_\' || n, \'{"rating":0,"title":"Movie \' || n || \'"}\' FROM seq WHERE n % 10 = 0',
    TOTAL,
  )
  state.exec('UPDATE video_meta SET meta = ? WHERE video_id = ?', '{"rating":0,"title":"Needle Unique"}', 'v_500')
  // Pick up the seeded metadata in the in-memory state the index reads.
  state.reload()

  // A tag write queues the background pass, exactly like a scan completion.
  const call = api(server)
  const triggerMs = now()
  await call('POST', '/api/tags', { name: 'Probe', color: 'blue' })
  const triggerElapsed = now() - triggerMs
  assert.ok(triggerElapsed < 2000, `the write must not wait for the rebuild (took ${triggerElapsed}ms)`)

  // Prove the pass is sliced: a search must answer while the index is still
  // being built, and it must answer quickly.
  let sawPartial = false
  let slowestRequest = 0
  const deadline = Date.now() + 120000
  while (ftsCount(state) < TOTAL) {
    assert.ok(Date.now() < deadline, 'the background build must finish')
    if (!sawPartial && ftsCount(state) > 0) {
      sawPartial = true
      const start = now()
      await call('GET', '/api/videos?searchQuery=movie')
      slowestRequest = Math.max(slowestRequest, now() - start)
    }
    await sleep(50)
  }
  assert.ok(sawPartial, 'the build must be observable mid-pass (not one blocking block)')
  assert.ok(slowestRequest < 2000, `a search during the rebuild must stay responsive (took ${slowestRequest}ms)`)

  // The rebuilt bodies are correct.
  const hits = state.select('SELECT video_id FROM search_fts WHERE search_fts MATCH ?', '"unique"')
  assert.deepEqual(hits.map(hit => hit.video_id), ['v_500'])

  // Query latency at this size: the trigram index must answer in milliseconds,
  // not in a per-row scan.
  const samples = []
  for (let i = 0; i < 30; i++) {
    const start = now()
    state.select('SELECT video_id FROM search_fts WHERE search_fts MATCH ?', '"movie-19999"')
    samples.push(now() - start)
  }
  const average = samples.reduce((sum, value) => sum + value, 0) / samples.length
  assert.ok(average < 100, `trigram lookups at 20k rows must stay cheap (avg ${average.toFixed(1)}ms)`)
  assert.ok(Math.max(...samples) < 500, `no single lookup may spike (max ${Math.max(...samples)}ms)`)
})
