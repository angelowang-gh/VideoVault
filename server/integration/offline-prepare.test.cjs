'use strict'

// Offline prepared copies (real ffmpeg): preparing a transcode through the
// convert queue lands a durable data/convert/<id>.offline.mp4 that survives
// the boot-time tmp sweep, is served whole through /offline-file, and is
// cleaned up (file + ready-list) by the DELETE the client sends after its
// download succeeded.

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
    __filename: path.join(__dirname, '../index.ts'),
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
  }, { filename: path.join(__dirname, '../index.ts'), timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  const closeDatabase = typeof module.exports.__closeDatabase === 'function' ? module.exports.__closeDatabase : null
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    port: server.address().port,
    async stop() {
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
          headers: payload === undefined ? {} : {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let body = null
            try { body = JSON.parse(text) } catch { body = { raw: text } }
            resolve({ status: res.statusCode, text, body, headers: res.headers })
          })
        })
        req.on('error', reject)
        req.setTimeout(30000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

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

async function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-offprep-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  for (const [name, maker] of Object.entries(files)) {
    const seedDir = path.join(os.tmpdir(), 'seed-offprep')
    fs.mkdirSync(seedDir, { recursive: true })
    fs.copyFileSync(maker(seedDir, name), path.join(dirA, name))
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

test('offline prepare transcodes into a durable copy, serves it, and DELETE cleans up', async t => {
  const f = await fixture(t, { 'clip.avi': makeMpeg4Avi })
  const id = f.idOf('clip.avi')
  const readyPath = path.join(f.dataDir, 'convert', `${id}.offline.mp4`)

  const prepare = await f.server.request('POST', `/api/videos/${id}/offline-prepare`, { body: {} })
  assert.equal(prepare.status, 200, prepare.text)

  const status = await pollUntil(
    () => f.server.request('GET', `/api/videos/${id}/offline-status`).then(r => r.body.data),
    data => data.ready || data.error,
  )
  assert.equal(status.ready, true, status.error ?? 'the transcode became ready')
  assert.equal(fs.existsSync(readyPath), true, 'the copy lives in data/convert')
  // The library must not discover the offline copy as a new video entry.
  const videos = (await f.server.request('GET', '/api/videos?limit=50')).body.data.videos
  assert.equal(videos.length, 1, 'the offline copy never becomes a library entry')

  const file = await f.server.request('GET', `/api/videos/${id}/offline-file`)
  assert.equal(file.status, 200)
  // streamFile does not set a content type — any binary answer with the
  // prepared bytes is what the offline downloader needs.
  assert.ok(file.body.raw.length > 0 || Buffer.isBuffer(file.body.raw), 'the prepared copy carries bytes')

  const removed = await f.server.request('DELETE', `/api/videos/${id}/offline-file`, { body: {} })
  assert.equal(removed.status, 200)
  assert.equal(fs.existsSync(readyPath), false, 'the server-side copy is gone')
  const afterDelete = await f.server.request('GET', `/api/videos/${id}/offline-status`)
  assert.equal(afterDelete.body.data.ready, false)
  assert.equal((await f.server.request('GET', `/api/videos/${id}/offline-file`)).status, 404)
})

test('the boot-time tmp sweep keeps offline copies, unlike plain convert tmps', async t => {
  // First boot: prepare nothing, but plant a fake "already ready" marker so
  // the restart's sweep has something to preserve.
  const f = await fixture(t, { 'clip.avi': makeMpeg4Avi })
  const id = f.idOf('clip.avi')
  await f.server.request('POST', `/api/videos/${id}/offline-prepare`, { body: {} })
  await pollUntil(
    () => f.server.request('GET', `/api/videos/${id}/offline-status`).then(r => r.body.data),
    data => data.ready,
  )
  assert.equal(fs.existsSync(path.join(f.dataDir, 'convert', `${id}.offline.mp4`)), true)

  // Restart: the sweep must not treat the durable copy as a half-written tmp.
  await f.server.stop()
  let server = await (async () => {
    const started = await startServer(f.root)
    await started.request('POST', '/api/scan-paths', { body: { path: f.dirA } })
    return started
  })()
  t.after(async () => { try { await server?.stop() } finally { /* root removed by the fixture hook */ } })
  const status = await server.request('GET', `/api/videos/${id}/offline-status`)
  assert.equal(status.body.data.ready, true, 'the offline copy survives the restart sweep')
  const files = fs.readdirSync(path.join(f.dataDir, 'convert'))
  assert.ok(files.includes(`${id}.offline.mp4`), 'the copy is still on disk')
  await server.stop()
})
