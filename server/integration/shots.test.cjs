'use strict'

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
// Compile the unchanged real entry point without importing its production listener.
const compiledServer = require('../server-bundle.cjs')
const execFile = promisify(childProcess.execFile)
const duration = 3
// The background scene upgrader would race the cache assertions with a real
// ffmpeg run; these tests exercise the explicit paths instead.
process.env.VIDEOVAULT_SCENE_UPGRADE = '0'

async function startServer(tempRoot) {
  let capturedApp
  const spawnCalls = []
  const running = new Set()
  const holds = new Set()
  const clock = { now: undefined }
  // Routes whose response has left the server, and the spawn wrapper copies
  // the set into every call: it tells "FFmpeg started after the answer was
  // out" from "started in front of it", which timing cannot show while the
  // server and the client share one event loop.
  const flushed = new Set()
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    // Never forward the entry point's listen(3001), including its callback.
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const trackedChildProcess = {
    ...childProcess,
    spawn(command, args, options) {
      assert.equal(command, ffmpegPath, 'use the installed real FFmpeg')
      const input = args[args.indexOf('-i') + 1]
      const relative = path.relative(tempRoot, input)
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
        'FFmpeg must only read temporary fixture files')
      spawnCalls.push(Object.assign([...args], { after: [...flushed] }))
      // Same per-command budget as the production ffmpeg pool (60s): a tighter
      // cap turns machine slowness into missing-shot assertion failures that
      // mask the real story.
      const proc = childProcess.spawn(command, args, { ...options, timeout: 60000 })
      const closed = new Promise(resolve => proc.once('close', resolve))
      running.add(closed)
      closed.then(() => running.delete(closed))
      const hold = [...holds].find(item => !item.matched && item.predicate(args))
      if (hold) {
        hold.matched = true
        const emit = proc.emit
        // Finish real FFmpeg, but hold its completion event at the HTTP race boundary.
        proc.emit = function (event, ...values) {
          if (event !== 'close' || hold.released) return emit.call(this, event, ...values)
          hold.resume = () => {
            proc.emit = emit
            emit.call(proc, event, ...values)
          }
          hold.arrive()
          return true
        }
      }
      return proc
    },
  }
  const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'child_process' || id === 'node:child_process') return trackedChildProcess
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname: path.dirname(sourcePath),
    process: isolatedProcess,
    Buffer,
    Date: class extends Date {
      static now() { return clock.now ?? Date.now() }
    },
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

  const server = http.createServer((req, res) => {
    res.once('finish', () => flushed.add(req.url))
    capturedApp(req, res)
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
  } catch (error) {
    server.close()
    throw error
  }
  const port = server.address().port
  assert.notEqual(port, 3001)
  return {
    state: module.exports.__test,
    spawnCalls,
    clock,
    holdNextSpawn(predicate) {
      let arrive
      let timer
      const reached = new Promise((resolve, reject) => {
        arrive = () => { clearTimeout(timer); resolve() }
        timer = setTimeout(() => reject(new Error('Expected FFmpeg completion was not reached')), 15000)
        timer.unref()
      })
      const hold = {
        predicate, reached, arrive, matched: false, released: false,
        release() {
          clearTimeout(timer)
          hold.released = true
          hold.resume?.()
          holds.delete(hold)
        },
      }
      holds.add(hold)
      return hold
    },
    async stop() {
      if (typeof closeDatabase === "function") closeDatabase()
      for (const hold of holds) hold.release()
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })
      }
      // Let any in-flight generation finish before removing its temporary cwd.
      while (running.size) await Promise.all([...running])
    },
    request(method, route, body, rawBody) {
      return new Promise((resolve, reject) => {
        const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body))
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
            const bytes = Buffer.concat(chunks)
            try {
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: res.headers['content-type']?.includes('application/json')
                  ? JSON.parse(bytes.toString('utf8')) : bytes,
              })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        // A generation request legitimately waits out many pooled FFmpeg
        // commands; on a loaded box that is minutes, not seconds. The pool's
        // own per-command timeout bounds the real hang case.
        req.setTimeout(300000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

// Read JPEG SOF dimensions directly, avoiding an ffprobe or image-library dependency.
function jpegSize(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 4, 'nonempty JPEG bytes')
  assert.equal(bytes.readUInt16BE(0), 0xffd8, 'JPEG SOI')
  assert.equal(bytes.readUInt16BE(bytes.length - 2), 0xffd9, 'JPEG EOI')
  const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
  let offset = 2
  while (offset + 4 <= bytes.length) {
    assert.equal(bytes[offset++], 0xff, 'JPEG segment marker')
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    assert.notEqual(marker, 0xda, 'SOF must precede scan data')
    const length = bytes.readUInt16BE(offset)
    assert.ok(length >= 2 && offset + length <= bytes.length, 'valid JPEG segment length')
    if (sofMarkers.has(marker)) {
      assert.ok(length >= 8, 'complete SOF segment')
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) }
    }
    offset += length
  }
  assert.fail('JPEG has no SOF dimensions')
}

