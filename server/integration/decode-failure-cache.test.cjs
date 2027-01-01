'use strict'

// Regression tests for the decode-failure cache and the HLS failure cooldown:
// a source ffmpeg cannot read used to respawn its whole thumbnail/shot capture
// pass on every card mount or hover (and a failed live transcode on every
// fallback-panel click or hls.js retry), which could pin the ffmpeg pool
// indefinitely. One failed attempt must be remembered: repeats answer from the
// cache without spawning, until manual regeneration or the cooldown expires.

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('../test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '../..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const ffmpegPath = projectRequire('ffmpeg-static')
const { spawnSync } = projectRequire('child_process')
const sourcePath = path.join(__dirname, '..', 'index.ts')
const compiledServer = require('../server-bundle.cjs')
// The background scene upgrader would race the spawn-count assertions.
process.env.VIDEOVAULT_SCENE_UPGRADE = '0'

async function startServer(tempRoot, { ffmpegStatic } = {}) {
  let capturedApp
  const spawnCalls = []
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const trackedChildProcess = {
    ...childProcess,
    spawn(command, args, options) {
      assert.equal(command, ffmpegStatic ?? ffmpegPath, 'only the resolved ffmpeg may be spawned')
      spawnCalls.push([...args])
      return childProcess.spawn(command, args, { ...options, timeout: 30000 })
    },
  }
  const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'ffmpeg-static' && ffmpegStatic) return ffmpegStatic
      if (id === 'child_process' || id === 'node:child_process') return trackedChildProcess
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname: path.dirname(sourcePath),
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
    spawnCalls,
    state: module.exports.__test,
    async stop() {
      // Drain every in-flight ffmpeg job (transcodes, shots, thumbnails,
      // probes) so a late verdict never lands on the closing database.
      if (typeof module.exports.__test.mediaWaitIdle === 'function') {
        await module.exports.__test.mediaWaitIdle()
      } else if (typeof module.exports.__test.hlsStopAll === 'function') {
        module.exports.__test.hlsStopAll()
        await module.exports.__test.hlsWaitIdle()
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
            try { parsed = JSON.parse(text) } catch { /* not JSON */ }
            resolve({ status: res.statusCode, headers: res.headers, text, body: parsed })
          })
        })
        req.on('error', reject)
        req.setTimeout(120000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t, { ffmpegStatic } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-decode-cache-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)

  const healthy = path.join(library, 'healthy.mp4')
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=3',
    '-an', '-c:v', 'mpeg4', '-q:v', '5', healthy,
  ], { timeout: 30000 })
  assert.equal(result.status, 0, `ffmpeg fixture failed: ${result.stderr}`)

  // Garbage payloads with video extensions: ffmpeg can neither demux nor
  // decode them, exactly like the corrupt sources that triggered the storm.
  const brokenA = path.join(library, 'broken-a.avi')
  const brokenB = path.join(library, 'broken-b.avi')
  for (const file of [brokenA, brokenB]) fs.writeFileSync(file, Buffer.alloc(65536, 7))

  server = await startServer(root, { ffmpegStatic })
  const scan = await server.request('POST', '/api/scan-paths', { path: library })
  assert.equal(scan.status, 200, scan.text)
  const catalog = await server.request('GET', '/api/videos')
  assert.equal(catalog.status, 200, catalog.text)
  const videos = catalog.body.data.videos
  const idFor = file => {
    const found = videos.find(item => item.path === file)
    assert.ok(found, `${file} must be scanned`)
    return found.id
  }
  const spawnsFor = file => server.spawnCalls.filter(args => args.includes(file)).length
  return {
    server, spawnsFor,
    state: server.state,
    healthy: { path: healthy, id: idFor(healthy) },
    brokenA: { path: brokenA, id: idFor(brokenA) },
    brokenB: { path: brokenB, id: idFor(brokenB) },
  }
}

