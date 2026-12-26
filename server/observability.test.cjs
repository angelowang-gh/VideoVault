'use strict'

// /api/about identifies the running build; /api/metrics is the Prometheus
// scrape target. The metrics surface is host-only — a LAN client must not be
// able to read queue, disk and backup state without a session.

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

function makeFakeSpawn() {
  return () => {
    const child = new (projectRequire('events').EventEmitter)()
    child.unref = () => {}
    return child
  }
}

// Makes a directory unreadable to the server without chmod — Windows ignores
// it. readdir on a blocked path fails with EACCES, as on a locked folder;
// `block` can add one while the server is running.
function makeFsOverlay() {
  const realFsp = require('node:fs/promises')
  const blocked = new Set()
  const denied = target => Object.assign(
    new Error(`EACCES: permission denied, scandir '${target}'`), { code: 'EACCES' })
  const isBlocked = target => blocked.has(path.resolve(String(target)))
  return {
    block(dir) { blocked.add(path.resolve(dir)) },
    fs: {
      ...fs,
      readdirSync(target, options) {
        if (isBlocked(target)) throw denied(target)
        return fs.readdirSync(target, options)
      },
    },
    fsp: {
      ...realFsp,
      async readdir(target, options) {
        if (isBlocked(target)) throw denied(target)
        return realFsp.readdir(target, options)
      },
    },
  }
}

// `env` lands in the sandboxed process environment before the bundle loads,
// so startup-time settings (the access password, the scrape token) are read
// from it exactly as a real process would. `fsOverlay` replaces the server's
// view of the filesystem.
async function startServer(tempRoot, env = {}, fsOverlay = null) {
  let capturedApp
  const remotes = new Map()
  let requestNumber = 0
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess({
    cwd: { value: () => tempRoot },
    env: { value: { ...process.env, ...env } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (fsOverlay && (id === 'fs' || id === 'node:fs')) return fsOverlay.fs
      if (fsOverlay && (id === 'fs/promises' || id === 'node:fs/promises')) return fsOverlay.fsp
      if (id === 'child_process' || id === 'node:child_process') {
        return { ...projectRequire('child_process'), spawn: makeFakeSpawn() }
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
    const remote = remotes.get(req.headers['x-fixture-request'])
    remotes.delete(req.headers['x-fixture-request'])
    delete req.headers['x-fixture-request']
    if (remote) Object.defineProperty(req.socket, 'remoteAddress', { value: remote })
    capturedApp(req, res)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: server.address().port,
    test: module.exports.__test,
    // Every path a route was registered with — the label the request log and
    // the latency histogram file a request under (core/metrics.ts builds it
    // from the same value). A selector can then be checked against the routes
    // this server really has, not against a path written from memory.
    routeTemplates: () => (capturedApp.router ?? capturedApp._router).stack
      .filter(layer => layer.route)
      .flatMap(layer => [].concat(layer.route.path))
      .filter(route => typeof route === 'string')
      .sort(),
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { headers, remoteAddress, body } = {}) {
      return new Promise((resolve, reject) => {
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...headers,
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
            }),
            'x-fixture-request': key,
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => resolve({
            status: res.statusCode,
            text: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          }))
        })
        req.on('error', reject)
        req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

// An empty install directory: the bundle reads package.json from the working
// directory, exactly like a packaged install. No build-info.json: that
// manifest would make startup verify a dist/ tree the fixture does not have.
function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-observability-'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'video-manager', version: '9.9.9' }))
  return root
}

function removeProject(root) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
}

async function fixture(t, env = {}, fsOverlay = null) {
  const root = makeProject()
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      removeProject(root)
    }
  })
  server = await startServer(root, env, fsOverlay)
  return { server, root }
}

// One sample out of the exposition text, by metric name and exact label set.
function sample(text, name, labels = '') {
  const match = new RegExp(`^${name}${labels ? `\\{${labels}\\}` : ''} (-?[\\d.e+]+)$`, 'm').exec(text)
  return match ? Number(match[1]) : undefined
}

test('/api/about reports the package version and a source-checkout build', async t => {
  const f = await fixture(t)
  const response = await f.server.request('GET', '/api/about')
  assert.equal(response.status, 200, response.text)
  const body = JSON.parse(response.text)
  assert.equal(body.success, true)
  assert.equal(body.data.name, 'VideoVault')
  assert.equal(body.data.version, '9.9.9')
  assert.equal(body.data.build, null, 'no build-info.json means an unpackaged checkout')
  assert.equal(typeof body.data.runtime.node, 'string')
  assert.equal(body.data.updateCheck, true, 'the manual check is enabled unless explicitly disabled')
  assert.equal(response.headers['cache-control'], 'no-store')
})