// Screenshots are WebP now; covers and thumbnails are still JPEG. Both need
// their dimensions read without adding an image library to the toolchain.
function webpSize(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 30, 'nonempty WebP bytes')
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF', 'WebP RIFF header')
  assert.equal(bytes.toString('ascii', 8, 12), 'WEBP', 'WebP signature')
  const chunk = bytes.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) }
  }
  if (chunk === 'VP8 ') {
    assert.deepEqual([...bytes.subarray(23, 26)], [0x9d, 0x01, 0x2a], 'VP8 keyframe start code')
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    const b1 = bytes[21], b2 = bytes[22], b3 = bytes[23], b4 = bytes[24]
    return {
      width: 1 + (b1 | ((b2 & 0x3f) << 8)),
      height: 1 + (((b2 >> 6) & 0x03) | (b3 << 2) | ((b4 & 0x0f) << 10)),
    }
  }
  assert.fail(`unknown WebP chunk ${chunk}`)
}

function imageSize(bytes) {
  return bytes.toString('ascii', 0, 4) === 'RIFF' ? webpSize(bytes) : jpegSize(bytes)
}

// Older caches hold `<n>.jpg`, fresh generations write `<n>.webp`; tests should
// not care which one a given case produced.
function shotFile(video, index) {
  for (const extension of ['webp', 'jpg']) {
    const file = path.join(video.dir, `${index}.${extension}`)
    if (fs.existsSync(file)) return file
  }
  assert.fail(`screenshot ${index} is missing from ${video.dir}`)
}

async function fixture(t) {
  assert.ok(ffmpegPath && fs.existsSync(ffmpegPath), 'ffmpeg-static must be installed')
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-shots-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(tempRoot, 'library')
  fs.mkdirSync(library)
  const videos = {
    landscape: { width: 320, height: 180, seedWidth: 1280, shotHeight: 720 },
    portrait: { width: 180, height: 320, seedWidth: 480, shotHeight: 2276 },
  }
  for (const [name, video] of Object.entries(videos)) {
    video.file = path.join(library, `${name}.mp4`)
    video.seed = path.join(tempRoot, `${name}-seed.jpg`)
    // One short synthetic video and one reusable genuine JPEG per orientation.
    await execFile(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `testsrc2=size=${video.width}x${video.height}:rate=10:duration=${duration}`,
      '-an', '-c:v', 'mpeg4', '-q:v', '5', video.file,
      '-frames:v', '1', '-vf', `scale=${video.seedWidth}:-2`, '-q:v', '4', video.seed,
    ], { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 })
    assert.equal(jpegSize(fs.readFileSync(video.seed)).width, video.seedWidth)
  }
  server = await startServer(tempRoot)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: library })
  const catalog = await api('GET', '/api/videos')
  assert.equal(catalog.total, 2)
  for (const video of Object.values(videos)) {
    const scanned = catalog.videos.find(item => item.path === video.file)
    assert.ok(scanned, 'obtain the video ID through the real scanner')
    video.id = scanned.id
    video.route = `/api/videos/${video.id}/shots`
    video.coverRoute = `/api/videos/${video.id}/cover`
    video.thumbRoute = `/api/thumbnails/${video.id}`
    video.dir = path.join(tempRoot, 'data', 'shots', video.id)
    video.metaPath = path.join(video.dir, 'meta.json')
    video.coverPath = path.join(tempRoot, 'data', 'thumbnails', `${video.id}.cover.jpg`)
    video.thumbPath = path.join(tempRoot, 'data', 'thumbnails', `${video.id}.jpg`)
  }
  return {
    api, videos, tempRoot, library,
    dataPath: path.join(tempRoot, 'data', 'app-data.json'),
    get spawnCalls() { return server.spawnCalls },
    get state() { return server.state },
    get clock() { return server.clock },
    request: (...args) => server.request(...args),
    holdNextSpawn: predicate => server.holdNextSpawn(predicate),
    async restart() {
      await server.stop()
      server = await startServer(tempRoot)
    },
  }
}

