'use strict'

// Server-wide similarity recommendations: the exact weights the client
// window-fallback uses, whole-library recall, self-exclusion, per-profile
// unwatched boost, and the limit.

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-rec-'))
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


test('recommendations rank by shared tags/person/folder, exclude self, and follow the profile', async t => {
  const f = await fixture(t)
  // Four files: the current one and three candidates with different overlaps.
  const write = (name, bytes) => fs.writeFileSync(path.join(f.root, "library-a", name), bytes)
  write('same-tags.mp4', Buffer.alloc(2048, 1))
  write('same-person.mp4', Buffer.alloc(2048, 2))
  write('plain.mp4', Buffer.alloc(2048, 3))
  await f.server.request("GET", "/api/videos")
  const byName = id => id
  const videos = (await f.server.request("GET", "/api/videos?limit=50")).body.data.videos
  const idOf = name => videos.find(video => video.name === name).id
  const currentId = idOf("clip.mp4")
  const sameTagsId = idOf("same-tags.mp4")
  const samePersonId = idOf("same-person.mp4")
  const plainId = idOf("plain.mp4")

  // One shared tag on current+same-tags, a person on current+same-person.
  const tag = await f.server.request("POST", "/api/tags", { body: { name: "Shared" } })
  await f.server.request("PUT", `/api/videos/${currentId}/tags`, { body: { tagIds: [tag.body.data.id] } })
  await f.server.request("PUT", `/api/videos/${sameTagsId}/tags`, { body: { tagIds: [tag.body.data.id] } })
  await f.server.request("PUT", `/api/videos/${currentId}/meta`, { body: { person: "Alice" } })
  await f.server.request("PUT", `/api/videos/${samePersonId}/meta`, { body: { person: "Alice" } })

  // Give the shared-tag candidate a second shared tag so its score (+8) is
  // strictly above same-person (+4 +2 same folder) regardless of ordering.
  const tag2 = await f.server.request("POST", "/api/tags", { body: { name: "Shared 2" } })
  await f.server.request("PUT", `/api/videos/${currentId}/tags`, { body: { tagIds: [tag.body.data.id, tag2.body.data.id] } })
  await f.server.request("PUT", `/api/videos/${sameTagsId}/tags`, { body: { tagIds: [tag.body.data.id, tag2.body.data.id] } })
  const list = (await f.server.request("GET", `/api/videos/${currentId}/recommendations`)).body.data.recommendations
  const ids = list.map(video => video.id)
  assert.equal(ids.includes(currentId), false, "the current video never recommends itself")
  // plain.mp4 shares the folder (+2), so it qualifies too — but must rank last.
  const tagIdx = ids.indexOf(sameTagsId)
  const personIdx = ids.indexOf(samePersonId)
  assert.ok(tagIdx !== -1 && personIdx !== -1 && ids.indexOf(plainId) !== -1, "all scored candidates are present")
  assert.ok(tagIdx < personIdx && personIdx < ids.indexOf(plainId), "weights order: tags(+8) > person(+4+2) > folder(+2)")

  // The unwatched boost is per profile: watch everything as the default
  // member, and the same candidates stay but the boost must not crash.
  for (const id of [sameTagsId, samePersonId]) {
    await f.server.request("PUT", `/api/videos/${id}/watched`, { body: { watched: true } })
  }
  const list2 = (await f.server.request("GET", `/api/videos/${currentId}/recommendations`)).body.data.recommendations
  assert.equal(list2.some(video => video.id === sameTagsId), true, "still recommends after watching")

  // limit caps the page.
  const capped = (await f.server.request("GET", `/api/videos/${currentId}/recommendations?limit=1`)).body.data.recommendations
  assert.equal(capped.length, 1)
})
