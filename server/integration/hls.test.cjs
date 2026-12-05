'use strict'

// Regression tests for the on-the-fly HLS transcoding ("transcode while
// playing"): a file no browser can decode (HEVC in the fixture) is transcoded
// into a growing HLS EVENT playlist, becomes a completed VOD cache, and an
// unwatched run is abandoned with its partial output discarded. Uses the real
// ffmpeg-static binary — no stubbing — to prove the produced segments and
// playlist are genuine HLS the browser could actually play.

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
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
  // Seed the encoder probe as settled: without it every fresh fixture pays the
  // background hardware-probe storm (up to 4×10s of competing ffmpeg spawns)
  // inside the same 30s window these tests use for the first segment.
  if (typeof module.exports.__test.encoderProbeTest?.seed === 'function') {
    module.exports.__test.encoderProbeTest.seed(['libx264'])
  }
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
// `extra` appends encoder options (the fingerprint tests add a title).
function makeHevcMp4(dir, name, size = '1280x720', extra = []) {
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    // 720p by default so the source-aware ladder keeps two distinct rungs
    // (1280x720 and 854x480); a tiny clip would legitimately collapse to one.
    '-f', 'lavfi', '-i', `testsrc=duration=30:size=${size}:rate=10`,
    '-f', 'lavfi', '-i', 'sine=duration=30:frequency=440',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
    '-c:a', 'aac', '-shortest', '-movflags', '+faststart',
    ...extra,
    '-f', 'mp4', out,
  ], { timeout: 120000 })
  assert.equal(result.status, 0, `ffmpeg could not generate the test HEVC MP4: ${result.stderr}`)
  return out
}

// Same HEVC source with two audio tracks, so the audio-selector tier can be
// observed: `-map 0:a:1` must read a different stream than the default.
function makeHevcMp4MultiAudio(dir, name) {
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=30:size=1280x720:rate=10',
    '-f', 'lavfi', '-i', 'sine=duration=30:frequency=440',
    '-f', 'lavfi', '-i', 'sine=duration=30:frequency=880',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
    '-c:a', 'aac',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=jpn',
    '-shortest', '-movflags', '+faststart',
    '-f', 'mp4', out,
  ], { timeout: 120000 })
  assert.equal(result.status, 0, `ffmpeg could not generate the dual-audio HEVC MP4: ${result.stderr}`)
  return out
}

// HEVC source with a real mov_text subtitle stream, so the embedded-subtitle
// extraction path (`-map 0:s:<n>` → WebVTT) runs end to end.
function makeHevcMp4WithSubtitles(dir, name) {
  const srt = path.join(dir, `sub-${Math.random().toString(36).slice(2)}.srt`)
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:03,000\nEmbedded line\n')
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=30:size=320x180:rate=10',
    '-f', 'lavfi', '-i', 'sine=duration=30:frequency=440',
    '-i', srt,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
    '-c:a', 'aac', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng',
    '-t', '30', '-movflags', '+faststart',
    '-f', 'mp4', out,
  ], { timeout: 120000 })
  fs.rmSync(srt, { force: true })
  assert.equal(result.status, 0, `ffmpeg could not generate the subtitle HEVC MP4: ${result.stderr}`)
  return out
}

