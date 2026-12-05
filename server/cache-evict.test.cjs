'use strict'

// Tests for the derived-cache capacity limits: the per-tier byte caps persisted
// through the settings endpoints, LRU eviction across the transcode tier
// (hls + remuxed) and the shots tier — auto thumbnails are never evicted — and
// the access stamps that make playback count as recency.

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
      // Drain every in-flight ffmpeg job (transcodes, shots, thumbnails,
      // probes) so a late verdict never lands on the closing database.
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
            try {
              resolve({
                status: res.statusCode,
                headers: res.headers,
                buffer: Buffer.concat(chunks),
                text: Buffer.concat(chunks).toString('utf8'),
              })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.setTimeout(10000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-cache-evict-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videoPath = path.join(library, 'clip.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(2048, 1))
  const id = generateVideoId(videoPath)
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { path: library })
  assert.equal(scan.status, 200, scan.text)
  const f = { root, id, server, library, videoPath, dataDir: path.join(root, 'data') }
  // Reassigns the fixture closure too, so the after-hook stops the live
  // instance — an open database wedges the Windows directory cleanup.
  f.restart = async () => {
    await server.stop()
    server = await startServer(root)
    f.server = server
  }

  // Plants a completed VOD cache (several "GB" of payload in test terms:
  // 512 KiB of segments) plus a small remux twin, both stamped old — the hls
  // dir older than the remux file so LRU order is unambiguous.
  f.plantCaches = () => {
    const hlsDir = path.join(f.dataDir, 'hls', id)
    fs.mkdirSync(path.join(hlsDir, 'v0'), { recursive: true })
    fs.writeFileSync(path.join(hlsDir, 'master.m3u8'), '#EXTM3U\n')
    fs.writeFileSync(path.join(hlsDir, 'v0', 'index.m3u8'), '#EXTM3U\n#EXT-X-ENDLIST\n')
    fs.writeFileSync(path.join(hlsDir, 'v0', 'segaaa_00000.ts'), Buffer.alloc(512 * 1024, 0x47))
    fs.writeFileSync(path.join(hlsDir, 'v0', 'segaaa_00001.ts'), Buffer.alloc(512 * 1024, 0x47))
    // A finished ladder is only served when its source stamp still matches the
    // file on disk; planting without one made the server treat the cache as
    // stale and re-transcode the (fake) fixture. The stamp is the server's own:
    // its version and its content sample move together, and this fixture is
    // about eviction, not about the stamp.
    const stamp = server.state.hlsFingerprint(f.videoPath, 1)
    assert.ok(stamp, 'the fixture file must yield a source stamp')
    fs.writeFileSync(path.join(hlsDir, 'source.json'), JSON.stringify(stamp))
    const remuxFile = path.join(f.dataDir, 'remuxed', `${id}.mp4`)
    fs.mkdirSync(path.dirname(remuxFile), { recursive: true })
    fs.writeFileSync(remuxFile, Buffer.alloc(64 * 1024, 1))
    const old = new Date(Date.now() - 60 * 60 * 1000)
    fs.utimesSync(hlsDir, old, old)
    fs.utimesSync(remuxFile, old, old)
    return { hlsDir, remuxFile }
  }
  return f
}

test('both tier limits persist through the settings endpoints and show in cache stats', async t => {
  const f = await fixture(t)
  const put = await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: 5 * 1024 * 1024, shotsLimitBytes: 1024 * 1024 })
  assert.equal(put.status, 200, put.text)
  const stats = JSON.parse((await f.server.request('GET', '/api/library/cache-stats')).text).data
  assert.equal(stats.cacheLimitBytes, 5 * 1024 * 1024)
  assert.equal(stats.shotsCacheLimitBytes, 1024 * 1024)

  const invalid = await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: -1 })
  assert.equal(invalid.status, 400)
  const invalid2 = await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: 'big' })
  assert.equal(invalid2.status, 400)
  const invalid3 = await f.server.request('PUT', '/api/library/cache-limit', { shotsLimitBytes: -1 })
  assert.equal(invalid3.status, 400)
  const invalid4 = await f.server.request('PUT', '/api/library/cache-limit', {})
  assert.equal(invalid4.status, 400)
})

test('LRU eviction drops the oldest cache first and spares the newer one', async t => {
  const f = await fixture(t)
  const { hlsDir, remuxFile } = f.plantCaches()

  // 1 MiB hls + 64 KiB remux vs a 512 KiB cap: the older hls dir must go,
  // the newer remux twin stays.
  const put = await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: 512 * 1024 })
  assert.equal(put.status, 200, put.text)
  const evict = JSON.parse((await f.server.request('POST', '/api/library/cache-evict', {})).text).data
  assert.ok(evict.freedBytes >= 1024 * 1024, `expected the hls cache freed, got ${evict.freedBytes}`)
  assert.deepEqual(evict.evicted, [f.id])
  assert.ok(!fs.existsSync(hlsDir), 'the oldest cache entry is evicted')
  assert.ok(fs.existsSync(remuxFile), 'the newer remux twin survives')
})

