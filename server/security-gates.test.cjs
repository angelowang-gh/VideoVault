'use strict'

// Regression tests for the security gates the round-25 review found missing:
//  - POST hls-prewarm, POST cast-token, POST offline-prepare and DELETE
//    offline-file carried no same-origin check, so a foreign page could drive
//    them from a LAN visitor's browser (prewarm reads no body at all, so a
//    plain cross-site <form> was enough to start an encoder run);
//  - GET /api/trash listed the original absolute path of every deleted file
//    for anyone, while every other trash route was host-only;
//  - LAN trust could be switched on in the app but never off.
// The rate-limit bucket behind two proxies lives in host-allowlist.test.cjs,
// the malformed share cookie in share-link.test.cjs.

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

async function startServer(tempRoot, env = {}) {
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
    env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0', ...env } },
  })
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
    request(method, route, { body, rawBody, headers, remoteAddress } = {}) {
      return new Promise((resolve, reject) => {
        // `rawBody` sends a pre-encoded payload with the caller's own
        // Content-Type (a cross-site form), `body` the JSON the SPA sends.
        const payload = rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body))
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              ...(rawBody === undefined ? { 'Content-Type': 'application/json' } : {}),
              'Content-Length': Buffer.byteLength(payload),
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

async function fixture(t, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-security-gates-'))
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
  server = await startServer(root, env)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: dirA } })
  assert.equal(scan.status, 200)
  const warm = await server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)
  const video = warm.body.data.videos.find(entry => entry.path === videoPath)
  assert.ok(video, 'the fixture video must be indexed')
  return { root, id: video.id, videoPath, server }
}

const LAN_CLIENT = '192.168.1.50'
// A page on another site, driving the visitor's browser: its Origin can never
// match the Host of the request it forged.
const FOREIGN_ORIGIN = 'http://evil.example:3001'
// An id that is well-formed but names nothing: a request that gets past the
// gates is answered 404, one stopped at a gate 403 — which is all these tests
// need to tell apart, and no encoder job is ever started.
const MISSING_ID = 'v_missing0'

// A cross-site <form action="http://<lan-ip>:3001/api/…">: a simple POST with
// no custom header, so the browser sends it without any preflight. Prewarm and
// cast-token read no body, so an empty form is all a foreign page needs.
const formPost = (headers = {}) => ({ rawBody: '', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers } })

const originOf = server => `http://127.0.0.1:${server.port}`
const SAME_ORIGIN_MESSAGE = /only available to the host machine or same-origin clients/

// The four writes, aimed at the fixture video. The expected status is what a
// request that passes every gate receives: cast-token mints for a real video,
// deleting an offline copy is idempotent, the other two look the video up.
const fourWrites = id => [
  ['POST', `/api/videos/${MISSING_ID}/hls-prewarm`, formPost(), 404],
  ['POST', `/api/videos/${id}/cast-token`, formPost(), 200],
  ['POST', `/api/videos/${MISSING_ID}/offline-prepare`, { body: {} }, 404],
  ['DELETE', `/api/videos/${id}/offline-file`, { body: {} }, 200],
]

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

test('a foreign page cannot drive the four writes from a password-less trusted LAN', async t => {
  const f = await fixture(t, { VIDEOVAULT_TRUST_LAN: '1' })
  for (const [method, route, body] of fourWrites(f.id)) {
    const forged = await f.server.request(method, route, {
      ...body, remoteAddress: LAN_CLIENT,
      headers: { ...body.headers, Origin: FOREIGN_ORIGIN, Referer: `${FOREIGN_ORIGIN}/watch.html` },
    })
    assert.equal(forged.status, 403, `${method} ${route} must refuse a foreign origin, got ${forged.status}`)
    assert.match(forged.body.error, SAME_ORIGIN_MESSAGE)
    // A LAN script that sends no Origin at all is no longer the SPA by omission.
    const headerless = await f.server.request(method, route, { ...body, remoteAddress: LAN_CLIENT })
    assert.equal(headerless.status, 403, `${method} ${route} without Origin must be refused`)
    assert.match(headerless.body.error, SAME_ORIGIN_MESSAGE)
  }

  // The explicit client header stays the opt-in every other write already
  // uses, so a script that declares itself is treated like the SPA.
  const declared = await f.server.request('POST', `/api/videos/${f.id}/cast-token`, {
    remoteAddress: LAN_CLIENT, headers: { 'X-VideoVault-Client': '1' },
  })
  assert.equal(declared.status, 200, declared.text)
  assert.ok(declared.body.data.token, 'a declared LAN client still gets its cast token')
})

