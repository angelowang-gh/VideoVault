'use strict'

// Subtitle upload route: the file lands next to the video (sidecar scan
// picks it up with no extra state), the name stays inside the video folder,
// and the write is manager-only. Content is normalized to UTF-8 on write.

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-subup-'))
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



test('subtitle upload writes a UTF-8 sidecar next to the video; viewer is refused', async t => {
  const f = await fixture(t)
  await enablePasswords(f.server, "open", "manage")
  const viewer = await login(f.server, "open")
  const manager = await login(f.server, "manage")
  const payload = {
    filename: 'movie.chs.srt',
    contentBase64: Buffer.from('1' + String.fromCharCode(10) + '00:00:01,000 --> 00:00:02,000' + String.fromCharCode(10) + 'hello' + String.fromCharCode(10)).toString('base64'),
  }
  const refused = await f.server.request("POST", `/api/videos/${f.id}/subtitles`, {
    body: payload, remoteAddress: LAN_CLIENT, headers: { Cookie: viewer, Origin: originOf(f.server) },
  })
  assert.equal(refused.status, 403, refused.text)

  const ok = await f.server.request("POST", `/api/videos/${f.id}/subtitles`, {
    body: payload, remoteAddress: LAN_CLIENT, headers: { Cookie: manager, Origin: originOf(f.server) },
  })
  assert.equal(ok.status, 200, ok.text)
  const expected = path.join(path.dirname(f.videoPath), "clip.chs.srt")
  assert.equal(ok.body.data.filename, "clip.chs.srt")
  assert.equal(fs.existsSync(expected), true, "the sidecar lands next to the video")
  // The upload normalizes to UTF-8: the stored bytes round-trip.
  assert.equal(fs.readFileSync(expected, "utf8").includes("hello"), true)

  // A traversal-flavored name is refused outright.
  const evil = await f.server.request("POST", `/api/videos/${f.id}/subtitles`, {
    body: { ...payload, filename: "../evil.srt" }, remoteAddress: LAN_CLIENT, headers: { Cookie: manager, Origin: originOf(f.server) },
  })
  assert.equal(evil.status, 400, evil.text)
  const wrongType = await f.server.request("POST", `/api/videos/${f.id}/subtitles`, {
    body: { ...payload, filename: "movie.txt" }, remoteAddress: LAN_CLIENT, headers: { Cookie: manager, Origin: originOf(f.server) },
  })
  assert.equal(wrongType.status, 400, wrongType.text)
})

// The route's 16 MB parser must be mounted BEFORE the global 2 MB json limit:
// a base64 subtitle ~4 MB wide used to die with a 413 at the global parser and
// never reach the route. The route's own 10 MB decoded-content cap stays.
test('a subtitle larger than the global 2mb body limit uploads fine', async t => {
  const f = await fixture(t)
  await enablePasswords(f.server, "open", "manage")
  const manager = await login(f.server, "manage")
  // ~3 MB of decoded content -> ~4 MB of base64 -> JSON body well over 2 MB.
  const bigContent = '1\n00:00:01,000 --> 00:00:02,000\n' + 'A'.repeat(3 * 1024 * 1024) + '\n'
  const payload = {
    filename: 'movie.big.srt',
    contentBase64: Buffer.from(bigContent, 'utf8').toString('base64'),
  }
  const ok = await f.server.request("POST", `/api/videos/${f.id}/subtitles`, {
    body: payload, remoteAddress: LAN_CLIENT, headers: { Cookie: manager, Origin: originOf(f.server) },
  })
  assert.equal(ok.status, 200, ok.text)
  // The upload keeps the uploaded name's tokens as variant markers
  // ("movie.big.srt" -> "clip.movie.big.srt").
  const expected = path.join(path.dirname(f.videoPath), "clip.movie.big.srt")
  assert.equal(ok.body.data.filename, "clip.movie.big.srt")
  assert.equal(fs.existsSync(expected), true, "the large sidecar lands next to the video")
})

// The 16 MB parser limit is real: content beyond the route's 10 MB cap passes
// the parsers and reaches the route's own validation instead of a transport
// error.
test('a subtitle beyond the 10mb route cap is refused by the route, not the parser', async t => {
  const f = await fixture(t)
  await enablePasswords(f.server, "open", "manage")
  const manager = await login(f.server, "manage")
  // ~11 MB decoded -> ~14.7 MB base64: over the route cap, under the parser cap.
  const hugeContent = 'x'.repeat(11 * 1024 * 1024)
  const payload = {
    filename: 'movie.huge.srt',
    contentBase64: Buffer.from(hugeContent, 'utf8').toString('base64'),
  }
  const refused = await f.server.request("POST", `/api/videos/${f.id}/subtitles`, {
    body: payload, remoteAddress: LAN_CLIENT, headers: { Cookie: manager, Origin: originOf(f.server) },
  })
  assert.equal(refused.status, 400, refused.text)
  assert.match(refused.text, /10 MB/)
})
