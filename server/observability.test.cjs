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

async function startServer(tempRoot) {
  let capturedApp
  const remotes = new Map()
  let requestNumber = 0
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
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

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-observability-'))
  // The bundle reads package.json from the working directory, exactly like a
  // packaged install. No build-info.json: that manifest would make startup
  // verify a dist/ tree the fixture does not have.
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'video-manager', version: '9.9.9' }))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  server = await startServer(root)
  return { server, root }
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
