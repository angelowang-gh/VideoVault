'use strict'

// Regression tests for the LAN write policy: metadata writes (classification,
// collections, progress...) are trusted from the host machine OR from
// same-origin clients — e.g. a phone using the SPA at http://192.168.x.x:3001 —
// while cross-origin forgeries (Origin not matching the request Host) and
// process-launching routes stay restricted.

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
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
// Compile the actual routes without importing the production port-3001 listener.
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
  const isolatedProcess = Object.create(process, { cwd: { value: () => tempRoot } })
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
    port: server.address().port,
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { body, headers, remoteAddress } = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
            }),
            ...headers,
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

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-lan-access-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const videoPath = path.join(dirA, 'clip.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(2048, 7))
  const id = generateVideoId(videoPath)
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: dirA } })
  assert.equal(scan.status, 200)
  const warm = await server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)
  return { root, id, videoPath, server }
}

const LAN_CLIENT = '192.168.1.50'
const CLASSIFY = id => ({ body: { tagIds: [], meta: { rating: 4, country: 'Japan' } } })
const ROUTE = id => `/api/videos/${id}/classification`

test('a LAN client can save tags and classification without an Origin header', async t => {
  const f = await fixture(t)
  const response = await f.server.request('PUT', ROUTE(f.id), {
    ...CLASSIFY(f.id),
    remoteAddress: LAN_CLIENT,
  })
  assert.equal(response.status, 200, response.text)
  const meta = f.server.state.getState().videoMeta[f.id]
  assert.equal(meta.rating, 4, 'the LAN write must reach the database')
  assert.equal(meta.country, 'Japan')
})

test('a LAN client whose Origin matches the request Host is trusted', async t => {
  const f = await fixture(t)
  const response = await f.server.request('PUT', ROUTE(f.id), {
    ...CLASSIFY(f.id),
    remoteAddress: LAN_CLIENT,
    headers: { Origin: `http://127.0.0.1:${f.server.port}` },
  })
  assert.equal(response.status, 200, response.text)
})

test('a cross-origin forgery from a LAN client is rejected without saving', async t => {
  const f = await fixture(t)
  const response = await f.server.request('PUT', ROUTE(f.id), {
    ...CLASSIFY(f.id),
    remoteAddress: LAN_CLIENT,
    headers: { Origin: 'http://evil.example' },
  })
  assert.equal(response.status, 403, response.text)
  assert.match(response.body.error, /Video editing/)
  assert.equal(f.server.state.getState().videoMeta[f.id]?.rating, undefined, 'rejected writes must not save')
})

test('file-touching routes stay restricted to the host machine', async t => {
  const f = await fixture(t)
  const response = await f.server.request('POST', '/api/videos/batch-delete', {
    body: { videoIds: [f.id] },
    remoteAddress: LAN_CLIENT,
  })
  assert.equal(response.status, 403)
  assert.match(response.body.error, /only available to local clients/)
})

test('filesystem enumeration and scan-path changes stay host-only', async t => {
  const f = await fixture(t)
  const browse = await f.server.request('GET', '/api/browse-dir', { remoteAddress: LAN_CLIENT })
  assert.equal(browse.status, 403, 'a LAN client must not walk the server filesystem')
  assert.match(browse.body.error, /only available to local clients/)

  const add = await f.server.request('POST', '/api/scan-paths', {
    body: { path: f.root },
    remoteAddress: LAN_CLIENT,
  })
  assert.equal(add.status, 403)
  assert.match(add.body.error, /only available to local clients/)

  const remove = await f.server.request('DELETE', '/api/scan-paths', {
    body: { path: f.root },
    remoteAddress: LAN_CLIENT,
  })
  assert.equal(remove.status, 403)
  assert.match(remove.body.error, /only available to local clients/)
  assert.deepEqual([...f.server.state.getState().scanPaths], [path.join(f.root, 'library-a')], 'rejected changes must not touch the configured folders')

  // The host keeps full access to the same routes.
  const hostBrowse = await f.server.request('GET', '/api/browse-dir')
  assert.equal(hostBrowse.status, 200, hostBrowse.text)
  const hostAdd = await f.server.request('POST', '/api/scan-paths', { body: { path: f.root } })
  assert.equal(hostAdd.status, 200)
})
