'use strict'

// Regression tests for the on-the-fly HLS transcoding ("transcode while
// playing"): a file no browser can decode (HEVC in the fixture) is transcoded
// into a growing HLS EVENT playlist, becomes a completed VOD cache, and an
// unwatched run is abandoned with its partial output discarded. Uses the real
// ffmpeg-static binary — no stubbing — to prove the produced segments and
// playlist are genuine HLS the browser could actually play.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const ts = projectRequire('typescript')
const express = projectRequire('express')
const ffmpegPath = projectRequire('ffmpeg-static')
const { spawnSync } = projectRequire('child_process')
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  fileName: sourcePath,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText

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
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = Object.create(process, { cwd: { value: () => tempRoot } })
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
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    port: server.address().port,
    async stop() {
      // Kill any running live transcode first: an ffmpeg child keeps file
      // handles open, which would wedge the fixture cleanup on Windows.
      if (typeof module.exports.__test.hlsStopAll === 'function') {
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
    request(method, route, { body, raw } = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
            }),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString('utf8'),
          }))
        })
        req.on('error', reject)
        req.setTimeout(60000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

// A real HEVC MP4: a codec most browsers cannot decode, in a container they
// otherwise understand — the exact case that used to end at the fallback panel.
// 30s long so a live transcode stays in flight long enough to observe it.
function makeHevcMp4(dir, name) {
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=30:size=320x180:rate=10',
    '-f', 'lavfi', '-i', 'sine=duration=30:frequency=440',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
    '-c:a', 'aac', '-shortest', '-movflags', '+faststart',
    '-f', 'mp4', out,
  ], { timeout: 120000 })
  assert.equal(result.status, 0, `ffmpeg could not generate the test HEVC MP4: ${result.stderr}`)
  return out
}

async function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hls-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  for (const name of files) {
    if (name.endsWith('.mp4')) fs.copyFileSync(makeHevcMp4(path.join(os.tmpdir()), 'seed.mp4'), path.join(dirA, name))
    else fs.writeFileSync(path.join(dirA, name), Buffer.alloc(2048, 7))
  }
  fs.rmSync(path.join(os.tmpdir(), 'seed.mp4'), { force: true })
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: dirA } })
  assert.equal(scan.status, 200, scan.text)
  const warm = await server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)
  return { root, server, dirA, dataDir: path.join(root, 'data') }
}

function segmentNames(manifestText) {
  return manifestText
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^seg[a-z0-9]+_\d{5}\.ts$/.test(line))
}

test('the first manifest request starts a live transcode and grows into a finished VOD', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  // The first fetch blocks until the first segment exists, so the manifest the
  // player sees is immediately playable.
  const first = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8`)
  assert.equal(first.status, 200, first.text)
  assert.match(first.headers['content-type'], /mpegurl/)
  assert.match(first.text, /^#EXTM3U/m)
  assert.match(first.text, /#EXT-X-PLAYLIST-TYPE:EVENT/, 'the growing playlist must be an EVENT playlist')
  assert.ok(!first.text.includes('#EXT-X-ENDLIST'), 'a running transcode must not claim completion')
  const runSegments = segmentNames(first.text)
  assert.ok(runSegments.length >= 1, 'the first manifest answer must already list the first finished segment')
  assert.equal(
    new Set(runSegments.map(name => name.match(/^seg([a-z0-9]+)_/)[1])).size,
    1,
    'all listed segments must come from one transcode run',
  )

  // The segment is real MPEG-TS on disk and served with the right type.
  const seg = await f.server.request('GET', `/video-stream/${id}/hls/${runSegments[0]}`)
  assert.equal(seg.status, 200, seg.text)
  assert.equal(seg.headers['content-type'], 'video/mp2t')
  assert.equal(seg.buffer.subarray(0, 1).toString('hex'), '47', 'an MPEG-TS segment starts with the 0x47 sync byte')

  // Status reflects the run, then the playlist completes into a VOD cache.
  let status
  let completed = null
  for (let i = 0; i < 120; i++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status`)).text).data
    if (status.done) { completed = status; break }
  }
  assert.ok(completed, `the transcode must finish (last status: ${JSON.stringify(status)})`)
  assert.equal(completed.error, undefined)

  const manifestPath = path.join(f.dataDir, 'hls', id, 'index.m3u8')
  const finalText = fs.readFileSync(manifestPath, 'utf8')
  assert.match(finalText, /#EXT-X-ENDLIST/, 'the finished playlist must end the event')
  assert.ok(segmentNames(finalText).length >= 1)

  // A later play gets the finished VOD directly.
  const again = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8`)
  assert.equal(again.status, 200)
  assert.ok(again.text.includes('#EXT-X-ENDLIST'))
})

test('a live transcode nobody watches is abandoned and its partial output discarded', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))
  f.server.state.hlsSetIdleMs(400)

  const first = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8`)
  assert.equal(first.status, 200, first.text)

  // With no further requests the idle clock runs out; a 0.6s clip may even
  // finish transcoding before that, so accept either outcome but require that
  // an unfinished run leaves nothing on disk.
  await new Promise(resolve => setTimeout(resolve, 2500))
  const status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status`)).text).data
  const dir = path.join(f.dataDir, 'hls', id)
  if (!status.done) {
    assert.match(status.error || '', /nobody was watching/)
    assert.ok(!fs.existsSync(dir), 'an abandoned run must not leave a partial directory')
    // The next play starts a fresh run cleanly.
    const restarted = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8`)
    assert.equal(restarted.status, 200, restarted.text)
    assert.ok(restarted.text.includes('#EXTM3U'))
  } else {
    assert.ok(fs.existsSync(dir), 'a finished run must persist as the VOD cache')
  }
})

test('the hls segment route rejects unknown names, traversal and missing videos', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  const traversal = await f.server.request('GET', '/video-stream/' + id + '/hls/..%2F..%2Findex.m3u8')
  assert.equal(traversal.status, 404, 'encoded traversal must not resolve')
  const junk = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8.bak`)
  assert.equal(junk.status, 404)
  const notTs = await f.server.request('GET', `/video-stream/${id}/hls/segabc_00000.mp4`)
  assert.equal(notTs.status, 404)

  const missing = await f.server.request('GET', '/video-stream/v_nonexistent/hls/index.m3u8')
  assert.equal(missing.status, 404, 'an unknown video must 404')
  const missingStatus = await f.server.request('GET', '/api/videos/v_nonexistent/hls-status')
  assert.equal(missingStatus.status, 404)
})

test('stale partial output from a crashed server is wiped before a fresh transcode', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  // Plant exactly what an abandoned run leaves: a directory whose EVENT
  // playlist has no ENDLIST.
  const staleDir = path.join(f.dataDir, 'hls', id)
  fs.mkdirSync(staleDir, { recursive: true })
  fs.writeFileSync(path.join(staleDir, 'segold_00000.ts'), Buffer.alloc(188, 0x47))
  fs.writeFileSync(path.join(staleDir, 'index.m3u8'), '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n')
  const oldProgress = path.join(staleDir, 'segold_00000.ts')

  const fresh = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8`)
  assert.equal(fresh.status, 200, fresh.text)
  assert.ok(!fs.existsSync(oldProgress), 'the stale run-token segment must have been wiped')
  assert.match(fresh.text, /^#EXTM3U/m)
})