test('/api/update-check reports an unreachable release server without failing', async t => {
  const f = await fixture(t)
  // The VM sandbox has no fetch, which is the same shape as an offline host:
  // the route must answer success:false-free JSON with an error string.
  const response = await f.server.request('GET', '/api/update-check')
  assert.equal(response.status, 200, response.text)
  const body = JSON.parse(response.text)
  assert.equal(body.success, true)
  assert.equal(body.data.current, '9.9.9')
  assert.equal(body.data.latest, null)
  assert.equal(typeof body.data.error, 'string')
})

test('/api/metrics serves Prometheus text to the host', async t => {
  const f = await fixture(t)
  const response = await f.server.request('GET', '/api/metrics')
  assert.equal(response.status, 200, response.text)
  assert.match(response.headers['content-type'], /text\/plain/)
  assert.match(response.text, /^videovault_up 1$/m)
  assert.match(response.text, /^videovault_uptime_seconds \d+$/m)
  assert.match(response.text, /^videovault_ffmpeg_max_concurrent \d+$/m)
  assert.match(response.text, /^videovault_database_writable [01]$/m)
  assert.match(response.text, /^videovault_videos_total \d+$/m)
  // The scrape itself is the first finished request only after it is sent, so
  // assert the counter exists rather than a specific value.
  assert.match(response.text, /^videovault_http_requests_total \d+$/m)
})

