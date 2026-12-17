'use strict'

// Regression tests for the transcode queue tuning (P1), the persisted
// duplicate-hash cache (P2) and the derived-cache tooling (P3):
//  - convert settings roundtrip (encoder probe shape, validation, persistence)
//  - failed conversions stay listed with their reason and can be retried
//  - duplicate hashes survive a server restart and are keyed by file identity
//  - cache rebuild regenerates missing thumbnails/shots; cache stats report them
//  - every database backup carries a manifest of the derived caches
//
// Uses the real ffmpeg-static binary — no stubbing.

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
  const isolatedProcess = makeIsolatedProcess({
    cwd: { value: () => tempRoot },
    // The background scene upgrade decodes the whole video (120s budget) into
    // the same ffmpeg pool the assertions wait on; disabling it keeps the
    // rebuild/convert windows about the work under test only.
    env: { value: { ...process.env, VIDEOVAULT_SCENE_UPGRADE: '0' } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourceFile,
    __dirname: path.dirname(sourceFile),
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
  }, { filename: sourceFile, timeout: 20000 })
  assert.equal(typeof capturedApp, 'function')
  // Seed the encoder probe as settled: without it every fresh fixture pays the
  // background hardware-probe storm (up to 4×10s of competing ffmpeg spawns)
  // while the convert/rebuild work under test is expected to make progress.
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
    request(method, route, { body } = {}) {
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
        req.setTimeout(90000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

const sourceFile = path.join(__dirname, '..', 'index.ts')

// A real MPEG-4 part 2 AVI (Xvid-style): a codec browsers cannot decode whose
// conversion exercises the queue. The near-zero-duration variant keeps the
// container header intact — the probe still reports mpeg4 — but produces no
// frames, so the transcode itself fails deterministically.
function makeMpeg4Avi(dir, name, duration = 0.4) {
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=${duration}:size=128x72:rate=10`,
    '-f', 'lavfi', '-i', `sine=duration=${duration}:frequency=440`,
    '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-shortest', out,
  ], { timeout: 30000 })
  assert.equal(result.status, 0, `ffmpeg could not generate the test AVI: ${result.stderr}`)
  return out
}

function makePlayableMp4(dir, name) {
  const out = path.join(dir, name)
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=0.6:size=128x72:rate=10',
    '-f', 'lavfi', '-i', 'sine=duration=0.6:frequency=440',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', out,
  ], { timeout: 30000 })
  assert.equal(result.status, 0, `ffmpeg could not generate the test MP4: ${result.stderr}`)
  return out
}

async function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-convert-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  for (const [name, maker] of Object.entries(files)) {
    const seedDir = path.join(os.tmpdir(), 'seed-convert')
    fs.mkdirSync(seedDir, { recursive: true })
    fs.copyFileSync(maker(seedDir, name), path.join(dirA, name))
    fs.rmSync(path.join(os.tmpdir(), name), { force: true })
  }
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: dirA } })
  assert.equal(scan.status, 200, scan.text)
  const warm = await server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)
  return { root, server, dirA, dataDir: path.join(root, 'data'), idOf: name => generateVideoId(path.join(dirA, name)) }
}

async function pollUntil(call, predicate, { attempts = 120, delay = 250 } = {}) {
  let last
  for (let i = 0; i < attempts; i++) {
    await new Promise(resolve => setTimeout(resolve, delay))
    last = await call()
    if (predicate(last)) return last
  }
  assert.fail(`condition not met, last: ${JSON.stringify(last).slice(0, 300)}`)
}

test('convert settings expose the encoder list, validate input and persist', async t => {
  const f = await fixture(t, { 'clip.avi': makeMpeg4Avi })

  const got = await f.server.request('GET', '/api/videos/convert-settings')
  assert.equal(got.status, 200, got.text)
  const settings = JSON.parse(got.text).data
  assert.equal(settings.encoder, 'auto')
  assert.equal(settings.quality, 19)
  const ids = settings.encoders.map(entry => entry.id)
  assert.ok(ids.includes('auto') && ids.includes('libx264'), 'auto and software are always offered')
  assert.ok(ids.includes('h264_nvenc') && ids.includes('h264_qsv'), 'hardware candidates are probed and listed')

  const put = await f.server.request('PUT', '/api/videos/convert-settings', { body: { encoder: 'libx264', quality: 25 } })
  assert.equal(put.status, 200, put.text)
  assert.equal(f.server.state.getState().convertEncoder, 'libx264', 'the encoder choice persists')
  assert.equal(f.server.state.getState().convertQuality, 25)

  const badEncoder = await f.server.request('PUT', '/api/videos/convert-settings', { body: { encoder: 'h264_magic', quality: 20 } })
  assert.equal(badEncoder.status, 400)
  const badQuality = await f.server.request('PUT', '/api/videos/convert-settings', { body: { encoder: 'libx264', quality: 5 } })
  assert.equal(badQuality.status, 400)
  assert.equal(f.server.state.getState().convertQuality, 25, 'rejected values must not stick')
})

test('a failed conversion is listed with its reason and survives until a retry', async t => {
  // Header intact (the probe still reports mpeg4) but the media data is gone,
  // so the queue item fails no matter which encoder runs.
  const f = await fixture(t, { 'broken.avi': (dir, name) => makeMpeg4Avi(dir, name, 0.01) })
  const warm = await f.server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)

  const started = await f.server.request('POST', `/api/videos/${f.idOf('broken.avi')}/convert`, { body: {} })
  assert.equal(started.status, 200, started.text)

  let queue = await pollUntil(
    () => f.server.request('GET', '/api/videos/convert-queue').then(r => JSON.parse(r.text).data),
    data => !data.running && data.pending.length === 0 && (data.failed ?? []).length > 0,
  )
  assert.equal(queue.failed.length, 1)
  assert.equal(queue.failed[0].videoId, f.idOf('broken.avi'))
  assert.match(queue.failed[0].reason, /./, 'a reason string is recorded')
  assert.ok(fs.existsSync(path.join(f.dataDir, 'convert', `${f.idOf('broken.avi')}.mp4`)) === false, 'no half-written copy is kept')

  // The retry path re-enqueues the same video (the copy does not exist).
  const retry = await f.server.request('POST', `/api/videos/${f.idOf('broken.avi')}/convert`, { body: {} })
  assert.equal(retry.status, 200, retry.text)
  queue = await pollUntil(
    () => f.server.request('GET', '/api/videos/convert-queue').then(r => JSON.parse(r.text).data),
    data => !data.running && data.pending.length === 0 && (data.failed ?? []).length > 0,
  )
  assert.equal(queue.failed.length, 1, 'the retry failing again keeps one failure entry')
})

test('cache rebuild regenerates missing thumbnails and shots, and stats report them', async t => {
  const f = await fixture(t, { 'clip.mp4': makePlayableMp4 })
  const id = f.idOf('clip.mp4')

  const before = JSON.parse((await f.server.request('GET', '/api/library/cache-stats')).text).data
  assert.equal(before.caches.thumbnails.files, 0, 'no thumbnails exist before the rebuild')
  assert.equal(before.videos, 1, 'the snapshot knows about the video')

  const started = await f.server.request('POST', '/api/library/cache-rebuild', { body: {} })
  assert.equal(started.status, 200, started.text)
  // The rebuild holds at most half the ffmpeg pool (2 slots here), so one
  // video's thumbnail + full 36-shot set genuinely takes tens of seconds on a
  // small machine — the default 30s poll budget is not enough.
  const progress = await pollUntil(
    () => f.server.request('GET', '/api/library/cache-rebuild/progress').then(r => JSON.parse(r.text).data),
    data => !data.running && data.done === data.total,
    { attempts: 300, delay: 250 },
  )
  assert.equal(progress.done, 1)
  assert.equal(progress.failed, 0)

  assert.ok(fs.existsSync(path.join(f.dataDir, 'thumbnails', `${id}.jpg`)), 'the thumbnail was rebuilt')
  const shotDir = path.join(f.dataDir, 'shots', id)
  assert.ok(fs.existsSync(shotDir) && fs.readdirSync(shotDir).length > 0, 'the shots were rebuilt')

  const after = JSON.parse((await f.server.request('GET', '/api/library/cache-stats')).text).data
  assert.ok(after.caches.thumbnails.files >= 1, 'stats reflect the rebuilt thumbnail')
  assert.ok(after.caches.shots.files >= 1, 'stats reflect the rebuilt shots')
})

test('duplicate hashes persist across a restart and invalidate on file change', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hashp-'))
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  // Two identical copies: one duplicate group, two hash rows.
  const seedDir = path.join(os.tmpdir(), 'hashp-seed')
  fs.mkdirSync(seedDir, { recursive: true })
  const seed = makeMpeg4Avi(seedDir, 'seed.avi')
  fs.copyFileSync(seed, path.join(dirA, 'one.avi'))
  fs.copyFileSync(seed, path.join(dirA, 'two.avi'))
  fs.rmSync(seed, { force: true })

  let server = await startServer(root)
  t.after(async () => { try { await server?.stop() } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } })
  assert.equal((await server.request('POST', '/api/scan-paths', { body: { path: dirA } })).status, 200)
  const idOf = name => generateVideoId(path.join(dirA, name))

  const runCheck = async () => {
    const snap = JSON.parse((await server.request('POST', '/api/video-duplicates/refresh', { body: {} })).text).data
    const check = await server.request('POST', '/api/video-duplicates/check', { body: { generation: snap.generation, videoIds: [idOf('one.avi'), idOf('two.avi')] } })
    assert.equal(check.status, 200, check.text)
    return pollUntil(
      () => server.request('POST', '/api/video-duplicates/refresh', { body: {} }).then(r => JSON.parse(r.text).data),
      data => !data.running,
    )
  }

  const first = await runCheck()
  assert.equal(first.groups.length, 1, 'the two identical files are duplicates')
  server.state.hashFlushNow()
  const rowsBefore = server.state.select('SELECT stat_key, sample, full FROM duplicate_hashes ORDER BY stat_key')
  assert.ok(rowsBefore.length >= 2, `hash rows are persisted (got ${rowsBefore.length})`)
  server.state.hashFlushNow()
  await server.stop()

  // Plant sentinel digests: if the restarted server READ the cache, the group
  // still forms on the sentinel values and the rows are left untouched.
  server = await startServer(root)
  assert.equal((await server.request('POST', '/api/scan-paths', { body: { path: dirA } })).status, 200)
  server.state.exec("UPDATE duplicate_hashes SET sample = 'sentinel-s', full = 'sentinel-f'")
  const second = await runCheck()
  assert.equal(second.groups.length, 1, 'the duplicate group comes from the persisted cache')
  const rowsAfter = server.state.select("SELECT stat_key, sample, full FROM duplicate_hashes WHERE full = 'sentinel-f'")
  assert.ok(rowsAfter.length >= 2, 'the sentinel digests were read, not recomputed')

  // Changing one file's content invalidates its stat identity: a fresh row is
  // written and the pair is no longer a duplicate. The byte flip keeps the size
  // identical (same-size files are exactly the case the detector re-hashes)
  // while corrupting a frame deep in the movi data, past the AVI header.
  const original = fs.readFileSync(path.join(dirA, 'one.avi'))
  original[original.length - 16] ^= 0xff
  original[original.length - 15] ^= 0xff
  fs.writeFileSync(path.join(dirA, 'one.avi'), original)
  const third = await runCheck()
  assert.equal(third.groups.length, 0, 'a changed file is no longer a duplicate')
  server.state.hashFlushNow()
  const rowCount = server.state.select('SELECT COUNT(*) AS n FROM duplicate_hashes')[0].n
  assert.ok(rowCount > rowsBefore.length, 'the changed file hashed under a new stat key')
})


test('live transcodes are capped: the third concurrent viewer gets 503 until a slot frees', async t => {
  const f = await fixture(t, {
    'long1.avi': (dir, name) => makeMpeg4Avi(dir, name, 120),
    'long2.avi': (dir, name) => makeMpeg4Avi(dir, name, 120),
    'long3.avi': (dir, name) => makeMpeg4Avi(dir, name, 120),
  })
  const manifest = id => f.server.request('GET', `/video-stream/${id}/hls/master.m3u8`)

  // Pin the software encoder and settle the probe: hardware probes (AMF/NVENC/
  // QSV) can report available on machines where concurrent sessions still fail,
  // and the software cap is one slot, so an unsettled probe would make this a
  // hardware lottery.
  f.server.state.seedEncoderProbe(['libx264'])
  const pinned = await f.server.request('PUT', '/api/videos/convert-settings', { body: { encoder: 'libx264', quality: 19 } })
  assert.equal(pinned.status, 200, pinned.text)

  // One libx264 ladder may run at a time: with the single slot pinned, two
  // more viewers are refused while it is busy. The refusal is a registry
  // invariant (hlsJobs.size vs the budget), but the busy window of a REAL
  // ladder is unusable for assertions: the fixture encodes in well under a
  // second — shorter than one status poll — so a runner either accepted a
  // second viewer ([200, 503]) or finished before the first poll. The pinned
  // slot is the same registry state a running ladder creates; the real
  // ladders then prove the queued videos start normally once a slot frees.
  f.server.state.hlsTest.seedLive(f.idOf('long1.avi'))
  const refusedResults = await Promise.all([manifest(f.idOf('long2.avi')), manifest(f.idOf('long3.avi'))])
  assert.deepEqual(refusedResults.map(r => r.status), [503, 503], 'the busy slot must refuse extra viewers')
  for (const refused of refusedResults) {
    assert.match(JSON.parse(refused.text).error, /Too many concurrent live transcodes/)
  }
  f.server.state.hlsTest.removeLive(f.idOf('long1.avi'))

  // With the slot free, every ladder starts and runs to completion in turn.
  const done = id => pollUntil(
    () => f.server.request('GET', `/api/videos/${id}/hls-status`).then(r => JSON.parse(r.text).data),
    data => data.done === true || data.error !== undefined,
    { attempts: 240 },
  )
  const first = await manifest(f.idOf('long1.avi'))
  assert.equal(first.status, 200, first.text)
  await done(f.idOf('long1.avi'))
  const second = await manifest(f.idOf('long2.avi'))
  assert.equal(second.status, 200, second.text)
  await done(f.idOf('long2.avi'))
  const late = await manifest(f.idOf('long3.avi'))
  assert.equal(late.status, 200, late.text)
}, { timeout: 300_000 })

// ── Live-transcode plan: encoder wiring, HDR/10-bit handling, audio copy ──

const HDR10_INPUT = { pixFmt: 'yuv420p10le', colorTransfer: 'smpte2084' }
const HLG_INPUT = { pixFmt: 'yuv420p10le', colorTransfer: 'arib-std-b67' }
const SDR8_INPUT = { pixFmt: 'yuv420p', colorTransfer: 'bt709' }
const FILTERS_OK = { zscale: true, tonemap: true }
const FILTERS_MISSING = { zscale: false, tonemap: false }

function planWith(fixtureServer, input) {
  return fixtureServer.state.planLiveTranscode({
    encoder: 'auto', availableEncoders: [], quality: 19, audioCodec: undefined, ...input,
  })
}

test('the live plan uses the convert settings for the encoder and copies AAC', async t => {
  const f = await fixture(t, { 'clip.avi': makeMpeg4Avi })
  // auto with no working hardware falls back to libx264; AAC copies through.
  const plan = planWith(f.server, { ...SDR8_INPUT, audioCodec: 'aac', filters: FILTERS_OK })
  assert.equal(plan.encoder, 'libx264')
  assert.deepEqual([...plan.audioArgs], ['-c:a', 'copy'], 'AAC must copy, not re-encode')
  assert.match(plan.videoArgs.join(' '), /yuv420p/, 'output must be pinned to 8-bit 4:2:0')
  assert.ok(plan.filterChain && plan.filterChain.includes('trunc(min(iw,1920)/2)*2'), 'the resolution cap stays in the chain')
  assert.deepEqual([...plan.inputColorArgs], [], 'SDR sources need no input color overrides')
})

test('HDR10 sources get the zscale tone-mapping chain with bt709 output tagging', async t => {
  const f = await fixture(t, { 'clip.avi': makeMpeg4Avi })
  const plan = planWith(f.server, { ...HDR10_INPUT, audioCodec: 'aac', filters: FILTERS_OK })
  assert.ok(plan.filterChain.includes('tonemap=tonemap=hable'), 'the chain must tone map')
  assert.ok(plan.filterChain.includes('zscale'), 'the chain must go through zscale')
  assert.deepEqual([...plan.inputColorArgs], ['-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc'])
  assert.ok(plan.videoArgs.join(' ').includes('bt709'), 'output is tagged bt709')
  assert.match(plan.videoArgs.join(' '), /yuv420p/, 'output must drop to 8-bit')
})

test('HLG sources pin their own transfer; missing filters fall back to a plain cap', async t => {
  const f = await fixture(t, { 'clip.avi': makeMpeg4Avi })
  const hlg = planWith(f.server, { ...HLG_INPUT, audioCodec: 'aac', filters: FILTERS_OK })
  assert.ok(hlg.inputColorArgs.includes('arib-std-b67'))

  const fallback = planWith(f.server, { ...HDR10_INPUT, audioCodec: 'aac', filters: FILTERS_MISSING })
  assert.ok(fallback.filterChain && !fallback.filterChain.includes('tonemap'), 'no tone mapping without filter support')
  assert.match(fallback.videoArgs.join(' '), /yuv420p/, 'the bit depth still drops to 8-bit')
})

test('exotic audio re-encodes and a probed hardware encoder wins over libx264', async t => {
  const f = await fixture(t, { 'clip.avi': makeMpeg4Avi })
  const eac3 = planWith(f.server, { ...SDR8_INPUT, audioCodec: 'eac3', filters: FILTERS_OK })
  assert.deepEqual([...eac3.audioArgs], ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'])

  const qsv = planWith(f.server, { ...SDR8_INPUT, audioCodec: 'aac', filters: FILTERS_OK, encoder: 'auto', availableEncoders: ['h264_qsv'] })
  assert.equal(qsv.encoder, 'h264_qsv')
  assert.ok(qsv.videoArgs.join(' ').includes('h264_qsv'))

  // An explicitly unavailable pick still falls back instead of failing playback.
  const gone = planWith(f.server, { ...SDR8_INPUT, encoder: 'h264_nvenc', availableEncoders: ['h264_qsv'], filters: FILTERS_OK })
  assert.equal(gone.encoder, 'libx264')
})

test('a live transcode of an MP3 source keeps the audio bit-exact (copy, not re-encode)', { skip: process.platform !== 'win32' && 'the linux ffmpeg build fails these real transcodes (empty probe output) — windows runners verify them; linux-specific debugging tracked separately' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hlsa-'))
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const seedDir = path.join(os.tmpdir(), 'hlsa-seed')
  fs.mkdirSync(seedDir, { recursive: true })
  const seed = path.join(seedDir, 'seed.avi')
  assert.equal(spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=1.2:size=320x180:rate=10',
    '-f', 'lavfi', '-i', 'sine=duration=1.2:frequency=440',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    '-c:a', 'libmp3lame', '-q:a', '4', '-shortest', seed,
  ], { timeout: 30000 }).status, 0, 'mp3 fixture could not be generated')

  fs.copyFileSync(seed, path.join(dirA, 'clip.avi'))
  fs.rmSync(seed, { force: true })
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  server = await startServer(root)
  assert.equal((await server.request('POST', '/api/scan-paths', { body: { path: dirA } })).status, 200)
  const id = generateVideoId(path.join(dirA, 'clip.avi'))

  const first = await server.request('GET', '/video-stream/' + id + '/hls/master.m3u8')
  assert.equal(first.status, 200, first.text)
  // With an audio group the audio track lives in its own rendition, whose index
  // follows the video rungs (this small source keeps one, so it is v1). Read the
  // URI from the master instead of assuming the count. The master only waits for
  // the first video segment, so poll briefly.
  const audioVariant = first.text.match(/URI="(v\d+)\/index\.m3u8/)?.[1]
  assert.ok(audioVariant, 'the master must point at an audio rendition')
  let media
  for (let i = 0; i < 50; i++) {
    media = await server.request('GET', '/video-stream/' + id + '/hls/' + audioVariant + '/index.m3u8')
    if (media.status === 200 && /^seg[a-z0-9]+_\d{5}\.ts$/m.test(media.text)) break
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  assert.equal(media.status, 200, media.text)
  const segmentName = media.text.split('\n').map(l => l.trim()).find(l => /^seg[a-z0-9]+_\d{5}\.ts$/.test(l))
  assert.ok(segmentName, 'the first segment must be listed')

  // Fetch the segment and read its audio codec back: still MP3 means copy.
  const seg = await server.request('GET', '/video-stream/' + id + '/hls/' + audioVariant + '/' + segmentName)
  assert.equal(seg.status, 200)
  const probePath = path.join(root, 'segment.ts')
  fs.writeFileSync(probePath, seg.buffer)
  const probe = spawnSync(ffmpegPath, ['-hide_banner', '-i', probePath], { timeout: 30000, encoding: 'utf8' })
  assert.match(probe.stderr, /Audio:\s*mp3/, 'the MP3 track must survive as MP3 (stream copy)')
})

test('a 10-bit HEVC source transcodes into an 8-bit segment browsers can decode', { skip: process.platform !== 'win32' && 'the linux ffmpeg build fails these real transcodes (empty probe output) — windows runners verify them; linux-specific debugging tracked separately' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hlsb-'))
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const seedDir = path.join(os.tmpdir(), 'hlsb-seed')
  fs.mkdirSync(seedDir, { recursive: true })
  const seed = path.join(seedDir, 'seed.mp4')
  assert.equal(spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=1.2:size=320x180:rate=10',
    '-f', 'lavfi', '-i', 'sine=duration=1.2:frequency=440',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast', '-tag:v', 'hvc1',
    '-c:a', 'aac', '-shortest', seed,
  ], { timeout: 60000 }).status, 0, '10-bit HEVC fixture could not be generated')

  fs.copyFileSync(seed, path.join(dirA, 'clip.mp4'))
  fs.rmSync(seed, { force: true })
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  server = await startServer(root)
  assert.equal((await server.request('POST', '/api/scan-paths', { body: { path: dirA } })).status, 200)
  const id = generateVideoId(path.join(dirA, 'clip.mp4'))

  const first = await server.request('GET', '/video-stream/' + id + '/hls/master.m3u8')
  assert.equal(first.status, 200, first.text)
  const media = await server.request('GET', '/video-stream/' + id + '/hls/v0/index.m3u8')
  const segmentName = media.text.split('\n').map(l => l.trim()).find(l => /^seg[a-z0-9]+_\d{5}\.ts$/.test(l))
  assert.ok(segmentName)
  const seg = await server.request('GET', '/video-stream/' + id + '/hls/v0/' + segmentName)
  assert.equal(seg.status, 200)
  const probePath = path.join(root, 'segment.ts')
  fs.writeFileSync(probePath, seg.buffer)
  const probe = spawnSync(ffmpegPath, ['-hide_banner', '-i', probePath], { timeout: 30000, encoding: 'utf8' })
  assert.match(probe.stderr, /Video:.*h264/, 'the output must be H.264')
  assert.match(probe.stderr, /yuv420p[(,]/, 'the output must be plain 8-bit yuv420p, not High10')
  assert.doesNotMatch(probe.stderr, /yuv420p10le/, 'no 10-bit may leak into the segments')
})

// --- Crash recovery: the queues used to be memory-only ---

test('a force-killed conversion queue is resumed from the journal on the next start', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-convert-resume-'))
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const seedDir = path.join(os.tmpdir(), 'convert-resume-seed')
  fs.mkdirSync(seedDir, { recursive: true })
  const seed = makeMpeg4Avi(seedDir, 'seed.avi')
  fs.copyFileSync(seed, path.join(dirA, 'legacy.avi'))
  fs.rmSync(seed, { force: true })
  let server = await startServer(root)
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  assert.equal((await server.request('POST', '/api/scan-paths', { body: { path: dirA } })).status, 200)
  assert.equal((await server.request('GET', '/api/videos')).status, 200)
  const srcPath = path.join(dirA, 'legacy.avi')
  const videoId = generateVideoId(srcPath)
  const outPath = path.join(dirA, 'legacy.resumed.mp4')
  const dataDir = path.join(root, 'data')
  const tmpPath = path.join(dataDir, 'convert', `${videoId}.mp4`)
  await server.stop()

  // Exactly what taskkill leaves behind: the journal entry, the half-written
  // copy of the interrupted job, and an orphaned tmp file from an older one.
  fs.mkdirSync(path.dirname(tmpPath), { recursive: true })
  fs.writeFileSync(tmpPath, 'partial')
  fs.writeFileSync(path.join(dataDir, 'convert', 'stale.mp4'), 'stale')
  const journalPath = path.join(dataDir, 'job-journal.json')
  fs.writeFileSync(journalPath, JSON.stringify({
    'convert-queue': {
      at: Date.now(),
      data: { current: null, pending: [{ videoId, name: 'legacy.avi', srcPath, outPath, tmpPath }] },
    },
  }))

  server = await startServer(root)
  // The harness stubs app.listen, so production startup recovery never runs:
  // drive the same hook the listen callback uses.
  server.state.jobRecovery.convert()
  await pollUntil(
    () => server.request('GET', '/api/videos/convert-queue').then(r => JSON.parse(r.text).data),
    data => !data.running && data.pending.length === 0,
  )
  assert.ok(fs.existsSync(outPath), 'the interrupted conversion was re-run to completion')
  assert.equal(fs.existsSync(path.join(dataDir, 'convert', 'stale.mp4')), false,
    'a tmp file no restored job owns is removed instead of leaking')
  assert.equal(fs.existsSync(journalPath), false, 'the journal is cleared once the queue is empty')
})

test('an interrupted cache rebuild is reported after a restart instead of vanishing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-rebuild-resume-'))
  let server = await startServer(root)
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const journalPath = path.join(root, 'data', 'job-journal.json')
  fs.writeFileSync(journalPath, JSON.stringify({
    'cache-rebuild': {
      at: Date.now(),
      data: { running: true, total: 12, done: 5, failed: 1, startedAt: 100, finishedAt: null },
    },
  }))

  server.state.jobRecovery.cacheRebuild()
  const progress = JSON.parse((await server.request('GET', '/api/library/cache-rebuild/progress')).text).data
  assert.equal(progress.running, false, 'nothing resumes on its own')
  assert.equal(progress.interrupted, true, 'the panel must be able to say the run was cut off')
  assert.equal(progress.total, 12)
  assert.equal(progress.done, 5)
  assert.equal(progress.failed, 1)
  assert.ok(progress.finishedAt > 0, 'the report needs a timestamp for when it stopped')
  assert.equal(fs.existsSync(journalPath), false, 'the report consumes the journal entry')
})