test('playing a cache bumps its recency: the manifest serves and touches the dir', async t => {
  const f = await fixture(t)
  const { hlsDir } = f.plantCaches()
  const planted = fs.statSync(hlsDir).mtimeMs

  const manifest = await f.server.request('GET', `/video-stream/${f.id}/hls/master.m3u8`)
  assert.equal(manifest.status, 200, manifest.text)
  assert.ok(manifest.text.includes('#EXTM3U'))
  // The control for the stamp test below: a ladder whose stamp matches is
  // left exactly where it was.
  assert.ok(fs.existsSync(path.join(hlsDir, 'v0', 'segaaa_00000.ts')), 'a ladder with a matching stamp is kept')

  const fresh = fs.statSync(hlsDir).mtimeMs
  assert.ok(fresh > planted + 30 * 60 * 1000, 'serving the manifest must refresh the access stamp')
})

test('a stamp from before the content sample no longer vouches for the ladder', async t => {
  // A v3 stamp holds size and mtime only, and both survive a copy that keeps
  // its timestamps — so a ladder carrying one could still be an old
  // transcode of a replaced file. It is discarded on first play instead of
  // served, and rebuilt once.
  const f = await fixture(t)
  const { hlsDir } = f.plantCaches()
  const stampFile = path.join(hlsDir, 'source.json')
  const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'))
  assert.equal(stamp.version, 4)
  assert.match(stamp.sample, /^[0-9a-f]{64}$/, 'the current stamp carries the content sample')
  const plantedSegment = path.join(hlsDir, 'v0', 'segaaa_00000.ts')
  assert.ok(fs.existsSync(plantedSegment))

  // Complete in every other field, only the version is older: the version
  // alone retires it. Every ladder on disk before this release has one.
  fs.writeFileSync(stampFile, JSON.stringify({ ...stamp, version: 3 }))
  const manifest = await f.server.request('GET', `/video-stream/${f.id}/hls/master.m3u8`)
  assert.ok(!manifest.text.includes('v0/index.m3u8'), 'the stale ladder is not what answers')
  assert.ok(!fs.existsSync(plantedSegment), 'the ladder an older stamp version vouched for is discarded, not served')

  // And as v3 actually wrote it, with no sample at all.
  const { sample, ...before } = stamp
  assert.ok(sample)
  const replanted = f.plantCaches()
  fs.writeFileSync(stampFile, JSON.stringify({ ...before, version: 3 }))
  const second = await f.server.request('GET', `/video-stream/${f.id}/hls/master.m3u8`)
  assert.ok(!second.text.includes('v0/index.m3u8'), 'the stale ladder is not what answers')
  assert.ok(!fs.existsSync(path.join(replanted.hlsDir, 'v0', 'segaaa_00000.ts')), 'a stamp without the sample is no stamp')
})

test('a zero limit disables eviction entirely', async t => {
  const f = await fixture(t)
  const { hlsDir, remuxFile } = f.plantCaches()
  const put = await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: 0 })
  assert.equal(put.status, 200, put.text)
  const evict = JSON.parse((await f.server.request('POST', '/api/library/cache-evict', {})).text).data
  assert.deepEqual(evict, { freedBytes: 0, evicted: [] })
  assert.ok(fs.existsSync(hlsDir) && fs.existsSync(remuxFile), 'unlimited caches are never touched')
})

test('the limits and eviction survive a restart (persisted settings)', async t => {
  const f = await fixture(t)
  await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: 12345, shotsLimitBytes: 6789 })
  const { hlsDir } = f.plantCaches()
  await f.restart()
  const stats = JSON.parse((await f.server.request('GET', '/api/library/cache-stats')).text).data
  assert.equal(stats.cacheLimitBytes, 12345)
  assert.equal(stats.shotsCacheLimitBytes, 6789)
  const evict = JSON.parse((await f.server.request('POST', '/api/library/cache-evict', {})).text).data
  assert.ok(!fs.existsSync(hlsDir), 'the planted cache is over the persisted limit and evicted')
})