// A plain H.264 MP4: the codec every browser plays on its own, so it never
// needs a live transcode (and must never be prewarmed).
function makeH264Mp4(dir, name, size = '1280x720') {
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=5:size=${size}:rate=10`,
    '-f', 'lavfi', '-i', 'sine=duration=5:frequency=440',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', '-movflags', '+faststart',
    '-f', 'mp4', out,
  ], { timeout: 120000 })
  assert.equal(result.status, 0, `ffmpeg could not generate the test H.264 MP4: ${result.stderr}`)
  return out
}

async function fixture(t, files, { dualAudio = false, embeddedSubtitles = false, native = false, size = '1280x720', extra = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hls-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const make = native
    ? makeH264Mp4
    : embeddedSubtitles ? makeHevcMp4WithSubtitles : dualAudio ? makeHevcMp4MultiAudio : makeHevcMp4
  for (const name of files) {
    if (name.endsWith('.mp4')) {
      const seedName = `seed-${Math.random().toString(36).slice(2)}.mp4`
      make(os.tmpdir(), seedName, size, extra)
      fs.copyFileSync(path.join(os.tmpdir(), seedName), path.join(dirA, name))
      fs.rmSync(path.join(os.tmpdir(), seedName), { force: true })
    } else fs.writeFileSync(path.join(dirA, name), Buffer.alloc(2048, 7))
  }
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: dirA } })
  assert.equal(scan.status, 200, scan.text)
  const warm = await server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)
  const f = {
    root,
    server,
    dirA,
    dataDir: path.join(root, 'data'),
    // A cold restart: the in-memory HLS state is gone, the data directory is
    // not. Tests use this to prove what a cache survives.
    async restart() {
      await server.stop()
      server = await startServer(root)
      f.server = server
    },
  }
  return f
}

function segmentNames(manifestText) {
  return manifestText
    .split('\n')
    .map(line => line.trim().replace(/\?.*$/, ''))
    .filter(line => /^seg[a-z0-9]+_\d{5}\.ts$/.test(line))
}

// The video rungs a master advertises, in order. Each STREAM-INF is followed by
// its playlist URI on the next line.
function masterVariants(masterText) {
  const lines = masterText.split('\n').map(line => line.trim())
  const variants = []
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith('#EXT-X-STREAM-INF:')) continue
    const uri = lines.slice(index + 1).find(line => line && !line.startsWith('#'))
    const match = uri?.match(/^(v\d+)\//)
    if (match) variants.push(match[1])
  }
  return variants
}

// The rung budget a software transcode gets. It decides how many quality
// tiers the ladder encodes — and therefore the CPU bill of a live transcode.
async function setSoftwareRungs(server, rungs) {
  const put = await server.request('PUT', '/api/videos/convert-settings', {
    body: { encoder: 'auto', quality: 19, softwareRungs: rungs },
  })
  assert.equal(put.status, 200, put.text)
  return put
}

async function waitForHlsDone(server, videoId) {
  let status = null
  for (let i = 0; i < 240; i++) {
    status = JSON.parse((await server.request('GET', `/api/videos/${videoId}/hls-status`)).text).data
    if (status.done) return status
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.fail(`the ladder never finished (last status: ${JSON.stringify(status)})`)
}

test('the master request starts a live ladder and grows into a finished VOD', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  // The first fetch blocks until the highest tier has a finished segment, so
  // the master the player sees is immediately playable.
  const master = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(master.status, 200, master.text)
  assert.match(master.headers['content-type'], /mpegurl/)
  assert.match(master.text, /^#EXTM3U/m)
  // One STREAM-INF per rung the ladder actually encodes. The software budget
  // defaults to a single rung: one realtime libx264 encode is what a
  // low-power NAS sustains, and the extra rungs are exactly what used to
  // push it behind real time.
  assert.equal(
    masterVariants(master.text).length,
    1,
    'the software default encodes a single rung',
  )
  assert.match(master.text, /RESOLUTION=\d+x\d+/)
  assert.match(master.text, /BANDWIDTH=\d+/)
  assert.ok(!master.text.includes('\\'), 'variant URIs must use URL separators on every platform')

  const media = await f.server.request('GET', `/video-stream/${id}/hls/v0/index.m3u8`)
  assert.equal(media.status, 200, media.text)
  // A software transcode answers with a growing EVENT playlist; a hardware
  // one (QSV) can finish the whole source before the first answer — accept
  // both, as long as the answer is not an empty phantom playlist.
  if (!media.text.includes('#EXT-X-ENDLIST')) {
    assert.match(media.text, /#EXT-X-PLAYLIST-TYPE:EVENT/, 'the growing playlist must be an EVENT playlist')
  }
  const runSegments = segmentNames(media.text)
  assert.ok(runSegments.length >= 1, 'the first manifest answer must already list the first finished segment')
  assert.equal(
    new Set(runSegments.map(name => name.match(/^seg([a-z0-9]+)_/)[1])).size,
    1,
    'all listed segments must come from one transcode run',
  )

  // The cast token has to reach every URI: a TV resolves playlists and segments
  // itself, so a query on the master alone would 401 on the next hop.
  const tokenedMaster = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8?token=abc123`)
  assert.equal(tokenedMaster.status, 200)
  assert.match(tokenedMaster.text, /v0\/index\.m3u8\?token=abc123/)
  // Audio renditions follow the video tiers in ffmpeg's numbering; the exact
  // index is read from the master rather than assumed, so the test does not
  // pin which slot a given ladder shape assigns.
  const audioRendition = tokenedMaster.text.match(/#EXT-X-MEDIA:TYPE=AUDIO[^\n]*URI="(v\d+)\/index\.m3u8\?token=abc123"/)?.[1]
  assert.ok(audioRendition, 'the audio rendition must carry the cast token too')
  const tokenedRendition = await f.server.request('GET', `/video-stream/${id}/hls/${audioRendition}/index.m3u8?token=abc123`)
  assert.equal(tokenedRendition.status, 200, tokenedRendition.text)
  assert.match(tokenedRendition.text, /seg[a-z0-9]+_\d{5}\.ts\?token=abc123/)
  const tokenedVariant = await f.server.request('GET', `/video-stream/${id}/hls/v0/index.m3u8?token=abc123`)
  assert.equal(tokenedVariant.status, 200)
  assert.match(tokenedVariant.text, new RegExp(`${runSegments[0]}\\?token=abc123`))

  // The segment is real MPEG-TS on disk and served with the right type.
  const seg = await f.server.request('GET', `/video-stream/${id}/hls/v0/${runSegments[0]}`)
  assert.equal(seg.status, 200, seg.text)
  assert.equal(seg.headers['content-type'], 'video/mp2t')
  assert.equal(seg.buffer.subarray(0, 1).toString('hex'), '47', 'an MPEG-TS segment starts with the 0x47 sync byte')

  // Status reflects the run, then the ladder completes into a VOD cache.
  let status
  let completed = null
  for (let i = 0; i < 120; i++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status`)).text).data
    if (status.done) { completed = status; break }
  }
  assert.ok(completed, `the transcode must finish (last status: ${JSON.stringify(status)})`)
  assert.equal(completed.error, undefined)

  // Every encoded tier finishes with ENDLIST in the same run.
  for (const variant of masterVariants(master.text)) {
    const text = fs.readFileSync(path.join(f.dataDir, 'hls', id, variant, 'index.m3u8'), 'utf8')
    assert.match(text, /#EXT-X-ENDLIST/, `${variant} must finish with the same run`)
  }

  // A later play gets the finished VOD directly.
  const again = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(again.status, 200)
  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/v0/index.m3u8`)).status, 200)
})

