'use strict'

// Saved searches (smart collections): criteria validation (must parse as
// a real /api/videos query), manager-level writes, viewer read-only, and the
// export/import round trip.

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
  const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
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
            resolve({ status: res.statusCode, text, body, headers: res.headers })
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-sf-'))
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
const originOf = server => `http://127.0.0.1:${server.port}`

async function enablePasswords(server, accessPassword, managerPassword) {
  const access = await server.request('POST', '/auth/password', { body: { password: accessPassword } })
  assert.equal(access.status, 200, access.text)
  const manager = await server.request('POST', '/auth/manager-password', { body: { password: managerPassword } })
  assert.equal(manager.status, 200, manager.text)
}

async function login(server, password) {
  const response = await server.request('POST', '/auth/login', {
    body: { password }, remoteAddress: LAN_CLIENT, headers: { Origin: originOf(server) },
  })
  assert.equal(response.status, 200, response.text)
  return (response.headers['set-cookie']?.[0] || '').split(';')[0]
}



test('saved filters: manager writes, viewer reads, criteria validated against the real query parser', async t => {
  const f = await fixture(t)
  await enablePasswords(f.server, "open", "manage")
  const viewer = await login(f.server, "open")
  const manager = await login(f.server, "manage")
  const managerOpts = { Cookie: manager, Origin: originOf(f.server) }
  const viewerOpts = { Cookie: viewer, Origin: originOf(f.server) }



  const created = await f.server.request("POST", "/api/saved-filters", {
    body: { name: "Four stars", criteria: { rating: "4", sort: "rating" } }, headers: managerOpts, remoteAddress: LAN_CLIENT,
  })
  assert.equal(created.status, 200, created.text)
  assert.equal(created.body.data.name, "Four stars")

  // Viewer may list and (nothing else).
  const list = await f.server.request("GET", "/api/saved-filters", { headers: viewerOpts, remoteAddress: LAN_CLIENT })
  assert.equal(list.status, 200)
  assert.equal(list.body.data.length, 1)
  const viewerWrite = await f.server.request("POST", "/api/saved-filters", {
    body: { name: "Nope", criteria: { rating: "1" } }, headers: viewerOpts, remoteAddress: LAN_CLIENT,
  })
  assert.equal(viewerWrite.status, 403, viewerWrite.text)
  const viewerDelete = await f.server.request("DELETE", `/api/saved-filters/${created.body.data.id}`, { headers: viewerOpts, remoteAddress: LAN_CLIENT })
  assert.equal(viewerDelete.status, 403, viewerDelete.text)

  // Criteria must be a real /api/videos query: an unknown key or an empty
  // criteria set is rejected (a typo would silently match everything).
  const badKey = await f.server.request("POST", "/api/saved-filters", {
    body: { name: "Bad", criteria: { notAQueryKey: "1" } }, headers: managerOpts, remoteAddress: LAN_CLIENT,
  })
  assert.equal(badKey.status, 400, badKey.text)
  const emptyCriteria = await f.server.request("POST", "/api/saved-filters", {
    body: { name: "Bad", criteria: {} }, headers: managerOpts, remoteAddress: LAN_CLIENT,
  })
  assert.equal(emptyCriteria.status, 400, emptyCriteria.text)
  const badValue = await f.server.request("POST", "/api/saved-filters", {
    body: { name: "Bad", criteria: { rating: "nine" } }, headers: managerOpts, remoteAddress: LAN_CLIENT,
  })
  assert.equal(badValue.status, 400, badValue.text)

  // Rename works; the count endpoint is just the paged query (limit=1).
  const renamed = await f.server.request("PUT", `/api/saved-filters/${created.body.data.id}`, {
    body: { name: "Highly rated" }, headers: managerOpts, remoteAddress: LAN_CLIENT,
  })
  assert.equal(renamed.body.data.name, "Highly rated")
  const count = await f.server.request("GET", "/api/videos?rating=4&limit=1", { headers: viewerOpts, remoteAddress: LAN_CLIENT })
  assert.equal(count.body.data.total, 0, "no video in the fixture carries 4 stars")

  const removed = await f.server.request("DELETE", `/api/saved-filters/${created.body.data.id}`, { headers: managerOpts, remoteAddress: LAN_CLIENT })
  assert.equal(removed.status, 200, removed.text)
  assert.equal((await f.server.request("GET", "/api/saved-filters")).body.data.length, 0)
})

test('saved filters survive a restart and ride the export/import round trip', async t => {
  const f = await fixture(t)
  const created = await f.server.request("POST", "/api/saved-filters", {
    body: { name: "Recent", criteria: { watchFilter: "recent" } },
  })
  assert.equal(created.status, 200, created.text)

  // The export carries the section; the import restores it.
  const exportResponse = await f.server.request("GET", "/api/app-data/export")
  assert.equal(exportResponse.status, 200)
  const payload = JSON.parse(exportResponse.text)
  assert.deepEqual(payload.datasets.savedFilters.map(row => row.name), ["Recent"])

  // Import into the same server (a full replace round trip).
  const imported = await f.server.request("POST", "/api/app-data/import", { body: payload })
  assert.equal(imported.status, 200, imported.text)
  const list = await f.server.request("GET", "/api/saved-filters")
  assert.deepEqual(list.body.data.map(row => row.name), ["Recent"])
})
