'use strict'

// Regression test for the live-transcode PLAN stage: when planning dies of
// something other than a shutdown cancel (probe crash, spawn refusal), the
// job must settle like any other failure — wiped directory, error surfaced on
// the manifest answer, failure cooldown armed. The old catch only handled the
// cancellation sentinel and merely logged everything else, leaving a phantom
// "running" entry: the manifest wait loop then burned its whole 30s window on
// every play until the cache directory was cleaned by hand.
//
// The spawn refusal IS the plan failure here — no ffmpeg runs in this file.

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
// The spawn message doubles as the expected plan-error text on the wire.
const SPAWN_REFUSAL = 'no ffmpeg in the plan-failure test'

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
      if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
      if (id === 'child_process' || id === 'node:child_process') {
        return {
          ...projectRequire('child_process'),
          spawn: () => { throw new Error(SPAWN_REFUSAL) },
        }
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
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  const closeDatabase = typeof module.exports.__closeDatabase === 'function'
    ? module.exports.__closeDatabase
    : null
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    async stop() {
      if (typeof module.exports.__test.mediaWaitIdle === 'function') {
        await module.exports.__test.mediaWaitIdle()
      }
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
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed = null
            try { parsed = JSON.parse(text) } catch { /* non-JSON answers resolve as null */ }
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

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hls-plan-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  fs.writeFileSync(path.join(library, 'clip.mp4'), Buffer.alloc(2048, 3))
  server = await startServer(root)
  return { root, library, server }
}

test('a plan-stage failure settles the job: fast 503, cooldown, error on hls-status', async t => {
  const f = await fixture(t)
  const scan = await f.server.request('POST', '/api/scan-paths', { path: f.library })
  assert.equal(scan.status, 200, scan.text)
  const catalog = await f.server.request('GET', '/api/videos?limit=10')
  assert.equal(catalog.status, 200, catalog.text)
  const videoId = catalog.body.data.videos[0].id
  assert.ok(videoId, 'the fixture clip must be scanned')

  const manifest = `/video-stream/${videoId}/hls/master.m3u8`
  const started = Date.now()
  const first = await f.server.request('GET', manifest)
  const elapsed = Date.now() - started

  assert.equal(first.status, 503, `unexpected manifest answer: ${first.text}`)
  assert.match(first.body.error, new RegExp(SPAWN_REFUSAL),
    'the plan error itself must reach the player, not a generic timeout note')
  assert.ok(elapsed < 10000, `a settled plan must answer fast (took ${elapsed}ms; the phantom-job bug burned the whole 30s window)`)

  // The settle arms the failure cooldown (a genuine failure, not an
  // abandonment): an immediate re-request is refused without re-planning.
  const second = await f.server.request('GET', manifest)
  assert.equal(second.status, 503)
  assert.match(second.body.error, /failed recently/, 'the refusal must explain the cooldown')

  const status = await f.server.request('GET', `/api/videos/${videoId}/hls-status`)
  assert.equal(status.status, 200)
  assert.ok(status.body.data.error, 'hls-status must carry the failure reason for the player panel')
})
