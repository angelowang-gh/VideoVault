'use strict'

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { promisify } = require('node:util')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const ts = projectRequire('typescript')
const express = projectRequire('express')
const ffmpegPath = projectRequire('ffmpeg-static')
const sourcePath = path.join(__dirname, 'index.ts')
// Compile the unchanged real entry point without importing its production listener.
const compiledServer = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  fileName: sourcePath,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText
const execFile = promisify(childProcess.execFile)
const duration = 3

async function startServer(tempRoot) {
  let capturedApp
  const spawnCalls = []
  const running = new Set()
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
      spawnCalls.push([...args])
      const proc = childProcess.spawn(command, args, { ...options, timeout: 30000 })
      const closed = new Promise(resolve => proc.once('close', resolve))
      running.add(closed)
      closed.then(() => running.delete(closed))
      return proc
    },
  }
  const isolatedProcess = Object.create(process, { cwd: { value: () => tempRoot } })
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
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')

  const server = http.createServer(capturedApp)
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
    spawnCalls,
    async stop() {
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })
      }
      // Let any in-flight generation finish before removing its temporary cwd.
      while (running.size) await Promise.all([...running])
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
        req.setTimeout(120000, () => req.destroy(new Error(`${method} ${route} timed out`)))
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
    video.dir = path.join(tempRoot, 'data', 'shots', video.id)
    video.metaPath = path.join(video.dir, 'meta.json')
  }
  return { ...server, api, videos }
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
  assert.equal(result.shots.length, 36, 'all 36 screenshots must be returned')
  assert.ok(Number.isFinite(result.version) && result.version > previousVersion, 'new generation version')
  const meta = JSON.parse(fs.readFileSync(video.metaPath, 'utf8'))
  assert.equal(meta.width, 1280, 'persist the cache width')
  assert.equal(meta.generatedAt, result.version, 'API version matches persisted metadata')
  assert.deepEqual(meta.times, result.shots.map(shot => shot.time))
  assert.deepEqual(fs.readdirSync(video.dir).sort(),
    [...Array.from({ length: 36 }, (_, i) => `${i + 1}.jpg`), 'meta.json'].sort(),
    'complete generation, without leftover temporary files')
  for (const [i, shot] of result.shots.entries()) {
    assert.equal(shot.url, `/api/shots/${video.id}/${i + 1}`, 'numeric rather than lexical index order')
    assert.ok(Number.isFinite(shot.time) && shot.time >= 0.5 && shot.time <= duration - 0.5,
      'timestamp lies inside the short source video')
    if (i) assert.ok(shot.time >= result.shots[i - 1].time, 'timestamps are ascending')
    const response = await f.request('GET', shot.url)
    assert.equal(response.status, 200, shot.url)
    assert.match(response.headers['content-type'], /^image\/jpeg\b/)
    const size = jpegSize(response.body)
    assert.equal(size.width, 1280, `shot ${i + 1} has real 1280px JPEG width`)
    if (i === 0) {
      assert.equal(size.height, video.shotHeight, 'preserve landscape/portrait aspect ratio with even rounding')
      assert.ok(Math.abs(size.height - size.width * video.height / video.width) <= 1)
    }
  }
  assert.ok(result.shots[35].time > result.shots[0].time, 'sample more than one point in time')
}

function assertOneBatch(f, start) {
  const calls = f.spawnCalls.slice(start)
  assert.equal(calls.filter(args => args.includes('-frames:v')).length, 36,
    'exactly one real extraction per screenshot; no redundant generation')
}

test('isolated screenshot API regression (real FFmpeg)', { timeout: 240000 }, async t => {
  const f = await fixture(t)
  const { landscape, portrait } = f.videos

  // Use the current width to test the count guard independently.
  await t.test('GET rebuilds a 20-shot cache into 36 ordered 1280px landscape JPEGs', async () => {
    const legacy = seedCache(landscape, 20, 1280)
    const start = f.spawnCalls.length
    const result = await f.api('GET', landscape.route)
    await assertGenerated(f, landscape, result, legacy.generatedAt)
    assertOneBatch(f, start)
  })

  await t.test('GET rebuilds a 36-shot 480px cache and preserves portrait aspect ratio', async () => {
    const legacy = seedCache(portrait, 36, 480)
    const start = f.spawnCalls.length
    const result = await f.api('GET', portrait.route)
    await assertGenerated(f, portrait, result, legacy.generatedAt)
    assertOneBatch(f, start)
  })

  await t.test('GET reuses valid caches without changing versions, files or invoking FFmpeg', async () => {
    for (const video of [landscape, portrait]) {
      const before = diskState(video)
      const meta = JSON.parse(fs.readFileSync(video.metaPath, 'utf8'))
      const start = f.spawnCalls.length
      const first = await f.api('GET', video.route)
      const second = await f.api('GET', video.route)
      assert.equal(first.shots.length, 36)
      assert.equal(first.version, meta.generatedAt)
      assert.deepEqual(first.shots.map(shot => shot.time), meta.times)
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
    assertOneBatch(f, start)
    const afterGeneration = f.spawnCalls.length
    assert.deepEqual(await f.api('GET', landscape.route), result, 'GET returns the new cached generation')
    assert.equal(f.spawnCalls.length, afterGeneration)
  })

  await t.test('image index 36 is valid but 37 is rejected even if its JPEG exists', async () => {
    const extraFile = path.join(landscape.dir, '37.jpg')
    const lastFile = path.join(landscape.dir, '36.jpg')
    fs.copyFileSync(lastFile, extraFile)
    try {
      const before = diskState(landscape)
      const start = f.spawnCalls.length
      const last = await f.request('GET', `/api/shots/${landscape.id}/36`)
      assert.equal(last.status, 200)
      assert.match(last.headers['content-type'], /^image\/jpeg\b/)
      assert.deepEqual(last.body, fs.readFileSync(lastFile))
      assert.equal(jpegSize(last.body).width, 1280)
      const invalid = await f.request('GET', `/api/shots/${landscape.id}/37`)
      assert.equal(invalid.status, 400)
      assert.deepEqual(invalid.body, { success: false, error: 'Invalid shot index' })
      assert.equal(f.spawnCalls.length, start)
      assert.deepEqual(diskState(landscape), before)
    } finally {
      fs.rmSync(extraFile, { force: true })
    }
  })
})
