'use strict'

// Tests for the background metadata backfill: coverage counters on the
// videos response, the drain that fills duration/resolution/codec through a
// real ffmpeg probe, decode-failure retirement for unreadable sources, and
// the pause switch that persists across restarts.

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('../test-process.cjs')
const { promisify } = require('node:util')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '../..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const ffmpegPath = projectRequire('ffmpeg-static')
const sourcePath = path.join(__dirname, '..', 'index.ts')
const compiledServer = require('../server-bundle.cjs')
const execFile = promisify(childProcess.execFile)

async function startServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess( {
    cwd: { value: () => tempRoot },
    env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0', VIDEOVAULT_SCENE_UPGRADE: '0' } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => (id === 'express' ? wrappedExpress : projectRequire(id)),
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname: path.dirname(sourcePath),
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    console: { ...console, error: () => {} },
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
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
    state: module.exports.__test,
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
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
            ...(extraHeaders ?? {}),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const bytes = Buffer.concat(chunks)
            try {
              resolve({
                status: res.statusCode,
                body: res.headers['content-type']?.includes('application/json')
                  ? JSON.parse(bytes.toString('utf8')) : bytes.toString('utf8'),
              })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.setTimeout(30000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-meta-backfill-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  // One genuine short video (real dimensions/duration/codec for the probe to
  // read) and one impostor: unreadable bytes in a video extension, which the
  // decode-failure cache must retire instead of re-probing forever.
  const realPath = path.join(library, 'real.mp4')
  await execFile(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1',
    '-an', '-c:v', 'mpeg4', '-q:v', '5', realPath,
  ], { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 })
  const garbagePath = path.join(library, 'garbage.mp4')
  fs.writeFileSync(garbagePath, 'definitely not a video file')
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { path: library })
  assert.equal(scan.status, 200, scan.text)
  const listing = (await server.request('GET', '/api/videos')).body.data
  const real = listing.videos.find(v => v.name === 'real.mp4')
  const garbage = listing.videos.find(v => v.name === 'garbage.mp4')
  assert.ok(real && garbage, 'obtain ids through the real scanner')
  const f = {
    root, server, library, real, garbage,
    async restart() {
      await server.stop()
      server = await startServer(root)
      f.server = server
    },
  }
  return f
}

test('coverage counters start at zero and the drain fills them via a real probe', async t => {
  const f = await fixture(t)

  let listing = (await f.server.request('GET', '/api/videos')).body.data
  assert.equal(listing.counts.total, 2)
  assert.deepEqual(listing.counts.probed, { duration: 0, resolution: 0, codec: 0 },
    'before the drain no probe facts exist')

  let status = (await f.server.request('GET', '/api/library/meta-backfill')).body.data
  assert.equal(status.pending, 2)
  assert.equal(status.paused, false)

  await f.server.state.metaBackfillTest.drainOnce()

  status = (await f.server.request('GET', '/api/library/meta-backfill')).body.data
  assert.equal(status.pending, 0, 'the readable video was probed, the unreadable one retired')
  assert.equal(status.undecodable, 1)
  assert.ok(status.processed >= 2)

  // The probe facts landed in the persisted meta and the aggregates now
  // describe the whole readable library.
  listing = (await f.server.request('GET', '/api/videos')).body.data
  const realMeta = listing.videos.find(v => v.id === f.real.id).meta
  assert.equal(realMeta.codec, 'mpeg4')
  assert.equal(realMeta.width, 320)
  assert.equal(realMeta.height, 180)
  assert.equal(realMeta.resolution, 'other', '320x180 classifies below 480p')
  assert.ok(realMeta.duration > 0)
  assert.deepEqual(listing.counts.probed, { duration: 1, resolution: 1, codec: 1 })
  assert.equal(listing.counts.unknownDuration, 1, 'only the unreadable file stays unknown')

  // The unreadable source carries the transient CORRUPT stamp at response time.
  const garbageMeta = listing.videos.find(v => v.id === f.garbage.id).meta
  assert.equal(garbageMeta.undecodable, true)

  // A second drain is a no-op: the queue is empty and the failure cache holds.
  await f.server.state.metaBackfillTest.drainOnce()
  status = (await f.server.request('GET', '/api/library/meta-backfill')).body.data
  assert.equal(status.pending, 0)
  assert.equal(status.undecodable, 1)
})

test('the pause switch persists, validates and gates the drain', async t => {
  const f = await fixture(t)

  const bad = await f.server.request('POST', '/api/library/meta-backfill/pause', { paused: 'yes' })
  assert.equal(bad.status, 400)
  // A foreign Origin makes the control route refuse even a loopback client.
  const remote = await f.server.request('POST', '/api/library/meta-backfill/pause', { paused: true }, { Origin: 'http://192.168.1.50:8080' })
  assert.equal(remote.status, 403)

  const paused = (await f.server.request('POST', '/api/library/meta-backfill/pause', { paused: true })).body.data
  assert.equal(paused.paused, true)

  await f.restart()
  const after = (await f.server.request('GET', '/api/library/meta-backfill')).body.data
  assert.equal(after.paused, true, 'the paused setting survives the restart')

  const resumed = (await f.server.request('POST', '/api/library/meta-backfill/pause', { paused: false })).body.data
  assert.equal(resumed.paused, false)
})