test('the SPA on a LAN device gets through every gate of the four writes', async t => {
  // No password: the browser's Origin matches the Host it is talking to.
  const f = await fixture(t)
  for (const [method, route, body, expected] of fourWrites(f.id)) {
    const response = await f.server.request(method, route, {
      ...body, remoteAddress: LAN_CLIENT, headers: { ...body.headers, Origin: originOf(f.server) },
    })
    assert.equal(response.status, expected, `${method} ${route}: ${response.text}`)
  }

  // Behind a password the same requests carry the session cookie; a manager
  // session may do all four.
  const secured = await fixture(t)
  await enablePasswords(secured.server, 'open', 'manage')
  const manager = await login(secured.server, 'manage')
  for (const [method, route, body, expected] of fourWrites(secured.id)) {
    const response = await secured.server.request(method, route, {
      ...body, remoteAddress: LAN_CLIENT, headers: { ...body.headers, Origin: originOf(secured.server), Cookie: manager },
    })
    assert.equal(response.status, expected, `${method} ${route} as manager: ${response.text}`)
  }
})

test('with a password set, a foreign page is refused even with a session cookie, and viewers keep their role', async t => {
  const f = await fixture(t)
  await enablePasswords(f.server, 'open', 'manage')
  const viewer = await login(f.server, 'open')
  // Every request below is the SPA on a LAN device: session cookie plus the
  // browser's own Origin. The forged loop overrides the Origin.
  const withSession = (cookie, headers = {}) => ({ remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(f.server), ...headers } })

  // A stolen or shared session does not turn a foreign page into the SPA.
  for (const cookie of [viewer, await login(f.server, 'manage')]) {
    for (const [method, route, body] of fourWrites(f.id)) {
      const forged = await f.server.request(method, route, withSession(cookie, { ...body.headers, Origin: FOREIGN_ORIGIN }))
      assert.equal(forged.status, 403, `${method} ${route} with a session and a foreign origin: ${forged.text}`)
      assert.match(forged.body.error, SAME_ORIGIN_MESSAGE)
    }
  }

  // A viewer may warm what they are allowed to watch (the manifest GET starts
  // the identical job), and mint the token a TV needs to play it…
  const warmed = await f.server.request('POST', `/api/videos/${MISSING_ID}/hls-prewarm`, withSession(viewer, formPost().headers))
  assert.equal(warmed.status, 404, `prewarm passes the gates for a viewer: ${warmed.text}`)
  const minted = await f.server.request('POST', `/api/videos/${f.id}/cast-token`, withSession(viewer))
  assert.equal(minted.status, 200, minted.text)
  // …but an offline copy occupies a transcode slot, so it stays manager work.
  const prepared = await f.server.request('POST', `/api/videos/${MISSING_ID}/offline-prepare`, { ...withSession(viewer), body: {} })
  assert.equal(prepared.status, 403, prepared.text)
  assert.match(prepared.body.error, /manager password/)
  const removed = await f.server.request('DELETE', `/api/videos/${f.id}/offline-file`, { ...withSession(viewer), body: {} })
  assert.equal(removed.status, 403, removed.text)
  assert.match(removed.body.error, /manager password/)
})