// ensure answers 202 before its pass runs; the read route keeps saying 202
// until the job is over and then answers `status` — 200 for a set that
// landed, 404 for a source that produced nothing.
async function settleShots(f, video, status) {
  const route = `/api/videos/${video.id}/shots`
  const deadline = Date.now() + 120000
  for (;;) {
    const response = await f.server.request('GET', route)
    if (response.status !== 202) {
      assert.equal(response.status, status, `GET ${route}: ${response.text}`)
      return response
    }
    assert.ok(Date.now() < deadline, 'the screenshot pass did not settle')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

test('a failed shots pass is remembered — repeats and thumbnails spawn nothing new', async t => {
  const f = await fixture(t)
  const first = await f.server.request('POST', `/api/videos/${f.brokenA.id}/shots/ensure`)
  assert.equal(first.status, 202, 'the answer does not wait for the pass')
  await settleShots(f, f.brokenA, 404)
  assert.equal(f.state.isDecodeFailureCached(f.brokenA.id), true, 'an undecodable source is remembered')
  const spent = f.spawnsFor(f.brokenA.path)
  assert.ok(spent >= 1, 'the first pass must actually try ffmpeg')

  // Read-only GETs never start a job, cached failure or not.
  const cachedRead = await f.server.request('GET', `/api/videos/${f.brokenA.id}/shots`)
  assert.equal(cachedRead.status, 404, 'nothing was cached, and a GET may not generate')
  const thumbRead = await f.server.request('GET', `/api/thumbnails/${f.brokenA.id}`)
  assert.equal(thumbRead.status, 404)
  assert.equal(f.spawnsFor(f.brokenA.path), spent, 'read-only GETs must not spawn ffmpeg')

  // The very failure that just happened is cached: a repeat generation request
  // answers from memory without another process.
  const second = await f.server.request('POST', `/api/videos/${f.brokenA.id}/shots/ensure`)
  assert.equal(second.status, 500)
  assert.equal(f.spawnsFor(f.brokenA.path), spent, 'cached failures must not respawn ffmpeg')
})

test('a failed thumbnail pass is remembered on its own', async t => {
  const f = await fixture(t)
  const first = await f.server.request('POST', `/api/thumbnails/${f.brokenB.id}/generate`)
  assert.equal(first.status, 404)
  const spent = f.spawnsFor(f.brokenB.path)
  assert.ok(spent >= 1)

  const second = await f.server.request('POST', `/api/thumbnails/${f.brokenB.id}/generate`)
  assert.equal(second.status, 404)
  assert.equal(f.spawnsFor(f.brokenB.path), spent, 'repeat thumbnails must not respawn ffmpeg')
})

test('manual regeneration bypasses the cache exactly once', async t => {
  const f = await fixture(t)
  const first = await f.server.request('POST', `/api/videos/${f.brokenA.id}/shots/ensure`)
  assert.equal(first.status, 202)
  await settleShots(f, f.brokenA, 404)
  const cached = f.spawnsFor(f.brokenA.path)

  const manual = await f.server.request('POST', `/api/videos/${f.brokenA.id}/shots`)
  assert.equal(manual.status, 500, 'the source is still undecodable')
  assert.ok(f.spawnsFor(f.brokenA.path) > cached, 'regeneration must retry for real')

  const settled = f.spawnsFor(f.brokenA.path)
  const again = await f.server.request('POST', `/api/videos/${f.brokenA.id}/shots/ensure`)
  assert.equal(again.status, 500)
  assert.equal(f.spawnsFor(f.brokenA.path), settled, 'the fresh failure is cached again')
})

test('a healthy source keeps generating shots and thumbnails normally', async t => {
  const f = await fixture(t)
  const requested = await f.server.request('POST', `/api/videos/${f.healthy.id}/shots/ensure`)
  assert.equal(requested.status, 202, requested.text)
  assert.deepEqual(requested.body.data, { shots: [], version: 0, mode: null, pending: true },
    'the answer carries no frames, only the promise of a set')
  const shots = await settleShots(f, f.healthy, 200)
  assert.ok(shots.body.data.shots.length >= 1, 'shots must exist')

  // A later ensure finds the cache and answers with it at once.
  const hit = await f.server.request('POST', `/api/videos/${f.healthy.id}/shots/ensure`)
  assert.equal(hit.status, 200)
  assert.deepEqual(hit.body.data, shots.body.data)

  // The read route serves the cache the POST just filled…
  const cachedRead = await f.server.request('GET', `/api/videos/${f.healthy.id}/shots`)
  assert.equal(cachedRead.status, 200)
  assert.deepEqual(cachedRead.body.data, shots.body.data)

  // …while the thumbnail cache is only filled by the generation POST.
  const thumbMiss = await f.server.request('GET', `/api/thumbnails/${f.healthy.id}`)
  assert.equal(thumbMiss.status, 404)
  const generated = await f.server.request('POST', `/api/thumbnails/${f.healthy.id}/generate`)
  assert.equal(generated.status, 200, generated.text)
  const thumb = await f.server.request('GET', `/api/thumbnails/${f.healthy.id}`)
  assert.equal(thumb.status, 200)
  assert.equal(thumb.headers['content-type'], 'image/jpeg')
})

test('undecodable sources are badged in the library listing', async t => {
  const f = await fixture(t)
  const catalogMeta = async () => {
    const listing = await f.server.request('GET', '/api/videos')
    assert.equal(listing.status, 200, listing.text)
    const videos = listing.body.data.videos
    const metaFor = id => videos.find(item => item.id === id).meta
    return {
      brokenA: metaFor(f.brokenA.id),
      brokenB: metaFor(f.brokenB.id),
      healthy: metaFor(f.healthy.id),
    }
  }

  // Before any failed attempt nothing is marked.
  const before = await catalogMeta()
  assert.notEqual(before.brokenA.undecodable, true)
  assert.notEqual(before.healthy.undecodable, true)

  const failed = await f.server.request('POST', `/api/videos/${f.brokenA.id}/shots/ensure`)
  assert.equal(failed.status, 202)
  await settleShots(f, f.brokenA, 404)

  // The card badge data rides along on the next listing: only the file whose
  // attempt failed is flagged; its siblings and healthy files stay clean.
  const after = await catalogMeta()
  assert.equal(after.brokenA.undecodable, true)
  assert.notEqual(after.brokenB.undecodable, true)
  assert.notEqual(after.healthy.undecodable, true)
})

test('a failed live transcode is reported and cooled down', async t => {
  const f = await fixture(t)
  const manifest = `/video-stream/${f.brokenB.id}/hls/master.m3u8`

  // First attempt really runs ffmpeg, which dies on the garbage source.
  const first = await f.server.request('GET', manifest)
  assert.equal(first.status, 503, `unexpected first manifest answer: ${first.text}`)

  // The cooldown must now refuse an immediate restart instead of burning
  // another transcode attempt that fails the same way.
  const second = await f.server.request('GET', manifest)
  assert.equal(second.status, 503)
  assert.match(second.body.error, /failed recently/, 'the refusal must explain the cooldown')

  const status = await f.server.request('GET', `/api/videos/${f.brokenB.id}/hls-status`)
  assert.equal(status.status, 200)
  assert.ok(status.body.data.error, 'hls-status must carry the failure reason for the player panel')
})

test('a decode-failure mark with a short TTL ages out on its own', async t => {
  // The probe-*timeout* path records with a 5-minute TTL instead of the
  // day-long corrupt badge: on a slow network share a healthy file misses the
  // probe budget, and the next browse must retry for real instead of the file
  // staying flagged undecodable for a day.
  const f = await fixture(t)
  assert.equal(f.state.isDecodeFailureCached('v_timeouted'), false)
  f.state.recordDecodeFailure('v_timeouted', 120)
  assert.equal(f.state.isDecodeFailureCached('v_timeouted'), true, 'the short-TTL mark is live while fresh')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(f.state.isDecodeFailureCached('v_timeouted'), false, 'the mark ages out at its own TTL')
})

test('a spawn failure is a short machine-flavored mark, not a day-long corrupt badge', async t => {
  // ffmpeg "missing" (ENOENT on every spawn — antivirus lock, upgrade window,
  // EMFILE): a healthy video's probe and capture attempts all fail without
  // ever looking at the file. The old behavior resolved empty probe info and
  // stamped every healthy video probed during that window with the day-long
  // undecodable badge and stopped retrying for 24h.
  const missingFfmpeg = path.join(os.tmpdir(), `missing-ffmpeg-${Date.now()}.exe`)
  const f = await fixture(t, { ffmpegStatic: missingFfmpeg })

  const first = await f.server.request('POST', `/api/videos/${f.healthy.id}/shots/ensure`)
  assert.equal(first.status, 202, 'the answer leaves before the pass runs')
  await settleShots(f, f.healthy, 404)
  assert.equal(f.state.decodeFailureTtlMs(f.healthy.id), 5 * 60 * 1000,
    'a spawn-window failure must carry the short TTL, not 24h')
  assert.equal(f.state.isDecodeFailureCached(f.healthy.id), true,
    'the mark is live: a repeat must not respawn')
  const spent = f.spawnsFor(f.healthy.path)
  const second = await f.server.request('POST', `/api/videos/${f.healthy.id}/shots/ensure`)
  assert.equal(second.status, 500)
  assert.equal(f.spawnsFor(f.healthy.path), spent, 'the cached mark answers without another spawn')

  // The badge does ride along on the listing (it is short-lived), and a
  // genuinely healthy sibling is never marked by its own probe.
  const listing = await f.server.request('GET', '/api/videos')
  const metaFor = id => listing.body.data.videos.find(item => item.id === id).meta
  assert.equal(metaFor(f.healthy.id).undecodable, true)
})
