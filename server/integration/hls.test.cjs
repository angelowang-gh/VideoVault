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

// Same HEVC source with two audio tracks, so the audio-selector tier can be
// observed: `-map 0:a:1` must read a different stream than the default.
function makeHevcMp4MultiAudio(dir, name) {
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=30:size=320x180:rate=10',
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

async function fixture(t, files, { dualAudio = false, embeddedSubtitles = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hls-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const make = embeddedSubtitles ? makeHevcMp4WithSubtitles : dualAudio ? makeHevcMp4MultiAudio : makeHevcMp4
  for (const name of files) {
    if (name.endsWith('.mp4')) {
      const seedName = `seed-${Math.random().toString(36).slice(2)}.mp4`
      make(os.tmpdir(), seedName)
      fs.copyFileSync(path.join(os.tmpdir(), seedName), path.join(dirA, name))
      fs.rmSync(path.join(os.tmpdir(), seedName), { force: true })
    } else fs.writeFileSync(path.join(dirA, name), Buffer.alloc(2048, 7))
  }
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
    .map(line => line.trim().replace(/\?.*$/, ''))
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
  // A software transcode answers with a growing EVENT playlist; a hardware
  // one (QSV) can finish the whole source before the first answer — accept
  // both, as long as the answer is not an empty phantom playlist.
  if (!first.text.includes('#EXT-X-ENDLIST')) {
    assert.match(first.text, /#EXT-X-PLAYLIST-TYPE:EVENT/, 'the growing playlist must be an EVENT playlist')
  }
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

test('a ?q=720 request caches into its own tier directory', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  const manifest = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8?q=720`)
  assert.equal(manifest.status, 200, manifest.text)
  assert.ok(fs.existsSync(path.join(f.dataDir, 'hls', `${id}-p720`, 'index.m3u8')), 'the 720p tier caches under its own directory')
  assert.ok(!fs.existsSync(path.join(f.dataDir, 'hls', id)), 'a 720p request must not create the default tier')

  const seg = segmentNames(manifest.text)[0]
  assert.ok(seg, 'the 720p manifest lists real segments')
  // Segment URIs are relative, so the browser drops the manifest's query when
  // resolving them. The playlist must re-attach the tier selector or the
  // segment request would look in the default directory.
  const rawSegment = manifest.text.split('\n').map(line => line.trim()).find(line => /^seg[a-z0-9]+_\d{5}\.ts\?q=720$/.test(line))
  assert.ok(rawSegment, '720p segment URIs carry the tier query')
  const resolved = await f.server.request('GET', `/video-stream/${id}/hls/${rawSegment}`)
  assert.equal(resolved.status, 200, resolved.text)
  const fetched = await f.server.request('GET', `/video-stream/${id}/hls/${seg}?q=720`)
  assert.equal(fetched.status, 200, fetched.text)
  assert.equal(fetched.headers['content-type'], 'video/mp2t')

  const status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status?q=720`)).text).data
  assert.ok(status.running || status.done, 'the status endpoint tracks the 720p job')
  // An unknown tier falls back to the default without inventing directories.
  const fallback = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8?q=bogus`)
  assert.equal(fallback.status, 200, fallback.text)
  assert.ok(fs.existsSync(path.join(f.dataDir, 'hls', id, 'index.m3u8')), 'unknown tiers land in the default cache')
})

test('two quality tiers of one video transcode side by side', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  const [m1080, m720] = await Promise.all([
    f.server.request('GET', `/video-stream/${id}/hls/index.m3u8`),
    f.server.request('GET', `/video-stream/${id}/hls/index.m3u8?q=720`),
  ])
  assert.equal(m1080.status, 200, m1080.text)
  assert.equal(m720.status, 200, m720.text)
  const dir1080 = path.join(f.dataDir, 'hls', id)
  const dir720 = path.join(f.dataDir, 'hls', `${id}-p720`)
  assert.ok(fs.existsSync(path.join(dir1080, 'index.m3u8')))
  assert.ok(fs.existsSync(path.join(dir720, 'index.m3u8')))

  const seg1080 = segmentNames(m1080.text)[0]
  const seg720 = segmentNames(m720.text)[0]
  assert.ok(seg1080 && seg720, 'both tiers answered with real segments')
  const s1080 = await f.server.request('GET', `/video-stream/${id}/hls/${seg1080}`)
  const s720 = await f.server.request('GET', `/video-stream/${id}/hls/${seg720}?q=720`)
  assert.equal(s1080.status, 200)
  assert.equal(s720.status, 200)
  // The playlists must not cross: each tier's manifest lists only segments its
  // own directory actually holds.
  const crossFetch = await f.server.request('GET', `/video-stream/${id}/hls/${seg720}`)
  assert.equal(crossFetch.status, 404, 'a 720p segment is invisible to the default tier')
})

test('an ?a=1 manifest transcodes the second audio stream into its own tier', async t => {
  const f = await fixture(t, ['multi.mp4'], { dualAudio: true })
  const id = generateVideoId(path.join(f.dirA, 'multi.mp4'))

  // Discovery feeds the player's audio menu: both streams, in container order.
  const tracks = JSON.parse((await f.server.request('GET', `/api/videos/${id}/tracks`)).text).data
  assert.equal(tracks.audio.length, 2)
  assert.equal(tracks.audio[0].language, 'en')
  assert.equal(tracks.audio[1].language, 'ja')

  const manifest = await f.server.request('GET', `/video-stream/${id}/hls/index.m3u8?a=1`)
  assert.equal(manifest.status, 200, manifest.text)
  assert.ok(fs.existsSync(path.join(f.dataDir, 'hls', `${id}-a1`, 'index.m3u8')), 'the second audio stream caches in its own tier')
  assert.ok(!fs.existsSync(path.join(f.dataDir, 'hls', id)), 'the default audio tier stays untouched')
  const rawSegment = manifest.text.split('\n').map(line => line.trim()).find(line => /^seg[a-z0-9]+_\d{5}\.ts\?a=1$/.test(line))
  assert.ok(rawSegment, 'audio-tier segment URIs carry the audio selector')
  const seg = await f.server.request('GET', `/video-stream/${id}/hls/${rawSegment}`)
  assert.equal(seg.status, 200, seg.text)

  const status = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status?a=1`)).text).data
  assert.ok(status.running || status.done, 'status is tracked per audio tier')
  const fallback = JSON.parse((await f.server.request('GET', `/api/videos/${id}/hls-status?a=bogus`)).text).data
  assert.equal(fallback.running, false, 'an invalid audio selector falls back to the default tier')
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

test('the startup sweep wipes stale tier dirs and keeps completed VODs', async t => {
  const f = await fixture(t, ['clip.mp4'])
  const id = generateVideoId(path.join(f.dirA, 'clip.mp4'))

  const stale720 = path.join(f.dataDir, 'hls', `${id}-p720`)
  fs.mkdirSync(stale720, { recursive: true })
  fs.writeFileSync(path.join(stale720, 'index.m3u8'), '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n')
  const done1080 = path.join(f.dataDir, 'hls', id)
  fs.mkdirSync(done1080, { recursive: true })
  fs.writeFileSync(path.join(done1080, 'index.m3u8'), '#EXTM3U\n#EXT-X-ENDLIST\n')

  // The sweep runs when the module loads, so a restart re-evaluates both dirs.
  // The second instance must be stopped here: the fixture's after-hook only
  // knows the first one, and an open database wedges the Windows cleanup.
  const second = await startServer(f.root)
  try {
    assert.ok(!fs.existsSync(stale720), 'a stale tier dir is wiped at startup')
    assert.ok(fs.existsSync(path.join(done1080, 'index.m3u8')), 'a completed VOD cache survives the sweep')
  } finally {
    await second.stop()
  }
})