test('the software quality budget decides how many rungs the ladder encodes', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  // The default is one rung: the CPU-friendly answer for a machine that has
  // to encode in realtime.
  const first = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(first.status, 200, first.text)
  assert.equal(masterVariants(first.text).length, 1, 'the software default encodes a single rung')
  await waitForHlsDone(f.server, id)

  // Raising the budget buys adaptive bitrate back. The ladder's shape is part
  // of the cache identity, so the old cache is rebuilt instead of served.
  await setSoftwareRungs(f.server, 3)

  const second = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(second.status, 200, second.text)
  assert.equal(masterVariants(second.text).length, 2, 'a 720p source keeps two distinct rungs')
  const stamp = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'hls', id, 'source.json'), 'utf8'))
  assert.equal(stamp.softwareRungs, 3, 'the cache identity records the rung budget')
})

test('replacing the source file in place invalidates the finished ladder', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const srcPath = path.join(f.dirA, 'clip.mp4')
  const id = generateVideoId(srcPath)
  const dir = path.join(f.dataDir, 'hls', id)

  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)).status, 200)
  await waitForHlsDone(f.server, id)
  const stampBefore = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8'))
  assert.equal(stampBefore.size, fs.statSync(srcPath).size, 'the stamp records the source size')
  const previousSegments = fs.readdirSync(path.join(dir, 'v0')).filter(name => name.endsWith('.ts'))
  assert.ok(previousSegments.length > 0)

  // Same path, same id, different bytes: exactly the case a path-hash id
  // cannot detect on its own.
  fs.appendFileSync(srcPath, Buffer.from([0]))

  const replaced = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(replaced.status, 200, replaced.text)
  const stampAfter = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8'))
  assert.equal(stampAfter.size, stampBefore.size + 1, 'the stamp follows the replacement')
  assert.notEqual(stampAfter.mtimeMs, stampBefore.mtimeMs)
  for (const name of previousSegments) {
    assert.ok(!fs.existsSync(path.join(dir, 'v0', name)), 'segments of the replaced video must not be served')
  }

  // The replacement is transcoded into a fresh, complete VOD.
  const done = await waitForHlsDone(f.server, id)
  assert.equal(done.error, undefined)
  assert.match(fs.readFileSync(path.join(dir, 'v0', 'index.m3u8'), 'utf8'), /#EXT-X-ENDLIST/)
})

// The two tests below need a replacement with the same size AND the same
// timestamps as the original — what robocopy, rsync -t, cp -p and `touch -r`
// all produce. Two encodes of one source that differ only in a metadata
// string of equal length are different files of identical size, and both are
// videos ffmpeg reads. With +faststart the title sits in the moov box near
// the head of the file, inside the sampled span.
const TITLE_A = ['-metadata', 'title=aaaa']
const TITLE_B = ['-metadata', 'title=bbbb']

test('a replacement that keeps the size and the timestamps is still detected', async t => {
  const f = await fixture(t, ['clip.mp4'], { extra: TITLE_A })
  const srcPath = path.join(f.dirA, 'clip.mp4')
  const id = generateVideoId(srcPath)
  const dir = path.join(f.dataDir, 'hls', id)

  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)).status, 200)
  await waitForHlsDone(f.server, id)
  const stampBefore = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8'))
  assert.equal(stampBefore.version, 4)
  assert.match(stampBefore.sample, /^[0-9a-f]{64}$/, 'the stamp carries the content sample')
  const previousSegments = fs.readdirSync(path.join(dir, 'v0')).filter(name => name.endsWith('.ts'))
  assert.ok(previousSegments.length > 0)

  const before = fs.statSync(srcPath)
  const replacement = makeHevcMp4(os.tmpdir(), `replacement-${process.pid}.mp4`, '1280x720', TITLE_B)
  assert.equal(fs.statSync(replacement).size, before.size, 'the replacement is the same size as the original')
  fs.copyFileSync(replacement, srcPath)
  fs.rmSync(replacement, { force: true })
  fs.utimesSync(srcPath, before.atimeMs / 1000, before.mtimeMs / 1000)
  const after = fs.statSync(srcPath)
  assert.equal(after.size, before.size)
  assert.equal(Math.round(after.mtimeMs), Math.round(before.mtimeMs), 'the timestamps are the ones the stamp holds')

  const replaced = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(replaced.status, 200, replaced.text)
  const stampAfter = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8'))
  assert.equal(stampAfter.size, stampBefore.size)
  assert.equal(stampAfter.mtimeMs, stampBefore.mtimeMs, 'size and mtime alone would have matched')
  assert.notEqual(stampAfter.sample, stampBefore.sample, 'the content sample is what tells the files apart')
  for (const name of previousSegments) {
    assert.ok(!fs.existsSync(path.join(dir, 'v0', name)), 'segments of the replaced video must not be served')
  }
  const done = await waitForHlsDone(f.server, id)
  assert.equal(done.error, undefined)
  assert.match(fs.readFileSync(path.join(dir, 'v0', 'index.m3u8'), 'utf8'), /#EXT-X-ENDLIST/)
})