test('the diagnostics bundle redacts paths and credentials and stays host-only', async t => {
  const f = await fixture(t)
  const media = path.join(f.root, 'media-private')
  fs.mkdirSync(media, { recursive: true })
  await f.server.request('POST', '/api/scan-paths', { body: { path: media } })

  const logDir = path.join(f.root, 'data', 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  fs.appendFileSync(path.join(logDir, 'server.log'), [
    `2026-01-01T00:00:00.000Z [error] probe failed for ${path.join(media, 'private-movie.mp4')}`,
    `2026-01-01T00:00:00.000Z [info] data dir is ${path.join(f.root, 'data')}`,
    '2026-01-01T00:00:00.000Z [info] login password=hunter2',
    '2026-01-01T00:00:00.000Z [info] Authorization: Bearer abc.def.ghi',
    '2026-01-01T00:00:00.000Z [info] VIDEOVAULT_PASSWORD=supersecret',
    '',
  ].join('\n'))

  const response = await f.server.request('POST', '/api/diagnostics/export')
  assert.equal(response.status, 200, response.text)
  assert.match(response.headers['content-type'], /application\/json/)
  assert.match(response.headers['content-disposition'], /videovault-diagnostics-.*\.json/)

  const report = JSON.parse(response.text)
  assert.equal(report.app.name, 'VideoVault')
  assert.equal(report.app.version, '9.9.9')
  assert.equal(typeof report.library.videos, 'number')
  assert.equal(report.health.scanPaths[0].path, '<media-1>')
  assert.equal(report.settings.passwordConfigured, false)

  const log = report.logs.lines.join('\n')
  assert.match(log, /<media-1>/)
  assert.match(log, /<data>/)
  assert.doesNotMatch(log, /hunter2|supersecret|abc\.def\.ghi/)
  assert.doesNotMatch(log, /media-private/, 'the folder name must not survive')
  assert.match(log, /<redacted>/)

  const lan = await f.server.request('POST', '/api/diagnostics/export', { remoteAddress: '192.168.1.50' })
  assert.equal(lan.status, 403, lan.text)
})

test('/api/metrics stays host-only for an unauthenticated LAN caller', async t => {
  const f = await fixture(t)
  const response = await f.server.request('GET', '/api/metrics', { remoteAddress: '192.168.1.50' })
  assert.equal(response.status, 403, response.text)
  assert.doesNotMatch(response.text, /videovault_up/, 'no metric values leak to the LAN')
})

// The bucket lines of one series, in exposition order, as [upper bound,
// cumulative count] pairs. (An object would re-sort them: integer-like keys
// come first in JavaScript.)
function histogram(text, labels) {
  const buckets = []
  const pattern = new RegExp(`^videovault_http_request_duration_seconds_bucket\\{le="([^"]+)",${labels}\\} (\\d+)$`, 'gm')
  for (const match of text.matchAll(pattern)) buckets.push([match[1], Number(match[2])])
  return buckets
}

test('/api/metrics files each request under its route template, never under its path', async t => {
  const f = await fixture(t)
  for (let attempt = 0; attempt < 3; attempt++) await f.server.request('GET', '/api/about')
  // A route with an id in it, and a path no route knows.
  assert.equal((await f.server.request('GET', '/api/videos/v_secret123')).status, 404)
  assert.equal((await f.server.request('GET', '/api/does-not-exist/v_secret789?x=1')).status, 404)

  const text = (await f.server.request('GET', '/api/metrics')).text
  assert.match(text, /^# TYPE videovault_http_request_duration_seconds histogram$/m)
  assert.equal(sample(text, 'videovault_http_request_duration_seconds_count', 'method="GET",route="/api/about"'), 3)
  assert.equal(sample(text, 'videovault_http_request_duration_seconds_count', 'method="GET",route="/api/videos/:videoId"'), 1)
  assert.equal(sample(text, 'videovault_http_request_duration_seconds_count', 'method="GET",route="unrouted"'), 1)
  // Nothing a request carried in its path reaches the label set.
  assert.doesNotMatch(text, /v_secret123|v_secret789|does-not-exist/)

  // A Prometheus histogram: the bounds in order, every bucket cumulative, +Inf
  // equal to the count — the shape histogram_quantile needs for a P95.
  const about = histogram(text, 'method="GET",route="/api/about"')
  assert.deepEqual(about.map(([bound]) => bound), ['0.005', '0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5', '10', '30', '60', '300', '+Inf'])
  const counts = about.map(([, count]) => count)
  assert.equal(counts[counts.length - 1], 3)
  for (let index = 1; index < counts.length; index++) assert.ok(counts[index] >= counts[index - 1], 'buckets are cumulative')
  const sum = sample(text, 'videovault_http_request_duration_seconds_sum', 'method="GET",route="/api/about"')
  assert.ok(Number.isFinite(sum) && sum >= 0, 'the sum is a non-negative number of seconds')
})

test('/api/metrics exports the gauges a monitor needs, and a scrape does no work', async t => {
  const f = await fixture(t)
  let text = (await f.server.request('GET', '/api/metrics')).text
  for (const name of [
    'videovault_data_disk_free_bytes', 'videovault_data_disk_total_bytes', 'videovault_transcode_queue_pending',
    'videovault_transcode_queue_running', 'videovault_transcode_failures', 'videovault_transcode_hls_jobs_active',
    'videovault_transcode_remux_jobs_active', 'videovault_transcode_progress_entries', 'videovault_decode_failures',
    'videovault_process_start_time_seconds',
  ]) {
    assert.match(text, new RegExp(`^${name} [\\d.]+$`, 'm'), `${name} is missing`)
  }
  assert.ok(sample(text, 'videovault_data_disk_free_bytes') <= sample(text, 'videovault_data_disk_total_bytes'))
  assert.ok(Math.abs(sample(text, 'videovault_process_start_time_seconds') - Date.now() / 1000) < 60, 'the start time is this process')

  // No census has run: the timestamp says so, and no per-cache sample pretends
  // otherwise.
  assert.equal(sample(text, 'videovault_cache_census_timestamp_seconds'), 0)
  assert.doesNotMatch(text, /videovault_cache_bytes/)
  // A scrape reports the census, it does not start one: from a monitor's poll
  // that walk is seconds of blocked event loop on a large library.
  text = (await f.server.request('GET', '/api/metrics')).text
  assert.equal(sample(text, 'videovault_cache_census_timestamp_seconds'), 0)

  // The failure gauge follows the live queue state.
  f.server.test.convertFailures.push({ videoId: 'v1', name: 'clip.mp4', reason: 'fixture', at: Date.now() })
  try {
    text = (await f.server.request('GET', '/api/metrics')).text
    assert.equal(sample(text, 'videovault_transcode_failures'), 1)
  } finally {
    f.server.test.convertFailures.pop()
  }

  // Whoever does run the census — a settings page, the daily backup — the next
  // scrape reports it.
  const thumbs = path.join(f.root, 'data', 'thumbnails')
  fs.mkdirSync(thumbs, { recursive: true })
  fs.writeFileSync(path.join(thumbs, 'v_abcd1234.jpg'), Buffer.alloc(2048, 1))
  f.server.test.collectCacheStats()
  text = (await f.server.request('GET', '/api/metrics')).text
  assert.equal(sample(text, 'videovault_cache_bytes', 'cache="thumbnails"'), 2048)
  assert.equal(sample(text, 'videovault_cache_files', 'cache="thumbnails"'), 1)
  assert.ok(sample(text, 'videovault_cache_census_timestamp_seconds') > 0)
})

const listedTotal = async server => JSON.parse((await server.request('GET', '/api/videos?limit=500')).text).data.total
const scrape = async server => (await server.request('GET', '/api/metrics')).text

async function addScanPaths(server, dirs) {
  for (const dir of dirs) {
    const added = await server.request('POST', '/api/scan-paths', { body: { path: dir } })
    assert.ok(added.status < 300, added.text)
  }
}

test('videos_total counts what /api/videos lists: an offline disk is not in it', async t => {
  const root = makeProject()
  let server = await startServer(root)
  t.after(async () => {
    try { await server?.stop() } finally {
      removeProject(root)
    }
  })
  const online = path.join(root, 'media-online')
  const offline = path.join(root, 'media-offline')
  for (const dir of [online, offline]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'clip.mp4'), Buffer.alloc(512, 1))
  }
  await addScanPaths(server, [online, offline])
  assert.equal(await listedTotal(server), 2)
  assert.equal(sample(await scrape(server), 'videovault_videos_total'), 2)

  // The disk goes away, and the monitor asks before anybody reloads the
  // library: the rows held in memory are stale, so the count is derived from
  // the snapshot by the listing's rule — only a root that is online is
  // browsable. The snapshot keeps its videos (their thumbnails and records
  // must survive); the listing, and the metric, do not.
  fs.rmSync(offline, { recursive: true, force: true })
  let text = await scrape(server)
  assert.equal(sample(text, 'videovault_videos_total'), 1)
  assert.equal(sample(text, 'videovault_scan_paths_unreachable'), 1)
  assert.equal(Object.keys(server.test.getSnapshot()).length, 2, 'the snapshot carries the offline disk forward')
  assert.equal(await listedTotal(server), 1)
  assert.equal(sample(await scrape(server), 'videovault_videos_total'), 1)

  // A restart with the disk still gone: the first scrape arrives before any
  // listing has built the rows in this process.
  await server.stop()
  server = await startServer(root)
  assert.equal(Object.keys(server.test.getSnapshot()).length, 2, 'the snapshot still carries the offline disk')
  text = await scrape(server)
  assert.equal(sample(text, 'videovault_videos_total'), 1)
  assert.equal(sample(text, 'videovault_scan_paths_unreachable'), 1)
  assert.equal(await listedTotal(server), 1)
})