function seedCache(video, count, width) {
  fs.mkdirSync(video.dir, { recursive: true })
  const meta = {
    times: Array.from({ length: count }, (_, i) => 0.5 + i * 2 / count),
    width,
    generatedAt: 1,
  }
  // Seed every entry, so a missing image cannot accidentally trigger the rebuild.
  for (let i = 1; i <= count; i++) fs.copyFileSync(video.seed, path.join(video.dir, `${i}.jpg`))
  fs.writeFileSync(video.metaPath, JSON.stringify(meta))
  return meta
}

function diskState(video) {
  return fs.readdirSync(video.dir).sort().map(name => {
    const file = path.join(video.dir, name)
    return { name, bytes: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs }
  })
}

async function assertGenerated(f, video, result, previousVersion) {
  assert.ok(result.shots.length >= 1 && result.shots.length <= 36,
    `scene-based generation returns a plausible shot count (${result.shots.length})`)
  assert.ok(['scene', 'random'].includes(result.mode), 'the generation mode is reported')
  assert.ok(Number.isFinite(result.version) && result.version > previousVersion, 'new generation version')
  const meta = JSON.parse(fs.readFileSync(video.metaPath, 'utf8'))
  assert.equal(meta.width, 1280, 'persist the cache width')
  assert.equal(meta.mode, result.mode, 'persist the generation mode')
  assert.equal(meta.generatedAt, result.version, 'API version matches persisted metadata')
  assert.deepEqual(meta.times, result.shots.map(shot => shot.time))
  assert.deepEqual(fs.readdirSync(video.dir).sort(),
    [...Array.from({ length: result.shots.length }, (_, i) => `${i + 1}.webp`), 'meta.json'].sort(),
    'complete WebP generation, without leftover temporary files')
  for (const [i, shot] of result.shots.entries()) {
    assert.equal(shot.index, i + 1, 'physical screenshot index is a number')
    assert.equal(shot.url, `/api/shots/${video.id}/${i + 1}`, 'numeric rather than lexical index order')
    assert.ok(Number.isFinite(shot.time) && shot.time >= 0 && shot.time <= duration,
      'timestamp lies inside the short source video')
    if (i) assert.ok(shot.time >= result.shots[i - 1].time, 'timestamps are ascending')
    const response = await f.request('GET', shot.url)
    assert.equal(response.status, 200, shot.url)
    assert.match(response.headers['content-type'], /^image\/webp\b/)
    const size = webpSize(response.body)
    assert.equal(size.width, 1280, `shot ${i + 1} has real 1280px WebP width`)
    if (i === 0) {
      assert.equal(size.height, video.shotHeight, 'preserve landscape/portrait aspect ratio with even rounding')
      assert.ok(Math.abs(size.height - size.width * video.height / video.width) <= 1)
    }
  }
  if (result.shots.length > 1) {
    assert.ok(result.shots[result.shots.length - 1].time > result.shots[0].time,
      'sample more than one point in time')
  }
}

// One generation is one FFmpeg process: the capture command seeks to every
// time and maps one output per screenshot. It used to launch one process per
// frame, and every launch froze the server for half a second.
function assertOneBatch(f, start, count) {
  const captures = f.spawnCalls.slice(start).filter(args => args.includes('-frames:v'))
  assert.equal(captures.length, 1, 'one FFmpeg process captures the whole set; no redundant generation')
  assert.equal(captures[0].filter(arg => arg === '-i').length, count, 'every screenshot time is an input of that process')
  assert.equal(captures[0].filter(arg => arg === '-map').length, count, 'every screenshot is an output of that process')
}

// The duration probe is a bare `-i` run: neither a capture nor the scene
// detection (which carries the select filter).
const isProbe = args => args.includes('-i') && !args.includes('-frames:v') && !args.some(arg => arg.includes('select='))

// ensure answers before the pass runs. The read route says 202 until the job
// is over, then `status` (200 for a set that landed, 404 for a source that
// produced nothing).
async function awaitShots(f, video, status = 200) {
  const deadline = Date.now() + 120000
  for (;;) {
    const response = await f.request('GET', video.route)
    if (response.status !== 202) {
      assert.equal(response.status, status, `GET ${video.route}: ${JSON.stringify(response.body)}`)
      assert.equal(response.body.success, status < 400)
      return response.body.data
    }
    assert.ok(Date.now() < deadline, 'the screenshot pass did not settle')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function fileTree(root, ignored = []) {
  const files = []
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name)
      if (ignored.includes(file)) continue
      if (/^videovault\.db/.test(entry.name)) continue
      if (entry.isDirectory()) visit(file)
      else files.push({ name: path.relative(root, file), bytes: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs })
    }
  }
  visit(root)
  return files
}