test('the cache census is memoized briefly and refreshed by eviction', async t => {
  const f = await fixture(t)
  const thumbs = path.join(f.dataDir, 'thumbnails')
  fs.mkdirSync(thumbs, { recursive: true })
  fs.writeFileSync(path.join(thumbs, 'a.jpg'), Buffer.alloc(100, 1))
  assert.equal(f.server.state.collectCacheStats().thumbnails.files, 1)

  // Within the TTL a second read is served from the memo, not re-walked.
  fs.writeFileSync(path.join(thumbs, 'b.jpg'), Buffer.alloc(100, 2))
  assert.equal(f.server.state.collectCacheStats().thumbnails.files, 1, 'the census must be memoized within the TTL')
  f.server.state.resetCacheStatsMemo()
  assert.equal(f.server.state.collectCacheStats().thumbnails.files, 2, 'an invalidation refreshes the census')

  // Eviction invalidates: the settings panel must not keep counting evicted files.
  const planted = f.plantCaches()
  f.server.state.resetCacheStatsMemo()
  assert.equal(f.server.state.collectCacheStats().hls.files, 5, 'the planted hls ladder is counted, variant subdirectories and the source stamp included')
  const put = await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: 1024 })
  assert.equal(put.status, 200, put.text)
  const evict = JSON.parse((await f.server.request('POST', '/api/library/cache-evict', {})).text).data
  assert.ok(evict.freedBytes > 0, 'the planted cache exceeds the 1 KiB limit')
  assert.ok(!fs.existsSync(planted.hlsDir), 'the oversized hls cache is evicted')
  assert.equal(f.server.state.collectCacheStats().hls.files, 0, 'a census after eviction must not serve the stale memo')
})

test('transcode pressure cannot eat shots or thumbnails: the shots tier has its own quota', async t => {
  const f = await fixture(t)
  const { hlsDir, remuxFile } = f.plantCaches()
  // The shots dir is stamped OLDER than the hls cache — under the old shared
  // budget it was the first thing eviction ate. It must survive on its own.
  const shotsDir = path.join(f.dataDir, 'shots', f.id)
  fs.mkdirSync(shotsDir, { recursive: true })
  fs.writeFileSync(path.join(shotsDir, '1.jpg'), Buffer.alloc(256 * 1024, 1))
  fs.writeFileSync(path.join(shotsDir, 'meta.json'), '{"times":[1],"width":1280,"mode":"random"}')
  const thumbs = path.join(f.dataDir, 'thumbnails')
  fs.mkdirSync(thumbs, { recursive: true })
  fs.writeFileSync(path.join(thumbs, `${f.id}.jpg`), Buffer.alloc(64 * 1024, 2))
  const older = new Date(Date.now() - 2 * 60 * 60 * 1000)
  fs.utimesSync(shotsDir, older, older)
  fs.utimesSync(path.join(thumbs, `${f.id}.jpg`), older, older)

  // 1 MiB hls + 64 KiB remux vs a 512 KiB transcode cap: the hls dir goes,
  // the shot dir and thumbnail are outside this tier entirely.
  const put = await f.server.request('PUT', '/api/library/cache-limit', { limitBytes: 512 * 1024 })
  assert.equal(put.status, 200, put.text)
  const evict = JSON.parse((await f.server.request('POST', '/api/library/cache-evict', {})).text).data
  assert.ok(!fs.existsSync(hlsDir), 'the oldest transcode cache is evicted')
  assert.ok(fs.existsSync(remuxFile), 'the newer remux twin survives')
  assert.ok(fs.existsSync(shotsDir), 'the shots tier must not share the transcode budget')
  assert.ok(fs.existsSync(path.join(thumbs, `${f.id}.jpg`)), 'thumbnails are never evicted')
  assert.ok(evict.freedBytes >= 1024 * 1024, `expected only the hls cache freed, got ${evict.freedBytes}`)
})

test('shots evict LRU-first within their own quota; auto thumbnails and chosen covers stay', async t => {
  const f = await fixture(t)
  const shotsDir = path.join(f.dataDir, 'shots', f.id)
  fs.mkdirSync(shotsDir, { recursive: true })
  fs.writeFileSync(path.join(shotsDir, '1.jpg'), Buffer.alloc(256 * 1024, 1))
  fs.writeFileSync(path.join(shotsDir, 'meta.json'), '{"times":[1],"width":1280,"mode":"random"}')
  const sentinelDir = path.join(f.dataDir, 'shots', 'v_lrusentinel')
  fs.mkdirSync(sentinelDir, { recursive: true })
  fs.writeFileSync(path.join(sentinelDir, '1.jpg'), Buffer.alloc(128 * 1024, 4))
  const thumbs = path.join(f.dataDir, 'thumbnails')
  fs.mkdirSync(thumbs, { recursive: true })
  fs.writeFileSync(path.join(thumbs, `${f.id}.jpg`), Buffer.alloc(64 * 1024, 2))
  fs.writeFileSync(path.join(thumbs, `${f.id}.cover.jpg`), Buffer.alloc(32 * 1024, 3))
  const older = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const newer = new Date(Date.now() - 30 * 60 * 1000)
  fs.utimesSync(shotsDir, older, older)
  fs.utimesSync(sentinelDir, newer, newer)

  // ~384 KiB of shots vs a ~320 KiB shots cap: only the older dir goes.
  const put = await f.server.request('PUT', '/api/library/cache-limit', { shotsLimitBytes: 320 * 1024 })
  assert.equal(put.status, 200, put.text)
  const evict = JSON.parse((await f.server.request('POST', '/api/library/cache-evict', {})).text).data
  assert.ok(!fs.existsSync(shotsDir), 'the least-recently-used shots directory is evicted')
  assert.ok(fs.existsSync(sentinelDir), 'the newer shots directory survives')
  assert.ok(fs.existsSync(path.join(thumbs, `${f.id}.jpg`)), 'the auto thumbnail is never evicted')
  assert.ok(fs.existsSync(path.join(thumbs, `${f.id}.cover.jpg`)), 'the user-chosen cover always stays')
  assert.ok(evict.freedBytes >= 256 * 1024, 'the evicted shots counted toward the freed bytes')
})