test('the trash list is host-only: viewers, managers and password-less LAN clients get 403', async t => {
  // Without a password every LAN device is a manager — and still may not
  // enumerate the original paths of what the host deleted.
  const open = await fixture(t)
  const lanList = await open.server.request('GET', '/api/trash', { remoteAddress: LAN_CLIENT })
  assert.equal(lanList.status, 403, lanList.text)
  assert.match(lanList.body.error, /local clients/)
  assert.equal(lanList.body.data, undefined, 'a refused listing carries no items')
  assert.equal((await open.server.request('GET', '/api/trash')).status, 200, 'the host lists its own trash')

  // With passwords: a viewer and a manager session are both refused — the
  // listing is raised above the manager role, like purge-impact and restore.
  const secured = await fixture(t)
  await enablePasswords(secured.server, 'open', 'manage')
  for (const cookie of [await login(secured.server, 'open'), await login(secured.server, 'manage')]) {
    const response = await secured.server.request('GET', '/api/trash', {
      remoteAddress: LAN_CLIENT, headers: { Cookie: cookie, Origin: originOf(secured.server) },
    })
    assert.equal(response.status, 403, response.text)
    assert.match(response.body.error, /local clients/)
  }
  assert.equal((await secured.server.request('GET', '/api/trash')).status, 200)
})

test('LAN trust can be revoked from the host only; a password keeps the LAN signed in either way', async t => {
  const f = await fixture(t)
  assert.equal((await f.server.request('POST', '/auth/trust-lan', {})).status, 200)
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'exposure.json')), true, 'the decision is stored')

  // A LAN device — a manager while no password is set — cannot revoke it.
  const refused = await f.server.request('POST', '/auth/untrust-lan', {
    remoteAddress: LAN_CLIENT, headers: { Origin: originOf(f.server) },
  })
  assert.equal(refused.status, 403, refused.text)
  assert.equal((await f.server.request('GET', '/auth/status')).body.data.lanTrusted, true, 'the trust is untouched')

  const revoked = await f.server.request('POST', '/auth/untrust-lan', {})
  assert.equal(revoked.status, 200, revoked.text)
  assert.equal(revoked.body.data.lanTrusted, false)
  assert.equal(revoked.body.data.bindLoopback, true, 'no password: the listener returns to loopback')
  assert.match(revoked.body.data.message, /back to this machine only/)
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'exposure.json')), false, 'the stored decision is removed')
  const status = await f.server.request('GET', '/auth/status')
  assert.equal(status.body.data.lanTrusted, false)
  assert.equal(status.body.data.lanTrustedByEnv, false)

  // While a password is set the trust is latent: revoking it changes nothing
  // for LAN devices yet, and removing the password later stays closed.
  await enablePasswords(f.server, 'open', 'manage')
  await f.server.request('POST', '/auth/trust-lan', {})
  const latent = await f.server.request('POST', '/auth/untrust-lan', {})
  assert.equal(latent.body.data.bindLoopback, false, 'the password keeps the LAN open')
  assert.match(latent.body.data.message, /LAN devices still sign in/)
  const removed = await f.server.request('POST', '/auth/password', { body: { password: '' } })
  assert.equal(removed.body.data.bindLoopback, true, 'without the password and the trust the server is host-only again')
})

test('a trust forced by VIDEOVAULT_TRUST_LAN cannot be revoked in the app, and the answer says why', async t => {
  const f = await fixture(t, { VIDEOVAULT_TRUST_LAN: '1' })
  const status = await f.server.request('GET', '/auth/status')
  assert.equal(status.body.data.lanTrusted, true)
  assert.equal(status.body.data.lanTrustedByEnv, true, 'the settings page learns why it cannot offer the button')

  const answer = await f.server.request('POST', '/auth/untrust-lan', {})
  assert.equal(answer.status, 200, answer.text)
  assert.equal(answer.body.data.lanTrusted, true, 'the environment wins over the app')
  assert.match(answer.body.data.message, /VIDEOVAULT_TRUST_LAN/)
})