test('an identical copy that keeps the timestamps still reuses the ladder', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const srcPath = path.join(f.dirA, 'clip.mp4')
  const id = generateVideoId(srcPath)
  const dir = path.join(f.dataDir, 'hls', id)

  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)).status, 200)
  await waitForHlsDone(f.server, id)
  const stampPath = path.join(dir, 'source.json')
  const stampBefore = fs.readFileSync(stampPath, 'utf8')
  const stampWritten = fs.statSync(stampPath).mtimeMs
  const segments = fs.readdirSync(path.join(dir, 'v0')).filter(name => name.endsWith('.ts')).sort()

  // The same bytes written back over the file — a restore from a backup that
  // kept the timestamps — is not a replacement.
  const before = fs.statSync(srcPath)
  const copy = `${srcPath}.copy`
  fs.copyFileSync(srcPath, copy)
  fs.copyFileSync(copy, srcPath)
  fs.rmSync(copy, { force: true })
  fs.utimesSync(srcPath, before.atimeMs / 1000, before.mtimeMs / 1000)

  const again = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(again.status, 200, again.text)
  assert.equal(fs.readFileSync(stampPath, 'utf8'), stampBefore, 'the stamp is unchanged: nothing was re-transcoded')
  assert.equal(fs.statSync(stampPath).mtimeMs, stampWritten)
  assert.deepEqual(fs.readdirSync(path.join(dir, 'v0')).filter(name => name.endsWith('.ts')).sort(), segments)
})

test('changing the transcode settings invalidates the finished ladder', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))
  const dir = path.join(f.dataDir, 'hls', id)

  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)).status, 200)
  await waitForHlsDone(f.server, id)
  const stampBefore = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8'))
  const previousSegments = fs.readdirSync(path.join(dir, 'v0')).filter(name => name.endsWith('.ts'))

  const put = await f.server.request('PUT', '/api/videos/convert-settings', {
    body: { encoder: 'libx264', quality: 26 },
  })
  assert.equal(put.status, 200, put.text)

  const rebuilt = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(rebuilt.status, 200, rebuilt.text)
  const stampAfter = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8'))
  assert.equal(stampAfter.encoder, 'libx264')
  assert.equal(stampAfter.quality, 26)
  assert.notDeepEqual(stampAfter, stampBefore)
  for (const name of previousSegments) {
    assert.ok(!fs.existsSync(path.join(dir, 'v0', name)), 'segments encoded with the old settings must be discarded')
  }

  const done = await waitForHlsDone(f.server, id)
  assert.equal(done.error, undefined)
})

test('a live transcode nobody watches is abandoned and its partial output discarded', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))
  f.server.state.hlsSetIdleMs(400)

  const first = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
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
    const restarted = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
    assert.equal(restarted.status, 200, restarted.text)
    assert.ok(restarted.text.includes('#EXTM3U'))
  } else {
    assert.ok(fs.existsSync(dir), 'a finished run must persist as the VOD cache')
  }
})