test('videos_total leaves out a locked subfolder too, like the listing does', async t => {
  const overlay = makeFsOverlay()
  const f = await fixture(t, {}, overlay)
  const home = path.join(f.root, 'media-home')
  const removable = path.join(f.root, 'media-removable')
  const locked = path.join(home, 'locked')
  for (const [file, fill] of [[path.join(home, 'keeper.mp4'), 1], [path.join(locked, 'hidden.mp4'), 2], [path.join(removable, 'clip.mp4'), 3]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.alloc(512, fill))
  }
  await addScanPaths(f.server, [home, removable])
  assert.equal(await listedTotal(f.server), 3)

  // The subfolder locks, then the library is reloaded because a file arrived
  // on the other disk. The walk skips the locked subtree and keeps its video
  // in the snapshot; the listing and the rows in memory agree.
  overlay.block(locked)
  fs.writeFileSync(path.join(removable, 'clip2.mp4'), Buffer.alloc(512, 4))
  assert.equal(await listedTotal(f.server), 3)
  assert.equal(sample(await scrape(f.server), 'videovault_videos_total'), 3)
  assert.equal(Object.keys(f.server.test.getSnapshot()).length, 4, 'the snapshot carries the locked subtree forward')

  // Now the removable disk goes away and the monitor asks first: neither the
  // disk's videos nor the locked subfolder's are counted.
  fs.rmSync(removable, { recursive: true, force: true })
  assert.equal(sample(await scrape(f.server), 'videovault_videos_total'), 1)
  assert.equal(await listedTotal(f.server), 1)
})