function readData(f) {
  return JSON.parse(JSON.stringify(f.state.getState()))
}

function shotVersion(video) {
  return JSON.parse(fs.readFileSync(video.metaPath, 'utf8')).generatedAt
}

async function assertThumbnail(f, video, bytes) {
  const response = await f.request('GET', video.thumbRoute)
  assert.equal(response.status, 200)
  assert.match(response.headers['content-type'], /^image\/jpeg\b/)
  assert.deepEqual(response.body, bytes)
  return response
}

async function selectCover(f, video, index, version = shotVersion(video)) {
  const before = readData(f)
  const files = fileTree(f.tempRoot, [f.dataPath, video.coverPath])
  const shotPath = shotFile(video, index)
  const isWebp = shotPath.endsWith('.webp')
  const shotBytes = fs.readFileSync(shotPath)
  const start = f.spawnCalls.length
  const earliest = f.clock.now ?? Date.now()
  const cover = await f.api('PUT', video.coverRoute, { shotIndex: index, shotVersion: version })
  assert.deepEqual(cover, { version: cover.version, shotIndex: index, shotVersion: version })
  assert.ok(Number.isInteger(cover.version) && cover.version >= earliest, 'cover has a timestamp version')
  assert.ok(cover.version > (before.videoMeta[video.id]?.cover?.version ?? 0), 'every selection advances the cover version')
  before.videoMeta[video.id] = { ...before.videoMeta[video.id], cover }
  assert.deepEqual(readData(f), before, 'only VideoMeta.cover changes in app data')
  const coverBytes = fs.readFileSync(video.coverPath)
  if (isWebp) {
    // Covers stay JPEG: a WebP screenshot is re-encoded (one decode, no copy).
    assert.equal(coverBytes.readUInt16BE(0), 0xffd8, 'saved cover is JPEG sourced from the WebP shot')
    assert.equal(jpegSize(coverBytes).width, 1280)
  } else {
    assert.deepEqual(coverBytes, shotBytes, 'saved cover is an exact JPEG copy')
  }
  assert.ok(fs.lstatSync(video.coverPath).isFile(), 'cover is a file, not a symlink')
  assert.equal(fs.statSync(video.coverPath).nlink, 1, 'cover is not a hard link to the screenshot')
  await assertThumbnail(f, video, coverBytes)
  const catalog = await f.api('GET', '/api/videos')
  assert.deepEqual(catalog.videos.find(item => item.id === video.id).meta.cover, cover)
  assert.equal(f.spawnCalls.length, start + (isWebp ? 1 : 0),
    isWebp ? 'WebP cover selection decodes exactly once' : 'JPEG copy never invokes FFmpeg')
  assert.deepEqual(fileTree(f.tempRoot, [f.dataPath, video.coverPath]), files,
    'screenshots, source videos, auto thumbnails and all other files remain unchanged; no temporary files remain')
  return cover
}

async function rejectCover(f, video, body, status, route = video.coverRoute, rawBody) {
  const before = fileTree(f.tempRoot)
  const start = f.spawnCalls.length
  const response = await f.request('PUT', route, body, rawBody)
  assert.equal(response.status, status, `${route} ${rawBody ?? JSON.stringify(body)}: ${JSON.stringify(response.body)}`)
  assert.equal(f.spawnCalls.length, start, 'rejected selection does not invoke FFmpeg')
  assert.deepEqual(fileTree(f.tempRoot), before, 'rejected selection leaves every file and mtime untouched')
}