test('the hls segment route rejects unknown names, traversal and missing videos', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  const traversal = await f.server.request('GET', '/video-stream/' + id + '/hls/v0/..%2F..%2Findex.m3u8')
  assert.equal(traversal.status, 404, 'encoded traversal must not resolve')
  const junk = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8.bak`)
  assert.equal(junk.status, 404)
  const notTs = await f.server.request('GET', `/video-stream/${id}/hls/v0/segabc_00000.mp4`)
  assert.equal(notTs.status, 404)
  const badVariant = await f.server.request('GET', `/video-stream/${id}/hls/v9/segabc_00000.ts`)
  assert.equal(badVariant.status, 404, 'a variant index beyond the ladder is not a directory')

  const missing = await f.server.request('GET', '/video-stream/v_nonexistent/hls/master.m3u8')
  assert.equal(missing.status, 404, 'an unknown video must 404')
  const missingStatus = await f.server.request('GET', '/api/videos/v_nonexistent/hls-status')
  assert.equal(missingStatus.status, 404)
})

test('stale partial output from a crashed server is wiped before a fresh transcode', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  // Plant exactly what an abandoned ladder run leaves: variant playlists
  // without ENDLIST and an unreferenced run-token segment.
  const staleDir = path.join(f.dataDir, 'hls', id)
  fs.mkdirSync(path.join(staleDir, 'v0'), { recursive: true })
  fs.writeFileSync(path.join(staleDir, 'v0', 'segold_00000.ts'), Buffer.alloc(188, 0x47))
  fs.writeFileSync(path.join(staleDir, 'v0', 'index.m3u8'), '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n')
  fs.writeFileSync(path.join(staleDir, 'master.m3u8'), '#EXTM3U\n')

  const fresh = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(fresh.status, 200, fresh.text)
  assert.ok(!fs.existsSync(path.join(staleDir, 'v0', 'segold_00000.ts')), 'the stale run-token segment must have been wiped')
  assert.match(fresh.text, /^#EXTM3U/m)
})

test('every tier shares one segment timeline, so a level switch needs no reload', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))
  // Two tiers need a budget of two: the software default is a single rung.
  await setSoftwareRungs(f.server, 2)

  const master = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(master.status, 200, master.text)
  assert.deepEqual(masterVariants(master.text), ['v0', 'v1'], 'a 720p source keeps two distinct rungs')

  // Playlists grow while ffmpeg works, so compare them only once the run has
  // finished; aligned timelines are what make a mid-playback level switch safe.
  let ladderStatus = null
  for (let i = 0; i < 240; i++) {
    ladderStatus = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status`)).text).data
    if (ladderStatus.done) break
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.equal(ladderStatus?.done, true, 'the ladder must finish before its timelines are compared')

  const playlists = {}
  for (const variant of ['v0', 'v1']) {
    const media = await f.server.request('GET', `/video-stream/${id}/hls/${variant}/index.m3u8`)
    assert.equal(media.status, 200, media.text)
    playlists[variant] = segmentNames(media.text)
  }
  // Identical names (same run token, same indices) is exactly what lets hls.js
  // switch levels at the current playback position.
  assert.deepEqual(playlists.v1, playlists.v0, 'v1 must mirror the top tier timeline')
  assert.ok(playlists.v0.length >= 1)

  // A variant segment is served from its own subdirectory.
  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/v1/${playlists.v0[0]}`)).status, 200)
  // Audio-track selection still resolves to the ladder sibling directory.
  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/v1/${playlists.v0[0]}?a=0`)).status, 200)

  // The status endpoint ignores the legacy ?q= selector: one ladder per video.
  const status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status?q=720`)).text).data
  assert.ok(status.running || status.done, 'status tracks the ladder whichever tier an older client asks about')
})

test('the prewarm starts the transcode before any viewer asks for it', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  // The fixture is HEVC: a browser cannot play it, so the head start is
  // exactly what the player asks for when it opens the file.
  const prewarmed = JSON.parse((await f.server.request('POST', `/api/videos/${id}/hls-prewarm?codec=hevc`)).text).data
  assert.equal(prewarmed.started, true, 'the prewarm starts the ladder')
  assert.equal(prewarmed.reason, 'started')

  // A second request finds the run already in flight instead of starting
  // another one — the prewarm and the viewer share a single job.
  const again = JSON.parse((await f.server.request('POST', `/api/videos/${id}/hls-prewarm?codec=hevc`)).text).data
  assert.equal(again.started, false)
  assert.equal(again.reason, 'running')

  // The viewer joins that run: one ladder directory, one transcode.
  const master = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(master.status, 200, master.text)
  const dirs = fs.readdirSync(path.join(f.dataDir, 'hls')).filter(name => name.startsWith(id))
  assert.deepEqual(dirs, [id], 'the prewarm and the viewer share one ladder')
})

test('the prewarm leaves browser-native files alone', async t => {
  const f = await fixture(t, ['native.mp4'], { native: true })
  const id = generateVideoId(path.join(f.dirA, 'native.mp4'))

  const result = JSON.parse((await f.server.request('POST', `/api/videos/${id}/hls-prewarm?codec=h264`)).text).data
  assert.equal(result.started, false)
  assert.equal(result.reason, 'native', 'a file the browser plays must not be transcoded ahead of time')
  assert.ok(
    !fs.existsSync(path.join(f.dataDir, 'hls', id)),
    'a declined prewarm must not leave a ladder directory behind',
  )

  // An unknown video is a plain 404, not a started job.
  const missing = await f.server.request('POST', '/api/videos/v_nonexistent/hls-prewarm?codec=hevc')
  assert.equal(missing.status, 404)
})

test('the prewarm and the viewer share one segment timeline', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  assert.equal((await f.server.request('POST', `/api/videos/${id}/hls-prewarm?codec=hevc`)).status, 200)
  const master = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(master.status, 200, master.text)

  // The viewer's master must describe the run the prewarm started — same
  // segment token, so the player can join the segments already on disk.
  const media = await f.server.request('GET', `/video-stream/${id}/hls/v0/index.m3u8`)
  assert.equal(media.status, 200, media.text)
  assert.ok(segmentNames(media.text).length >= 1, 'the prewarmed run must have written segments')
})

test('a prewarm nobody joins expires on its own clock', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))
  f.server.state.hlsSetPrewarmIdleMs(400)

  const prewarmed = JSON.parse((await f.server.request('POST', `/api/videos/${id}/hls-prewarm?codec=hevc`)).text).data
  assert.equal(prewarmed.started, true)

  // Nobody joins: the head start runs out of patience on its own clock. A
  // short clip may finish before that, so accept either outcome — but an
  // abandoned run must report no success and must not leave a partial
  // directory behind (the final state can lag the kill by a moment, so poll).
  let status = null
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status`)).text).data
    if (status.done || status.error) break
  }
  const dir = path.join(f.dataDir, 'hls', id)
  if (status?.done) {
    assert.ok(fs.existsSync(dir), 'a prewarm that finished in time persists as the VOD cache')
  } else {
    assert.ok(!fs.existsSync(dir), 'an expired prewarm must not leave a partial directory')
  }
})