test('the backup timestamps survive a restart', async t => {
  const root = makeProject()
  let server = await startServer(root)
  t.after(async () => {
    try { await server?.stop() } finally {
      removeProject(root)
    }
  })
  let text = (await server.request('GET', '/api/metrics')).text
  assert.equal(sample(text, 'videovault_last_backup_timestamp_seconds'), 0, 'no backup exists yet')

  const backupPath = server.test.backupDatabaseFile()
  assert.ok(backupPath, 'a backup was published')
  const [, year, month, day, hour, minute, second] = /videovault\.db\.bak-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})/.exec(path.basename(backupPath))
  const published = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) / 1000
  // An older file, and a legacy JSON backup from the future, must not answer
  // for the newest database backup.
  fs.writeFileSync(path.join(root, 'data', 'videovault.db.bak-2020-01-01-00-00-00'), 'older')
  fs.writeFileSync(path.join(root, 'data', 'app-data.json.bak-2099-01-01-00-00-00'), 'legacy')

  await server.stop()
  server = await startServer(root)
  text = (await server.request('GET', '/api/metrics')).text
  // The process has backed up nothing; the disk has.
  assert.equal(sample(text, 'videovault_last_backup_timestamp_seconds'), published)
  assert.equal(sample(text, 'videovault_last_backup_verified_timestamp_seconds'), published)
})

const SCRAPE_TOKEN = 'scrape-token-0123456789abcdef'
const LAN = { remoteAddress: '192.168.1.50' }
const bearer = token => ({ ...LAN, headers: { Authorization: `Bearer ${token}` } })

test('a scrape token lets a monitor on another machine read metrics, and nothing else', async t => {
  const open = await fixture(t, { VIDEOVAULT_METRICS_TOKEN: SCRAPE_TOKEN })
  assert.equal((await open.server.request('GET', '/api/metrics', LAN)).status, 403, 'no token, no metrics')
  assert.equal((await open.server.request('GET', '/api/metrics', bearer('wrong-token-0000000000'))).status, 403)
  const scraped = await open.server.request('GET', '/api/metrics', bearer(SCRAPE_TOKEN))
  assert.equal(scraped.status, 200, scraped.text)
  assert.match(scraped.text, /^videovault_up 1$/m)
  // A token in a URL ends up in every log along the way; the query string is
  // deliberately not a place the server looks for it.
  assert.equal((await open.server.request('GET', `/api/metrics?token=${SCRAPE_TOKEN}`, LAN)).status, 403)

  // With an access password set, the gate is what stops an outsider: 401,
  // not the route's 403. The token has to be honoured there, or a monitor on
  // another machine could never reach the route that checks it.
  const locked = await fixture(t, { VIDEOVAULT_PASSWORD: 'household-secret', VIDEOVAULT_METRICS_TOKEN: SCRAPE_TOKEN })
  assert.equal((await locked.server.request('GET', '/api/metrics', LAN)).status, 401)
  assert.equal((await locked.server.request('GET', '/api/metrics', bearer('wrong-token-0000000000'))).status, 401)
  const through = await locked.server.request('GET', '/api/metrics', bearer(SCRAPE_TOKEN))
  assert.equal(through.status, 200, through.text)
  // And nothing else: one read-only route is all it opens.
  assert.equal((await locked.server.request('GET', '/api/videos?limit=1', bearer(SCRAPE_TOKEN))).status, 401)
  assert.equal((await locked.server.request('POST', '/api/scan-paths', { ...bearer(SCRAPE_TOKEN), body: { path: locked.root } })).status, 401)
  assert.equal((await locked.server.request('POST', '/api/metrics', bearer(SCRAPE_TOKEN))).status, 401)

  // Too short to be a credential: ignored, and the endpoint stays closed.
  const weak = await fixture(t, { VIDEOVAULT_PASSWORD: 'household-secret', VIDEOVAULT_METRICS_TOKEN: 'too-short' })
  assert.equal((await weak.server.request('GET', '/api/metrics', bearer('too-short'))).status, 401)
})