// About twenty real FFmpeg spawns flow through the 4-slot pool (one per
// screenshot set since a single process captures the whole set; it used to be
// about 150), and each spawn costs seconds on a Windows desktop with
// background load (AV hooks, resident helpers): the same commits measure
// anywhere from ~4 to ~7+ minutes here. The former 360s budget sat inside
// that band, so a loaded run timed out — and the timeout's cleanup closes the
// in-process server, cascading ECONNREFUSED into every later subtest. 15
// minutes covers the loaded case.
test('isolated screenshot and cover API regression (real FFmpeg)', { timeout: 900000 }, async t => {
  const f = await fixture(t)
  const { landscape, portrait } = f.videos

  await t.test('opening a video does not wait for the screenshot pass: ensure answers 202 and starts FFmpeg only after that answer is out', async () => {
    const start = f.spawnCalls.length
    // Hold the capture's completion: while it is held, a route that waited
    // for the frames could not answer at all.
    const hold = f.holdNextSpawn(args => args.includes('-frames:v'))
    const order = []
    const ensure = f.request('POST', `${landscape.route}/ensure`)
      .then(response => { order.push('answer'); return response })
    const captured = hold.reached.then(() => { order.push('captured') })
    try {
      const answer = await Promise.race([ensure, new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('ensure waited for the screenshot pass')), 15000)
        timer.unref()
      })])
      assert.equal(answer.status, 202, JSON.stringify(answer.body))
      assert.deepEqual(answer.body, { success: true, data: { shots: [], version: 0, mode: null, pending: true } },
        'the reader is told a set is coming')
      // FFmpeg has finished; the server has not been told yet.
      await hold.reached
      // While the pass is pending the read route says so instead of 404…
      const running = f.spawnCalls.length
      const during = await f.request('GET', landscape.route)
      assert.equal(during.status, 202)
      assert.equal(during.body.data.pending, true)
      // …and a second open joins the running pass without another process.
      const joined = await f.request('POST', `${landscape.route}/ensure`)
      assert.equal(joined.status, 202)
      assert.equal(f.spawnCalls.length, running, 'a second open adds no FFmpeg process')
    } finally {
      hold.release()
    }
    await captured
    try {
      const result = await awaitShots(f, landscape)
      await assertGenerated(f, landscape, result, 0)
      assert.deepEqual(order, ['answer', 'captured'], 'the answer left before the pass completed')
      assertOneBatch(f, start, result.shots.length)
      assert.ok(f.spawnCalls[start].after.includes(`${landscape.route}/ensure`),
        'FFmpeg starts only after the 202 has left the server: its launch blocks the event loop')
      // The pass began with one duration probe (nothing had timed the video
      // yet); what it read is recorded, for every pass after it.
      assert.deepEqual(f.spawnCalls.slice(start).map(args => (isProbe(args) ? 'probe' : 'capture')), ['probe', 'capture'])
      const catalog = await f.api('GET', '/api/videos')
      assert.equal(catalog.videos.find(item => item.id === landscape.id).meta.duration, duration,
        'the probe that timed the video is recorded once')
    } finally {
      // Leave the next subtests a video without a cache.
      fs.rmSync(landscape.dir, { recursive: true, force: true })
    }
  })

  await t.test('one generation starts FFmpeg exactly once for the whole set', async () => {
    // The state ensure rebuilds on a first open: a cache the reader refuses.
    // The video was timed by the opening above, so nothing probes again.
    seedCache(landscape, 20, 1280)
    const start = f.spawnCalls.length
    await f.api('POST', `${landscape.route}/ensure`, undefined, 202)
    const result = await awaitShots(f, landscape)
    assert.equal(result.mode, 'random')
    assert.equal(result.shots.length, 36, 'the random set is complete')
    assert.equal(f.spawnCalls.length, start + 1, 'the whole set costs one FFmpeg process')
    assertOneBatch(f, start, 36)
  })

  // Use the current width to test the count guard independently.
  await t.test('GET refuses a stale fixed-count cache and POST ensure rebuilds it as an ordered 1280px scene generation', async () => {
    const legacy = seedCache(landscape, 20, 1280)
    await f.api('GET', landscape.route, undefined, 404)
    const start = f.spawnCalls.length
    await f.api('POST', `${landscape.route}/ensure`, undefined, 202)
    const result = await awaitShots(f, landscape)
    await assertGenerated(f, landscape, result, legacy.generatedAt)
    assertOneBatch(f, start, result.shots.length)
  })

  await t.test('POST ensure rebuilds a wrong-width cache and preserves portrait aspect ratio', async () => {
    const legacy = seedCache(portrait, 36, 480)
    const start = f.spawnCalls.length
    await f.api('POST', `${portrait.route}/ensure`, undefined, 202)
    const result = await awaitShots(f, portrait)
    await assertGenerated(f, portrait, result, legacy.generatedAt)
    assertOneBatch(f, start, result.shots.length)
  })

  await t.test('GET reuses valid caches without changing versions, files or invoking FFmpeg', async () => {
    for (const video of [landscape, portrait]) {
      const before = diskState(video)
      const meta = JSON.parse(fs.readFileSync(video.metaPath, 'utf8'))
      const start = f.spawnCalls.length
      const first = await f.api('GET', video.route)
      const second = await f.api('GET', video.route)
      assert.equal(first.shots.length, meta.times.length)
      assert.equal(first.mode, meta.mode)
      assert.equal(first.version, meta.generatedAt)
      assert.deepEqual(first.shots.map(shot => shot.time), meta.times)
      assert.deepEqual(first.shots.map(shot => shot.index), Array.from({ length: meta.times.length }, (_, i) => i + 1))
      assert.deepEqual(second, first)
      assert.equal(f.spawnCalls.length, start, 'cache hit must not even probe the video')
      assert.deepEqual(diskState(video), before, 'cache files and mtimes remain untouched')
    }
  })

  await t.test('POST forces real regeneration and advances the version of a valid cache', async () => {
    const before = await f.api('GET', landscape.route)
    const start = f.spawnCalls.length
    const result = await f.api('POST', landscape.route)
    await assertGenerated(f, landscape, result, before.version)
    assertOneBatch(f, start, result.shots.length)
    // The scene pass reads the duration the first open recorded: one
    // detection and one capture, and no probe.
    assert.deepEqual(f.spawnCalls.slice(start).map(args => (isProbe(args) ? 'probe' : args.includes('-frames:v') ? 'capture' : 'detection')),
      ['detection', 'capture'])
    const afterGeneration = f.spawnCalls.length
    assert.deepEqual(await f.api('GET', landscape.route), result, 'GET returns the new cached generation')
    assert.equal(f.spawnCalls.length, afterGeneration)
  })

  await t.test('image index 36 is valid but 37 is rejected even if an extra file exists', async () => {
    const extraFile = path.join(landscape.dir, '37.jpg')
    const lastFile = shotFile(landscape, 36)
    fs.copyFileSync(lastFile, extraFile)
    try {
      const before = diskState(landscape)
      const start = f.spawnCalls.length
      const last = await f.request('GET', `/api/shots/${landscape.id}/36`)
      assert.equal(last.status, 200)
      assert.match(last.headers['content-type'], /^image\/webp\b/)
      assert.deepEqual(last.body, fs.readFileSync(lastFile))
      assert.equal(imageSize(last.body).width, 1280)
      const invalid = await f.request('GET', `/api/shots/${landscape.id}/37`)
      assert.equal(invalid.status, 400)
      assert.deepEqual(invalid.body, { success: false, error: 'Invalid shot index' })
      assert.equal(f.spawnCalls.length, start)
      assert.deepEqual(diskState(landscape), before)
    } finally {
      fs.rmSync(extraFile, { force: true })
    }
  })

  await t.test('automatic thumbnails still generate and reuse their cache without a manual cover', async () => {
    // Only user-owned keys: width/height/duration/device are probed fields the
    // writable-key whitelist correctly rejects.
    await f.api('PUT', `/api/videos/${landscape.id}/meta`, {
      rating: 4, country: 'Japan', scene: 'Travel', person: 'Other',
    })
    await f.api('PUT', `/api/videos/${portrait.id}/meta`, { rating: 2, country: 'France', scene: 'Nature' })
    // The thumbnail path seeks by meta.duration; fill it through the real
    // probe route (the meta whitelist keeps probed fields user-unwritable).
    await f.api('POST', `/api/videos/${landscape.id}/device`)
    const tag = await f.api('POST', '/api/tags', { name: 'Cover regression', color: 'blue' })
    await f.api('PUT', `/api/videos/${landscape.id}/tags`, { tagIds: [tag.id] })
    const before = fileTree(f.tempRoot, [landscape.thumbPath])
    const start = f.spawnCalls.length
    // Generation is a host-only POST; the image GET only serves the result.
    await f.api('POST', `${landscape.thumbRoute}/generate`)
    assert.equal(f.spawnCalls.length, start + 1, 'one real automatic thumbnail extraction')
    const response = await f.request('GET', landscape.thumbRoute)
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^image\/jpeg\b/)
    assert.equal(jpegSize(response.body).width, 320)
    assert.deepEqual(response.body, fs.readFileSync(landscape.thumbPath))
    assert.equal(fs.existsSync(landscape.coverPath), false)
    assert.equal(readData(f).videoMeta[landscape.id].cover, undefined)
    const cached = fileTree(f.tempRoot)
    await assertThumbnail(f, landscape, response.body)
    assert.equal(f.spawnCalls.length, start + 1)
    assert.deepEqual(fileTree(f.tempRoot), cached)
    assert.deepEqual(fileTree(f.tempRoot, [landscape.thumbPath]), before)
  })

  await t.test('selects first and 36th screenshots and advances versions on same-timestamp reselection', async () => {
    assert.notDeepEqual(fs.readFileSync(shotFile(landscape, 1)),
      fs.readFileSync(shotFile(landscape, 36)), 'fixture endpoints have different screenshot bytes')
    f.clock.now = Date.now()
    try {
      for (const index of [1, 36, 36, 1]) await selectCover(f, landscape, index)
    } finally {
      f.clock.now = undefined
    }
  })

  await t.test('manual cover and catalog metadata survive restarting the isolated server', async () => {
    const before = fileTree(f.tempRoot)
    const cover = readData(f).videoMeta[landscape.id].cover
    const bytes = fs.readFileSync(landscape.coverPath)
    await f.restart()
    const catalog = await f.api('GET', '/api/videos')
    assert.deepEqual(catalog.videos.find(video => video.id === landscape.id).meta.cover, cover)
    await assertThumbnail(f, landscape, bytes)
    assert.equal((await f.api('GET', landscape.route)).version, cover.shotVersion)
    assert.equal(f.spawnCalls.length, 0)
    assert.deepEqual(fileTree(f.tempRoot), before)
  })

  await t.test('legacy thumbnail uploads cannot replace an independently saved manual cover', async () => {
    const bytes = fs.readFileSync(landscape.coverPath)
    const upload = fs.readFileSync(portrait.seed)
    assert.notDeepEqual(upload, bytes)
    const before = fileTree(f.tempRoot, [landscape.thumbPath])
    const start = f.spawnCalls.length
    await f.api('POST', landscape.thumbRoute, { dataUrl: `data:image/jpeg;base64,${upload.toString('base64')}` })
    await assertThumbnail(f, landscape, bytes)
    assert.deepEqual(fs.readFileSync(landscape.coverPath), bytes)
    assert.equal(f.spawnCalls.length, start)
    assert.deepEqual(fileTree(f.tempRoot, [landscape.thumbPath]), before)
  })

  await t.test('a manual selection wins a race with an in-flight automatic thumbnail', async () => {
    assert.equal(fs.existsSync(portrait.coverPath), false)
    assert.equal(fs.existsSync(portrait.thumbPath), false)
    // The automatic thumbnail's extraction — it seeks, now that the first
    // open timed the video. A screenshot capture maps several inputs and
    // never matches.
    const hold = f.holdNextSpawn(args => args.includes('-frames:v') && !args.includes('-map'))
    const thumbnail = f.request('POST', `${portrait.thumbRoute}/generate`)
    let cover
    let generated
    try {
      await hold.reached
      cover = await selectCover(f, portrait, 36)
    } finally {
      hold.release()
      generated = await thumbnail
    }
    assert.equal(generated.status, 200)
    const bytes = fs.readFileSync(portrait.coverPath)
    // The GET after the race serves the manually selected cover.
    const response = await f.request('GET', portrait.thumbRoute)
    assert.equal(response.status, 200)
    assert.deepEqual(response.body, bytes, 'a later read returns the newly selected cover')
    assert.deepEqual(readData(f).videoMeta[portrait.id].cover, cover)
    assert.equal(jpegSize(fs.readFileSync(portrait.thumbPath)).width, 320)
    assert.notDeepEqual(fs.readFileSync(portrait.thumbPath), bytes)
    await assertThumbnail(f, portrait, bytes)
  })

  await t.test('missing earlier images retain physical indices and selection uses that index', async () => {
    const firstFile = shotFile(portrait, 1)
    const firstBytes = fs.readFileSync(firstFile)
    fs.rmSync(firstFile)
    try {
      const before = fileTree(f.tempRoot)
      const start = f.spawnCalls.length
      const result = await f.api('GET', portrait.route)
      const times = JSON.parse(fs.readFileSync(portrait.metaPath, 'utf8')).times
      assert.equal(result.version, shotVersion(portrait))
      assert.deepEqual(result.shots.map(shot => shot.index), Array.from({ length: 35 }, (_, i) => i + 2))
      for (const shot of result.shots) {
        assert.equal(shot.url, `/api/shots/${portrait.id}/${shot.index}`)
        assert.equal(shot.time, times[shot.index - 1])
      }
      assert.deepEqual(fileTree(f.tempRoot), before)
      assert.equal(f.spawnCalls.length, start)
      await rejectCover(f, portrait, { shotIndex: 1, shotVersion: result.version }, 404)
      const selected = result.shots[0]
      assert.equal(selected.index, 2)
      await selectCover(f, portrait, selected.index, result.version)
    } finally {
      fs.writeFileSync(firstFile, firstBytes)
    }
  })

  await t.test('regeneration rejects selection while busy and cannot change the saved cover', async () => {
    const version = shotVersion(portrait)
    const cover = readData(f).videoMeta[portrait.id].cover
    const bytes = fs.readFileSync(portrait.coverPath)
    const before = fileTree(f.tempRoot, [portrait.dir])
    const start = f.spawnCalls.length
    // The scene detection: the first process of the pass, since the duration
    // the first open recorded spares it a probe.
    const hold = f.holdNextSpawn(args => args.includes('-i') && !args.includes('-frames:v'))
    const regeneration = f.api('POST', portrait.route)
    let result
    try {
      await hold.reached
      const during = await f.request('GET', portrait.route)
      assert.equal(during.status, 202, 'the read route reports the running regeneration as pending')
      assert.equal(during.body.data.pending, true)
      await rejectCover(f, portrait, { shotIndex: 2, shotVersion: version }, 409)
    } finally {
      hold.release()
      result = await regeneration
    }
    await assertGenerated(f, portrait, result, version)
    assertOneBatch(f, start, result.shots.length)
    assert.deepEqual(readData(f).videoMeta[portrait.id].cover, cover)
    await assertThumbnail(f, portrait, bytes)
    assert.deepEqual(fileTree(f.tempRoot, [portrait.dir]), before)
    await rejectCover(f, portrait, { shotIndex: 2, shotVersion: version }, 409)
  })

  await t.test('invalid identifiers, indices and versions reject without mutating any files', async () => {
    const valid = { shotIndex: 1, shotVersion: shotVersion(landscape) }
    for (const id of ['bad-id', 'bad.id', 'bad%20id', '..%2Foutside', '%E8%A7%86%E9%A2%91']) {
      await rejectCover(f, landscape, valid, 400, `/api/videos/${id}/cover`)
    }
    for (const body of [undefined, {}, [], { shotIndex: 1 }, { shotVersion: valid.shotVersion }]) {
      await rejectCover(f, landscape, body, 400)
    }
    for (const shotIndex of [0, -1, 37, 1.5, '1', true, null, [], {}]) {
      await rejectCover(f, landscape, { ...valid, shotIndex }, 400)
    }
    for (const version of [0, -1, 1.5, String(valid.shotVersion), true, null, [], {}]) {
      await rejectCover(f, landscape, { ...valid, shotVersion: version }, 400)
    }
    await rejectCover(f, landscape, undefined, 400, landscape.coverRoute,
      `{"shotIndex":1,"shotVersion":1e309}`)
    await rejectCover(f, landscape, undefined, 400, landscape.coverRoute,
      `{"shotIndex":1e309,"shotVersion":${valid.shotVersion}}`)
    await rejectCover(f, landscape, { ...valid, shotVersion: valid.shotVersion + 1 }, 409)
    await rejectCover(f, landscape, valid, 404, '/api/videos/unknown_cover_video/cover')
  })

  await t.test('missing screenshot metadata rejects an otherwise valid selection without mutation', async () => {
    const version = shotVersion(landscape)
    const savedMeta = `${landscape.metaPath}.saved`
    fs.renameSync(landscape.metaPath, savedMeta)
    try {
      await rejectCover(f, landscape, { shotIndex: 1, shotVersion: version }, 409)
    } finally {
      fs.renameSync(savedMeta, landscape.metaPath)
    }
  })

  await t.test('cached screenshots cannot select a cover for inactive or removed videos', async () => {
    const body = { shotIndex: 1, shotVersion: shotVersion(landscape) }
    await f.api('DELETE', '/api/scan-paths', { path: f.library })
    try {
      assert.equal((await f.api('GET', '/api/videos')).total, 0)
      await rejectCover(f, landscape, body, 404)
    } finally {
      await f.api('POST', '/api/scan-paths', { path: f.library })
    }
    const movedVideo = `${landscape.file}.removed`
    fs.renameSync(landscape.file, movedVideo)
    try {
      assert.equal((await f.api('GET', '/api/videos')).total, 1)
      await rejectCover(f, landscape, body, 404)
    } finally {
      fs.renameSync(movedVideo, landscape.file)
    }
  })

  await t.test('a missing manual JPEG falls back to the cached automatic thumbnail', async () => {
    const savedCover = `${landscape.coverPath}.saved`
    fs.renameSync(landscape.coverPath, savedCover)
    try {
      const before = fileTree(f.tempRoot)
      const start = f.spawnCalls.length
      await assertThumbnail(f, landscape, fs.readFileSync(landscape.thumbPath))
      assert.equal(f.spawnCalls.length, start)
      assert.deepEqual(fileTree(f.tempRoot), before)
    } finally {
      fs.renameSync(savedCover, landscape.coverPath)
    }
  })
})