test('two viewers share one ladder job instead of starting a second transcode', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  const [first, second] = await Promise.all([
    f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`),
    f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`),
  ])
  assert.equal(first.status, 200, first.text)
  assert.equal(second.status, 200, second.text)

  // One directory, one run: the second request joined the first job.
  const dirs = fs.readdirSync(path.join(f.dataDir, 'hls')).filter(name => name.startsWith(id))
  assert.deepEqual(dirs, [id], 'no per-tier sibling directory may be created any more')
})

test('one run publishes every audio rendition over shared video segments', async t => {
  const f = await fixture(t, ['multi.mp4'], { dualAudio: true })
  const id = generateVideoId(path.join(f.dirA, 'multi.mp4'))

  // Discovery feeds the player's audio menu: both streams, in container order.
  const tracks = JSON.parse((await f.server.request('GET', `/api/videos/${id}/tracks`)).text).data
  assert.equal(tracks.audio.length, 2)
  assert.equal(tracks.audio[0].language, 'en')
  assert.equal(tracks.audio[1].language, 'ja')

  // A single master carries both audio renditions. The `?a=1` selector from the
  // previous release is accepted but must not start a second ladder anywhere.
  const master = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8?a=1`)
  assert.equal(master.status, 200, master.text)
  const renditions = [...master.text.matchAll(/#EXT-X-MEDIA:TYPE=AUDIO[^\n]*URI="(v\d+)\/index\.m3u8"/g)].map(m => m[1])
  assert.equal(renditions.length, 2, 'the master must name one rendition per source audio stream')
  // The renditions are separate outputs from the video tiers, never the tiers
  // themselves: a source's video segments must not be one of these playlists.
  const videoTiers = masterVariants(master.text)
  for (const rendition of renditions) assert.ok(!videoTiers.includes(rendition), 'audio renditions are not video tiers')
  assert.match(master.text, /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*LANGUAGE="en(g)?"/)
  assert.match(master.text, /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*LANGUAGE="jpn?"/)
  assert.deepEqual(
    fs.readdirSync(path.join(f.dataDir, 'hls')).filter(name => name.startsWith(id)),
    [id],
    'the ladder lives in one directory; a per-audio directory is not created any more',
  )

  // Video tiers contain video only now — the bytes are shared by every track,
  // so the first rendition must not be a duplicate of the second.
  const video = await f.server.request('GET', `/video-stream/${id}/hls/v0/index.m3u8`)
  assert.equal(video.status, 200, video.text)
  const videoSegments = segmentNames(video.text)
  assert.ok(videoSegments.length >= 1, 'the shared ladder lists real video segments')

  // Each rendition has its own playlist (a separate audio encode) but references
  // the same segment timeline length as the video, which is what keeps hls.js
  // in sync when the viewer switches tracks mid-stream.
  const audioSegments = []
  for (const rendition of renditions) {
    const media = await f.server.request('GET', `/video-stream/${id}/hls/${rendition}/index.m3u8`)
    assert.equal(media.status, 200, media.text)
    const names = segmentNames(media.text)
    assert.ok(names.length >= 1, `rendition ${rendition} must list audio segments`)
    audioSegments.push(names)
  }
  assert.deepEqual(audioSegments[0], audioSegments[1], 'both audio renditions share one segment timeline')

  // Switching audio must not touch the video bytes: hash the video segments,
  // ask for the alternate audio master (the old reload path), and compare.
  // A re-encode would rewrite the playlist and every segment; this pins the
  // promise that a track switch is a rendition switch, not a new ladder.
  const hashSegments = () => {
    // The playlists grow while ffmpeg works, so only compare a finished run.
    const current = segmentNames(fs.readFileSync(path.join(f.dataDir, 'hls', id, 'v0', 'index.m3u8'), 'utf8'))
    return current.map(name =>
      crypto.createHash('sha256').update(fs.readFileSync(path.join(f.dataDir, 'hls', id, 'v0', name))).digest('hex'))
  }
  const before = hashSegments()
  assert.equal((await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8?a=1`)).status, 200)
  assert.deepEqual(hashSegments(), before, 'selecting another audio track must not regenerate the video segments')

  const status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status?a=1`)).text).data
  assert.ok(status.running || status.done, 'the status follows the one shared job')
  const fallback = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status?a=bogus`)).text).data
  assert.ok(
    fallback.running || fallback.done || fallback.percent === 0,
    'an invalid audio selector is accepted and ignored',
  )
})