// The shipped scrape config and alert rules are only worth shipping while
// they agree with what the server exports. A renamed metric would otherwise
// leave a rule that silently never fires.
test('the shipped alert rules name only metrics the server exports', () => {
  const alerts = fs.readFileSync(path.join(projectRoot, 'deploy', 'alerts.yml'), 'utf8')
  const scrape = fs.readFileSync(path.join(projectRoot, 'deploy', 'prometheus.yml'), 'utf8')
  const source = fs.readFileSync(path.join(__dirname, 'routes', 'observability.ts'), 'utf8')
  const exported = new Set([...source.matchAll(/'(videovault_[a-z_]+)'/g)].map(match => match[1]))
  const referenced = new Set([...alerts.matchAll(/videovault_[a-z_]+/g)].map(match => match[0]))
  assert.ok(referenced.size > 0)
  for (const name of referenced) assert.ok(exported.has(name), `${name} is used by an alert rule but not exported`)

  // The five the review asked for, and nothing named by accident.
  const alertNames = [...alerts.matchAll(/^ {6}- alert: (\w+)$/gm)].map(match => match[1])
  for (const required of ['VideoVaultDown', 'VideoVaultDatabaseNotWritable', 'VideoVaultScanPathUnreachable', 'VideoVaultBackupStale', 'VideoVaultMemoryGrowing']) {
    assert.ok(alertNames.includes(required), `${required} is missing`)
  }
  assert.match(scrape, /^ {4}metrics_path: \/api\/metrics$/m)
  assert.match(scrape, /videovault-alerts\.yml/)

  // The P95 rule must not read playback as slowness: the two long transfers
  // that sit under /api are taken out by a regex, and it has to match them —
  // and leave the ordinary calls alone.
  const excluded = /route!~"([^"]+)"/.exec(alerts)?.[1]
  assert.ok(excluded, 'the slow-API rule excludes the long-lived /api routes')
  const exclusion = new RegExp(`^(?:${excluded})$`)
  for (const route of ['/api/share/AbCd1234/stream', '/api/videos/v_abcd1234/offline-file']) {
    assert.match(route, exclusion, `${route} is an hour-long transfer, not a slow call`)
  }
  for (const route of ['/api/videos', '/api/videos/v_abcd1234/progress', '/api/videos/v_abcd1234/offline-status']) {
    assert.doesNotMatch(route, exclusion, `${route} is an ordinary API call`)
  }

  // Structure, when a YAML parser happens to be installed (js-yaml arrives
  // with eslint; it is not a dependency of this project, so this part is
  // skipped rather than failed where it is absent).
  let yaml = null
  try { yaml = projectRequire('js-yaml') } catch { /* no parser available */ }
  if (yaml) {
    const rules = yaml.load(alerts).groups.flatMap(group => group.rules)
    assert.equal(rules.length, alertNames.length)
    for (const rule of rules) {
      assert.match(rule.expr, /\b(up\{|videovault_)/, `${rule.alert} reads a VideoVault series`)
      assert.match(rule.for, /^\d+[smh]$/, `${rule.alert} waits before firing`)
      assert.ok(rule.labels.severity, `${rule.alert} carries a severity`)
      assert.ok(rule.annotations.summary && rule.annotations.description, `${rule.alert} explains itself`)
    }
    const job = yaml.load(scrape).scrape_configs[0]
    assert.equal(job.job_name, 'videovault')
    assert.equal(job.metrics_path, '/api/metrics')
    assert.deepEqual(job.static_configs[0].targets, ['127.0.0.1:3001'])
    assert.equal(job.static_configs[0].labels.instance, 'videovault')
  }
})

// The routes a PromQL regex stands for: one per top-level alternative of each
// group. "/api/(share/[^/]+/stream|videos/[^/]+/offline-file)" gives the two.
// Groups are split from the outside in, so deeper ones survive intact.
function expandedAlternatives(pattern) {
  const open = pattern.indexOf('(')
  if (open === -1) return pattern.split('|')
  const close = pattern.lastIndexOf(')')
  const head = pattern.slice(0, open)
  const tail = pattern.slice(close + 1)
  return pattern.slice(open + 1, close).replace(/^\?:/, '').split('|')
    .flatMap(body => expandedAlternatives(`${head}${body}${tail}`))
}

