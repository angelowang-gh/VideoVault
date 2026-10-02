'use strict'

// Regression tests for POST /api/videos/:videoId/open — the "open with the
// system player" fallback for files the browser cannot decode. The fake spawn
// captures the command so the tests prove exactly what would be launched
// without touching a real player or the desktop.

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
const sourcePath = path.join(__dirname, 'index.ts')
// Compile the actual routes without importing the production port-3001 listener.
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

// Captures every spawn instead of launching anything; children emit 'spawn'
// on the next tick like real processes do after a successful start.
function makeFakeSpawn(calls) {
  return (cmd, args, options) => {
    calls.push({ cmd, args, options })
    const child = new (projectRequire('events').EventEmitter)()
    child.unref = () => {}
    process.nextTick(() => child.emit('spawn'))
    return child
  }
}

async function startServer(tempRoot, behavior) {
  let capturedApp
  const remotes = new Map()
  let requestNumber = 0
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = Object.create(process, {
    cwd: { value: () => tempRoot },
    platform: { value: behavior.platform ?? process.platform },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'child_process' || id === 'node:child_process') {
        return { ...projectRequire('child_process'), spawn: makeFakeSpawn(behavior.spawnCalls) }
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
  // One-shot header lets fixtures spoof req.socket.remoteAddress, mirroring
  // how a LAN client would reach the endpoints.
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
    state: module.exports.__test,
    behavior,
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { body, rawBody, contentType, remoteAddress } = {}) {
      return new Promise((resolve, reject) => {
        const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body))
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': contentType ?? 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }),
            'x-fixture-request': key,
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let body = null
            try { body = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
            resolve({ status: res.statusCode, text, body })
          })
        })
        req.on('error', reject)
        req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t, { videoName = 'clip.mp4', platform } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-open-player-'))
  const behavior = { spawnCalls: [], platform }
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  const dirB = path.join(root, 'library-b')
  fs.mkdirSync(dirA)
  fs.mkdirSync(dirB)
  const videoPath = path.join(dirA, videoName)
  fs.writeFileSync(videoPath, Buffer.alloc(2048, 7))
  const id = generateVideoId(videoPath)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, { body })
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  server = await startServer(root, behavior)
  await api('POST', '/api/scan-paths', { path: dirA })
  await api('POST', '/api/scan-paths', { path: dirB })
  // Warm the library snapshot, mirroring a real session that has listed the library.
  await api('GET', '/api/videos')
  return { root, id, api, videoPath, dirA, dirB, behavior, server }
}

test('open launches cmd start with the video path and an empty title', async t => {
  const f = await fixture(t)
  const response = await f.server.request('POST', `/api/videos/${f.id}/open`, { body: {} })
  assert.equal(response.status, 200, response.text)
  assert.deepEqual(response.body, { success: true, data: null })

  assert.equal(f.behavior.spawnCalls.length, 1, 'exactly one process must be spawned')
  const { cmd, args, options } = f.behavior.spawnCalls[0]
  assert.equal(cmd, 'cmd.exe')
  // Spread into a host-realm array: values came from the VM context.
  assert.deepEqual([...args], ['/d', '/c', 'start', '""', `"${f.videoPath}"`])
  assert.equal(options.shell, false, 'cmd must be addressed directly, not through a shell')
  assert.equal(options.windowsVerbatimArguments, true, 'quoting is built into the args, not by node')
  assert.equal(options.detached, true)
  assert.equal(options.windowsHide, true)
  assert.deepEqual(options.stdio, 'ignore')
  assert.ok(fs.existsSync(f.videoPath), 'opening must not touch the source file')
})

test('open refuses remote clients, bad payloads, and unknown videos', async t => {
  const f = await fixture(t)

  const remote = await f.server.request('POST', `/api/videos/${f.id}/open`,
    { body: {}, remoteAddress: '192.0.2.15' })
  assert.equal(remote.status, 403)
  assert.deepEqual(remote.body, { success: false, error: 'Open is only available to local clients' })

  const notJson = await f.server.request('POST', `/api/videos/${f.id}/open`,
    { rawBody: 'C:/somewhere/video.mp4', contentType: 'text/plain' })
  assert.equal(notJson.status, 415)

  for (const route of ['/api/videos/not-an-id/open', '/api/videos/v_BAD/open']) {
    const bad = await f.server.request('POST', route, { body: {} })
    assert.equal(bad.status, 400, route)
    assert.equal(bad.body.success, false)
  }
  const withPayload = await f.server.request('POST', `/api/videos/${f.id}/open`,
    { body: { path: 'C:/somewhere/video.mp4' } })
  assert.equal(withPayload.status, 400, 'only an empty JSON object is accepted')

  const unknown = await f.server.request('POST', '/api/videos/v_nope/open', { body: {} })
  assert.equal(unknown.status, 404)

  assert.equal(f.behavior.spawnCalls.length, 0, 'rejected requests must not spawn anything')
  assert.ok(fs.existsSync(f.videoPath))
})

test('open reports missing files instead of spawning a player', async t => {
  const f = await fixture(t)
  fs.unlinkSync(f.videoPath)

  // loadData(true) rescans, so the deleted file usually drops the entry before
  // the existence check; either 404 branch means "nothing to open".
  const response = await f.server.request('POST', `/api/videos/${f.id}/open`, { body: {} })
  assert.equal(response.status, 404, response.text)
  assert.equal(response.body.success, false)
  assert.equal(f.behavior.spawnCalls.length, 0)
})

test('open is Windows-only', async t => {
  const f = await fixture(t, { platform: 'linux' })

  const response = await f.server.request('POST', `/api/videos/${f.id}/open`, { body: {} })
  assert.equal(response.status, 501, response.text)
  assert.deepEqual(response.body, { success: false, error: 'Opening with the system player is only supported on Windows' })
  assert.equal(f.behavior.spawnCalls.length, 0)
})