test('a finished multi-audio ladder survives a restart without re-transcoding', async t => {
  const f = await fixture(t, ['multi.mp4'], { dualAudio: true })
  const id = generateVideoId(path.join(f.dirA, 'multi.mp4'))

  const first = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(first.status, 200, first.text)
  await waitForHlsDone(f.server, id)
  const playlist = () => fs.readFileSync(path.join(f.dataDir, 'hls', id, 'v0', 'index.m3u8'), 'utf8')
  const before = segmentNames(playlist())
  assert.ok(before.length >= 1, 'the finished ladder lists segments')

  // The in-memory audio-track count is gone after a restart. The fingerprint on
  // disk is the only record of how many renditions the ladder carries; a fresh
  // process must validate against it instead of assuming a single track, or it
  // wipes and re-encodes every multi-audio ladder on every boot.
  await f.restart()

  const master = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(master.status, 200, master.text)
  const after = segmentNames(playlist())
  assert.deepEqual(after, before, 'the cached shared ladder must be served after a restart, not rebuilt')
})
test('sidecar subtitles are discovered and converted to WebVTT on demand', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))
  fs.writeFileSync(path.join(f.dirA, 'clip.en.srt'), '1\n00:00:01,000 --> 00:00:03,000\nHello sidecar\n')

  const tracks = JSON.parse((await f.server.request('GET', `/api/videos/${id}/tracks`)).text).data
  const sidecar = tracks.subtitles.find(track => track.source === 'sidecar')
  assert.ok(sidecar, 'the .en.srt next to the video must be listed')
  assert.equal(sidecar.label, 'English')
  assert.equal(sidecar.language, 'en')

  const vtt = await f.server.request('GET', `/api/videos/${id}/subtitles/${sidecar.id}.vtt`)
  assert.equal(vtt.status, 200, vtt.text)
  assert.match(vtt.headers['content-type'], /text\/vtt/)
  assert.match(vtt.text, /^WEBVTT/)
  assert.match(vtt.text, /Hello sidecar/)
  // Unknown track ids and traversal-looking names are simple misses.
  assert.equal((await f.server.request('GET', `/api/videos/${id}/subtitles/sc-00000000.vtt`)).status, 404)
  assert.equal((await f.server.request('GET', `/api/videos/${id}/subtitles/..%2F..%2Fetc%2Fpasswd.vtt`)).status, 404)
})

test('embedded text subtitles are extracted to WebVTT on demand', async t => {
  const f = await fixture(t, ['subs.mp4'], { embeddedSubtitles: true })
  const id = generateVideoId(path.join(f.dirA, 'subs.mp4'))

  const tracks = JSON.parse((await f.server.request('GET', `/api/videos/${id}/tracks`)).text).data
  const embedded = tracks.subtitles.find(track => track.source === 'embedded')
  assert.ok(embedded, 'the mov_text stream must be listed')
  assert.equal(embedded.label, 'English')
  assert.match(embedded.id, /^em-\d+$/)

  const vtt = await f.server.request('GET', `/api/videos/${id}/subtitles/${embedded.id}.vtt`)
  assert.equal(vtt.status, 200, vtt.text)
  assert.match(vtt.text, /^WEBVTT/)
  assert.match(vtt.text, /Embedded line/)
})

test('transcode plans cap the long side per quality tier', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const plan = input => f.server.state.planLiveTranscode({
    encoder: 'auto', availableEncoders: ['libx264'], quality: 19,
    filters: { zscale: false, tonemap: false }, ...input,
  })
  assert.ok(plan({}).filterChain.includes('min(iw,1920)'), 'the default tier keeps the 1080p cap')
  const p720 = plan({ maxSize: 1280 }).filterChain
  assert.ok(p720.includes('min(iw,1280)'), 'the 720p tier caps at 1280')
  assert.ok(!p720.includes('1920'), 'the 720p plan carries no 1080p residue')
  assert.ok(plan({ maxSize: 854 }).filterChain.includes('min(iw,854)'), 'the 480p tier caps at 854')
})