// Where a rule goes silent without an error is its selector: a label spelled
// another way, or an exclusion written for a route that has since been
// renamed, parses cleanly and matches nothing forever. So the selectors are
// read off each expression and checked against the two things that are real
// — what a scrape of this server returns, and the paths its routes were
// registered with. (promtool cannot do this: it has no idea what the server
// exports. What it can do — whether a rule fires, how long it waits, what it
// prints — is deploy/alerts.test.yml's half.)
test('the shipped alert rules select on labels and routes that exist', async t => {
  const f = await fixture(t)
  for (let attempt = 0; attempt < 2; attempt++) await f.server.request('GET', '/api/about')
  const exposition = await scrape(f.server)
  const alerts = fs.readFileSync(path.join(projectRoot, 'deploy', 'alerts.yml'), 'utf8')
  const scrapeConfig = fs.readFileSync(path.join(projectRoot, 'deploy', 'prometheus.yml'), 'utf8')
  const jobName = /^\s*-?\s*job_name:\s*(\S+)/m.exec(scrapeConfig)?.[1]
  assert.ok(jobName, 'the scrape config names its job')
  const routes = f.server.routeTemplates()
  assert.ok(routes.includes('/api/videos/:videoId/offline-file'), 'the server registers the offline-file route')

  // What a scrape really carries: the label names on each metric's samples.
  const exportedLabels = new Map()
  for (const line of exposition.split('\n')) {
    const match = /^([a-z_]+)(?:\{([^}]*)\})? \S+$/.exec(line)
    if (!match) continue
    const names = exportedLabels.get(match[1]) ?? new Set()
    for (const label of match[2]?.matchAll(/([a-z_]+)="/g) ?? []) names.add(label[1])
    exportedLabels.set(match[1], names)
  }
  assert.ok(exportedLabels.get('videovault_http_request_duration_seconds_bucket')?.has('route'), 'the histogram carries a route label')
  // The labels the scrape attaches to every series, whichever metric it is.
  const attachedByScrape = new Set(['job', 'instance'])

  // The expression of one rule: an inline value, or the indented block that
  // follows `expr: |` (continuation lines may be indented further).
  const expressionOf = rule => {
    const lines = rule.split('\n')
    const at = lines.findIndex(line => /^\s*expr:/.test(line))
    const inline = lines[at].replace(/^\s*expr:\s*\|?\s*/, '')
    const block = []
    for (const line of lines.slice(at + 1)) {
      if (/^\s{10,}\S/.test(line)) block.push(line)
      else break
    }
    return [inline, ...block].join('\n')
  }
  // PromQL regexes are anchored; a JavaScript one is not, so it is here.
  const anchored = pattern => new RegExp(`^(?:${pattern})$`)

  const rules = alerts.split(/\n {6}- alert: /).slice(1)
  assert.ok(rules.length >= 5)
  for (const rule of rules) {
    const name = /^(\w+)/.exec(rule)[1]
    const expression = expressionOf(rule)
    // Every series a rule reads is scoped to this job — otherwise the rule
    // follows whichever job exports a like-named metric — and every
    // VideoVault series in it exists in a scrape of this server. `up` is the
    // one series Prometheus synthesises itself.
    const mentions = [...expression.matchAll(/\b(videovault_[a-z_]+|up)(\{[^}]*\})?/g)]
    assert.ok(mentions.length > 0, `${name} reads a series`)
    for (const [mention, metric, selector] of mentions) {
      if (metric !== 'up') assert.ok(exportedLabels.has(metric), `${name}: a scrape of this server does not export ${metric}`)
      assert.ok(selector, `${name}: ${mention} has no selector; it must name the job`)
      assert.match(selector, new RegExp(`\\bjob="${jobName}"`), `${name}: ${mention} must select job="${jobName}", the job the scrape config defines`)
      for (const [, label] of selector.matchAll(/([a-z_]+)\s*(?:!=|!~|=~|=)\s*"/g)) {
        assert.ok(
          attachedByScrape.has(label) || exportedLabels.get(metric)?.has(label),
          `${name}: ${mention} selects a label "${label}" that is on none of its samples`,
        )
      }
    }
    for (const [, pattern] of expression.matchAll(/\broute=~"([^"]+)"/g)) {
      assert.ok(routes.some(route => anchored(pattern).test(route)), `${name}: route=~"${pattern}" matches no route the server registers`)
    }
    // An exclusion has to keep matching the routes it was written for: rename
    // one of them and an hour-long download is back inside the P95.
    for (const [, pattern] of expression.matchAll(/\broute!~"([^"]+)"/g)) {
      for (const alternative of expandedAlternatives(pattern)) {
        assert.ok(routes.some(route => anchored(alternative).test(route)), `${name}: "${alternative}" excludes a route the server does not register`)
      }
    }
  }
})
