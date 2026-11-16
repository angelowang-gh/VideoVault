'use strict'

// Regression tests for the viewer/manager/host capability matrix:
//  - host: local requests keep everything (covered everywhere else);
//  - manager: sign-in with the manager password (or any sign-in while no
//    manager password exists — the single-password status quo) unlocks every
//    library-organizing write;
//  - viewer: the plain access password is read-only plus the personal slice —
//    watch progress, profile switching and per-profile rating/favorite.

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-cap-'))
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

test('without a manager password every sign-in stays a manager (status quo)', async t => {
  const f = await fixture(t)
  const access = await f.server.request('POST', '/auth/password', { body: { password: 'open' } })
  assert.equal(access.status, 200)

  const status = await f.server.request('GET', '/auth/status')
  assert.equal(status.body.data.managerPasswordEnabled, false)

  const cookie = await login(f.server, 'open')
  const version = await f.server.request('GET', '/api/library-version', {
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(version.body.data.capability, 'manager', 'single-password deployments keep full editing')

  // A library-organizing write succeeds.
  const created = await f.server.request('POST', '/api/collections', {
    body: { name: 'Family picks' },
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(created.status, 200, created.text)
})

test('a viewer session can browse and keep personal data but cannot organize the library', async t => {
  const f = await fixture(t)
  await enablePasswords(f.server, 'open', 'manage')
  const cookie = await login(f.server, 'open')

  const version = await f.server.request('GET', '/api/library-version', {
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(version.body.data.capability, 'viewer')
  assert.equal(version.body.data.managerPasswordEnabled, true)

  // Personal slice: progress, watched and per-profile rating/favorite all land.
  const progress = await f.server.request('PUT', `/api/videos/${f.id}/progress`, {
    body: { position: 40, duration: 100 },
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(progress.status, 200, progress.text)

  const personal = await f.server.request('PUT', `/api/videos/${f.id}/meta`, {
    body: { rating: 5, favorite: true },
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(personal.status, 200, personal.text)
  assert.equal(personal.body.data.rating, 5)
  assert.equal(f.server.state.getState().profileVideoMeta[`default:${f.id}`]?.rating, 5)

  const switched = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: 'default' },
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(switched.status, 200, switched.text)

  // Shared-library writes are refused with the manager message.
  const refusals = [
    ['POST', '/api/collections', { name: 'Sneaky' }],
    ['PUT', `/api/videos/${f.id}/meta`, { synopsis: 'viewer cannot edit shared fields' }],
    ['PUT', `/api/videos/${f.id}/classification`, { tagIds: [], meta: {} }],
    ['PUT', `/api/videos/${f.id}/tags`, { tagIds: [] }],
    ['POST', '/api/videos/batch-meta', { updates: {} }],
    ['POST', '/api/tags', { name: 'Sneaky tag' }],
    ['PUT', '/api/countries', { countries: [] }],
  ]
  for (const [method, route, body] of refusals) {
    const response = await f.server.request(method, route, {
      body, remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
    })
    assert.equal(response.status, 403, `${method} ${route}: ${response.text}`)
    assert.match(response.text, /manager password/, `${method} ${route} names the missing role`)
  }

  // Face organization is manager territory too.
  const faceWrite = await f.server.request('POST', '/api/faces/match', {
    body: { descriptor: [0.1] },
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(faceWrite.status, 403, faceWrite.text)
})

test('a manager session unlocks library organization but not host-only surfaces', async t => {
  const f = await fixture(t)
  await enablePasswords(f.server, 'open', 'manage')
  const cookie = await login(f.server, 'manage')

  const version = await f.server.request('GET', '/api/library-version', {
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(version.body.data.capability, 'manager')

  const created = await f.server.request('POST', '/api/collections', {
    body: { name: 'Organized' },
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(created.status, 200, created.text)

  const sharedMeta = await f.server.request('PUT', `/api/videos/${f.id}/meta`, {
    body: { synopsis: 'manager can edit shared fields' },
    remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
  })
  assert.equal(sharedMeta.status, 200, sharedMeta.text)

  // Host-only surfaces still refuse a manager session: they touch the
  // filesystem or the password store, which no remote session may do.
  const hostOnly = [
    ['POST', '/api/scan-paths', { path: 'D:\\nowhere' }],
    ['POST', '/api/videos/batch-delete', { videoIds: [f.id] }],
    ['POST', '/auth/manager-password', { password: 'new-secret' }],
  ]
  for (const [method, route, body] of hostOnly) {
    const response = await f.server.request(method, route, {
      body, remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server) },
    })
    assert.equal(response.status, 403, `${method} ${route}: ${response.text}`)
    assert.match(response.text, /local clients/, `${method} ${route} stays host-only`)
  }
})