test('the rung list drops duplicates and shrinks for software encoding', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const tiers = f.server.state.planLadderTiers
  // The planner runs inside the bundled server realm, so compare plain strings
  // instead of object identities.
  const rungs = (source, options) => tiers(source, options).map(tier => `${tier.maxSize}@${tier.videoKbps}`).join(',')

  // 480p source: every rung lands on the same 854x480 frame, so the cheapest
  // encode is the whole ladder.
  assert.equal(rungs({ width: 854, height: 480 }, { software: false }), '854@1200')
  // 720p source: the 1080 and 720 rungs both cap to 1280x720; only the cheaper
  // of the two survives, plus the genuinely smaller 480p rung.
  assert.equal(rungs({ width: 1280, height: 720 }, { software: false }), '1280@2800,854@1200')
  // 1080p source keeps all three rungs on hardware. Software encoding is a
  // CPU budget: one rung by default (the CPU-friendly answer for a NAS), and
  // the budget decides how many of them are affordable.
  assert.equal(rungs({ width: 1920, height: 1080 }, { software: false }), '1920@5000,1280@2800,854@1200')
  assert.equal(rungs({ width: 1920, height: 1080 }, { software: true }), '1920@5000')
  assert.equal(rungs({ width: 1920, height: 1080 }, { software: true, maxRungs: 2 }), '1920@5000,1280@2800')
  assert.equal(rungs({ width: 1920, height: 1080 }, { software: true, maxRungs: 3 }), '1920@5000,1280@2800,854@1200')
  // An out-of-range budget is clamped, never obeyed literally.
  assert.equal(rungs({ width: 1920, height: 1080 }, { software: true, maxRungs: 9 }), '1920@5000,1280@2800,854@1200')
  assert.equal(rungs({ width: 1920, height: 1080 }, { software: true, maxRungs: 0 }), '1920@5000')
  // Portrait follows the same long-side rule.
  assert.equal(rungs({ width: 720, height: 1280 }, { software: false }), '1280@2800,854@1200')
  // Unknown dimensions cannot be deduplicated, so the full ladder survives.
  assert.equal(rungs({}, { software: false }), '1920@5000,1280@2800,854@1200')
})

test('a low-resolution source produces a single-variant master', async t => {
  const f = await fixture(t, ['small.mp4'], { size: '320x180' })
  const id = generateVideoId(path.join(f.dirA, 'small.mp4'))
  const master = await f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)
  assert.equal(master.status, 200, master.text)
  assert.equal((master.text.match(/#EXT-X-STREAM-INF/g) ?? []).length, 1, master.text)
})

test('the ladder plan caps every tier and targets explicit bitrates', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const plan = f.server.state.planLiveLadder(
    { encoder: 'auto', availableEncoders: ['libx264'], quality: 19, filters: { zscale: false, tonemap: false } },
    [
      { maxSize: 1920, videoKbps: 5000 },
      { maxSize: 1280, videoKbps: 2800 },
      { maxSize: 854, videoKbps: 1200 },
    ],
  )
  assert.equal(plan.variants.length, 3)
  assert.ok(plan.variants[0].filterChain.includes('min(iw,1920)'))
  assert.ok(plan.variants[1].filterChain.includes('min(iw,1280)'))
  assert.ok(plan.variants[2].filterChain.includes('min(iw,854)'))
  // Each variant must name its own output stream, or ffmpeg applies the last
  // codec/filter to every variant and the ladder collapses.
  assert.ok(plan.variants[0].videoArgs.includes('-c:v:0'))
  assert.ok(plan.variants[1].videoArgs.includes('-c:v:1'))
  assert.ok(!plan.variants[1].videoArgs.includes('-c:v'))
  // Explicit bitrates are what give the master real BANDWIDTH values.
  assert.ok(plan.variants[2].videoArgs.includes('-b:v:2'))
  assert.ok(plan.variants[2].videoArgs.includes('1200k'))
})

test('the startup sweep wipes stale tier dirs and keeps completed VODs', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  // A per-tier directory from an older build is always removed.
  const legacy = path.join(f.dataDir, 'hls', `${id}-p720`)
  fs.mkdirSync(legacy, { recursive: true })
  fs.writeFileSync(path.join(legacy, 'index.m3u8'), '#EXTM3U\n#EXT-X-ENDLIST\n')
  // An unfinished ladder has no ENDLIST on its top tier.
  const staleLadder = path.join(f.dataDir, 'hls', id)
  fs.mkdirSync(path.join(staleLadder, 'v0'), { recursive: true })
  fs.writeFileSync(path.join(staleLadder, 'v0', 'index.m3u8'), '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n')
  // A completed ladder survives as a VOD cache.
  const doneId = 'v_donecache01'
  const doneLadder = path.join(f.dataDir, 'hls', doneId, 'v0')
  fs.mkdirSync(doneLadder, { recursive: true })
  fs.writeFileSync(path.join(doneLadder, 'index.m3u8'), '#EXTM3U\n#EXT-X-ENDLIST\n')

  // The sweep runs when the server starts, so a restart re-evaluates every
  // directory. The second instance must be stopped here: the fixture's
  // after-hook only knows the first one, and an open database wedges the
  // Windows cleanup.
  const second = await startServer(f.root)
  try {
    assert.ok(!fs.existsSync(legacy), 'a per-tier directory from an older build is wiped at startup')
    assert.ok(!fs.existsSync(staleLadder), 'a stale ladder is wiped at startup')
    assert.ok(fs.existsSync(path.join(doneLadder, 'index.m3u8')), 'a completed VOD cache survives the sweep')
  } finally {
    await second.stop()
  }
})