test('serving a shot refreshes the directory access stamp; thumbnails stay untouched', async t => {
  const f = await fixture(t)
  const shotsDir = path.join(f.dataDir, 'shots', f.id)
  fs.mkdirSync(shotsDir, { recursive: true })
  fs.writeFileSync(path.join(shotsDir, '1.jpg'), Buffer.alloc(16, 1))
  const thumbs = path.join(f.dataDir, 'thumbnails')
  fs.mkdirSync(thumbs, { recursive: true })
  fs.writeFileSync(path.join(thumbs, `${f.id}.jpg`), Buffer.alloc(16, 2))
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  fs.utimesSync(shotsDir, old, old)
  fs.utimesSync(path.join(thumbs, `${f.id}.jpg`), old, old)

  const shot = await f.server.request('GET', `/api/shots/${f.id}/1`)
  assert.equal(shot.status, 200, shot.text)
  assert.ok(fs.statSync(shotsDir).mtimeMs > Date.now() - 60_000, 'serving a shot refreshes the directory stamp')

  // Serving a thumbnail is read-only: file mtimes are the observable cache
  // state (and an evicted thumbnail just regenerates).
  const thumb = await f.server.request('GET', `/api/thumbnails/${f.id}`)
  assert.equal(thumb.status, 200, thumb.text)
  assert.ok(fs.statSync(path.join(thumbs, `${f.id}.jpg`)).mtimeMs < Date.now() - 60_000, 'serving a thumbnail never rewrites it')
})

test('cache stats include the database, the derived total and data-disk space', async t => {
  const f = await fixture(t)
  const stats = JSON.parse((await f.server.request('GET', '/api/library/cache-stats')).text).data
  // The database is the one part that cannot be rebuilt; the overview must
  // count the main file plus any WAL/SHM sidecars.
  assert.ok(stats.databaseBytes > 0, 'the SQLite files are measured')
  assert.ok(stats.databaseBytes >= fs.statSync(path.join(f.dataDir, 'videovault.db')).size)
  const sum = Object.values(stats.caches).reduce((total, entry) => total + entry.bytes, 0)
  assert.equal(stats.derivedBytes, sum, 'the derived total matches the per-tier census')
  if (stats.disk !== null) {
    assert.ok(stats.disk.totalBytes > 0)
    assert.ok(stats.disk.freeBytes >= 0 && stats.disk.freeBytes <= stats.disk.totalBytes)
  }
})

test('legacy JSON files are reported and removable without touching the database', async t => {
  const f = await fixture(t)
  const legacy = ['app-data.json', 'app-data.json.imported-2024-01-01-00-00-00', 'library-snapshot.json.bak']
  for (const name of legacy) fs.writeFileSync(path.join(f.dataDir, name), '{"videos":{}}')
  fs.writeFileSync(path.join(f.dataDir, 'encoder-probe.json'), '{}')

  const stats = JSON.parse((await f.server.request('GET', '/api/library/cache-stats')).text).data
  assert.deepEqual(stats.legacy.map(entry => entry.name).sort(), [...legacy].sort())

  const cleanup = JSON.parse((await f.server.request('POST', '/api/library/legacy-cleanup', {})).text).data
  assert.equal(cleanup.removed.length, legacy.length)
  assert.ok(cleanup.freedBytes > 0)
  for (const name of legacy) assert.equal(fs.existsSync(path.join(f.dataDir, name)), false, `${name} is gone`)
  assert.equal(fs.existsSync(path.join(f.dataDir, 'encoder-probe.json')), true, 'unrelated data files survive')
  assert.equal(fs.existsSync(path.join(f.dataDir, 'videovault.db')), true, 'the database survives')

  const again = JSON.parse((await f.server.request('POST', '/api/library/legacy-cleanup', {})).text).data
  assert.equal(again.removed.length, 0, 'a second pass is a no-op')
})
