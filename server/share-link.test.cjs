'use strict'

// Read-only share links: a manager mints one, the recipient watches without an
// account, and the management endpoints stay manager-only. The public surface
// must also bypass the access-password gate (the token is the credential) while
// /api/shares stays gated.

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

async function startServer(tempRoot, extraEnv = {}) {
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
    env: { value: { ...process.env, ...extraEnv } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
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
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { headers, remoteAddress, body, rawBody } = {}) {
      return new Promise((resolve, reject) => {
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        // `rawBody` sends a pre-encoded payload (the standalone page posts a
        // real form), `body` the JSON used by the API tests.
        const payload = rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body))
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...headers,
            ...(payload === undefined ? {} : {
              ...(rawBody === undefined ? { 'Content-Type': 'application/json' } : {}),
              'Content-Length': Buffer.byteLength(payload),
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
            buffer: Buffer.concat(chunks),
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

async function fixture(t, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-share-'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'video-manager', version: '9.9.9' }))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videoPath = path.join(library, 'clip & sample.mp4')
  const bytes = Buffer.alloc(256 * 1024)
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
  fs.writeFileSync(videoPath, bytes)
  const id = generateVideoId(videoPath)
  server = await startServer(root, extraEnv)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: library } })
  assert.equal(scan.status, 200, scan.text)
  return { root, id, bytes, server, library }
}

test('a share link streams the video, then revocation closes every surface', async t => {
  const f = await fixture(t)
  const created = await f.server.request('POST', '/api/shares', {
    body: { videoId: f.id, expiresInDays: 7 },
  })
  assert.equal(created.status, 200, created.text)
  const share = JSON.parse(created.text).data
  assert.match(share.token, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(share.url, `/s/${share.token}`)
  assert.equal(share.name, 'clip & sample.mp4')
  assert.ok(share.expiresAt > Date.now() + 6 * 24 * 60 * 60 * 1000)

  // The raw token is returned once; the listing only carries identifiers.
  const list = await f.server.request('GET', '/api/shares')
  assert.equal(list.status, 200, list.text)
  const rows = JSON.parse(list.text).data
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, share.id)
  assert.equal(rows[0].videoId, f.id)
  assert.equal(list.text.includes(share.token), false)

  const meta = await f.server.request('GET', `/api/share/${share.token}`)
  assert.equal(meta.status, 200, meta.text)
  assert.equal(JSON.parse(meta.text).data.name, 'clip & sample.mp4')
  assert.equal(JSON.parse(meta.text).data.poster, false)

  const full = await f.server.request('GET', `/api/share/${share.token}/stream`)
  assert.equal(full.status, 200)
  assert.equal(full.headers['content-type'], 'video/mp4')
  assert.equal(full.headers['accept-ranges'], 'bytes')
  assert.deepEqual(full.buffer, f.bytes)

  const part = await f.server.request('GET', `/api/share/${share.token}/stream`, {
    headers: { Range: 'bytes=1000-1999' },
  })
  assert.equal(part.status, 206)
  assert.equal(part.headers['content-range'], `bytes 1000-1999/${f.bytes.length}`)
  assert.deepEqual(part.buffer, f.bytes.subarray(1000, 2000))

  const page = await f.server.request('GET', share.url)
  assert.equal(page.status, 200)
  assert.match(page.text, /clip &amp; sample\.mp4/, 'the title is HTML-escaped')
  assert.match(page.text, new RegExp(`/api/share/${share.token}/stream`))
  assert.match(page.text, /noindex/)

  // A poster that exists is advertised and served, without exposing its path.
  fs.mkdirSync(path.join(f.root, 'data', 'thumbnails'), { recursive: true })
  const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  fs.writeFileSync(path.join(f.root, 'data', 'thumbnails', `${f.id}.jpg`), posterBytes)
  const withPoster = await f.server.request('GET', `/api/share/${share.token}`)
  assert.equal(JSON.parse(withPoster.text).data.poster, true)
  const poster = await f.server.request('GET', `/api/share/${share.token}/poster`)
  assert.equal(poster.status, 200)
  assert.equal(poster.headers['content-type'], 'image/jpeg')
  assert.deepEqual(poster.buffer, posterBytes)

  const revoked = await f.server.request('DELETE', `/api/shares/${share.id}`)
  assert.equal(revoked.status, 200, revoked.text)
  assert.equal((await f.server.request('GET', `/api/share/${share.token}`)).status, 404)
  assert.equal((await f.server.request('GET', `/api/share/${share.token}/stream`)).status, 404)
  assert.equal((await f.server.request('GET', share.url)).status, 404)
  assert.equal(JSON.parse((await f.server.request('GET', '/api/shares')).text).data.length, 0)
})

test('share links bypass the access password; management stays gated', async t => {
  const f = await fixture(t, { VIDEOVAULT_PASSWORD: 'correct horse' })
  const created = await f.server.request('POST', '/api/shares', {
    body: { videoId: f.id, expiresInDays: 1 },
  })
  assert.equal(created.status, 200, created.text)
  const share = JSON.parse(created.text).data
  const lan = '192.168.1.50'

  // The recipient has no session: the token alone opens the page, metadata,
  // poster lookup and the range stream.
  assert.equal((await f.server.request('GET', share.url, { remoteAddress: lan })).status, 200)
  assert.equal((await f.server.request('GET', `/api/share/${share.token}`, { remoteAddress: lan })).status, 200)
  const part = await f.server.request('GET', `/api/share/${share.token}/stream`, {
    remoteAddress: lan, headers: { Range: 'bytes=0-99' },
  })
  assert.equal(part.status, 206)
  assert.deepEqual(part.buffer, f.bytes.subarray(0, 100))

  // Management never opens up: listing/creating/revoking still needs a manager.
  assert.equal((await f.server.request('GET', '/api/shares', { remoteAddress: lan })).status, 401)
  const create = await f.server.request('POST', '/api/shares', {
    remoteAddress: lan, body: { videoId: f.id },
  })
  assert.equal(create.status, 401)
  const revoke = await f.server.request('DELETE', `/api/shares/${share.id}`, { remoteAddress: lan })
  assert.equal(revoke.status, 401)
  assert.equal((await f.server.request('GET', `/api/share/${share.token}`, { remoteAddress: lan })).status, 200)
})

test('invalid links answer 404 everywhere', async t => {
  const f = await fixture(t)
  const bogus = 'A'.repeat(43)
  assert.equal((await f.server.request('GET', `/api/share/${bogus}`)).status, 404)
  assert.equal((await f.server.request('GET', `/api/share/${bogus}/stream`)).status, 404)
  assert.equal((await f.server.request('GET', `/s/${bogus}`)).status, 404)
})

test('a short share password is rate-limited instead of brute-forceable', async t => {
  const f = await fixture(t)
  const created = await f.server.request('POST', '/api/shares', {
    body: { videoId: f.id, expiresInDays: 1, password: '1234' },
  })
  assert.equal(created.status, 200, created.text)
  const share = JSON.parse(created.text).data

  // Without the grant cookie every read surface stays locked.
  const locked = await f.server.request('GET', `/api/share/${share.token}`)
  assert.equal(locked.status, 401)
  assert.equal(JSON.parse(locked.text).requiresPassword, true)
  assert.equal((await f.server.request('GET', `/api/share/${share.token}/stream`)).status, 401)

  // The bucket holds ten guesses: each wrong attempt is a plain rejection…
  for (let attempt = 1; attempt <= 10; attempt++) {
    const wrong = await f.server.request('POST', `/api/share/${share.token}/unlock`, {
      body: { password: '0000' },
    })
    assert.equal(wrong.status, 401, `attempt ${attempt} must be a plain rejection`)
  }
  // …and the next one is refused before the password is even compared, so a
  // 4-digit code cannot be enumerated by a script.
  const throttled = await f.server.request('POST', `/api/share/${share.token}/unlock`, {
    body: { password: '1234' },
  })
  assert.equal(throttled.status, 429)
  assert.match(JSON.parse(throttled.text).error, /Too many attempts/)
  assert.equal((await f.server.request('GET', `/api/share/${share.token}`)).status, 401, 'no grant may be issued')

  // The form path used by the standalone page is throttled the same way.
  const formThrottled = await f.server.request('POST', `/api/share/${share.token}/unlock`, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    rawBody: 'password=1234',
  })
  assert.equal(formThrottled.status, 303)
  assert.match(String(formThrottled.headers.location), /locked=1/)
})

// --- Share grants (the in-memory cookie set behind a password-protected link) ---

async function createLockedLink(f) {
  const created = await f.server.request('POST', '/api/shares', {
    body: { videoId: f.id, expiresInDays: 7, password: '1234' },
  })
  assert.equal(created.status, 200, created.text)
  return JSON.parse(created.text).data
}

// One unlock from one device: the guess throttle is per client, so a test that
// unlocks many times gives every request its own address.
async function unlock(f, token, client) {
  const response = await f.server.request('POST', `/api/share/${token}/unlock`, {
    body: { password: '1234' }, remoteAddress: client,
  })
  assert.equal(response.status, 200, response.text)
  const header = String(response.headers['set-cookie'])
  assert.match(header, /^vv_share_grant=/)
  return header.split(';')[0]
}

const readMeta = (f, token, cookie) => f.server.request('GET', `/api/share/${token}`, { headers: { Cookie: cookie } })

test('the right password opens a locked link through a grant bound to that link', async t => {
  const f = await fixture(t)
  const share = await createLockedLink(f)
  assert.equal((await readMeta(f, share.token, '')).status, 401, 'locked before the unlock')

  const unlocked = await f.server.request('POST', `/api/share/${share.token}/unlock`, { body: { password: '1234' } })
  assert.equal(unlocked.status, 200, unlocked.text)
  const header = String(unlocked.headers['set-cookie'])
  assert.match(header, /HttpOnly/)
  assert.match(header, /SameSite=Strict/)
  const cookie = header.split(';')[0]
  assert.equal((await readMeta(f, share.token, cookie)).status, 200)
  assert.equal((await f.server.request('GET', share.url, { headers: { Cookie: cookie } })).status, 200)

  // The grant opens exactly its own link: a forged value, and the same cookie
  // presented to a second link, are both refused.
  const other = await createLockedLink(f)
  assert.equal((await readMeta(f, other.token, cookie)).status, 401)
  assert.equal((await readMeta(f, share.token, `vv_share_grant=${share.id}.forged`)).status, 401)
})

test('a malformed grant cookie counts as no cookie instead of crashing the page', async t => {
  const f = await fixture(t)
  const share = await createLockedLink(f)
  const routes = [`/api/share/${share.token}`, `/api/share/${share.token}/poster`,
    `/api/share/${share.token}/stream`, share.url]
  // A bare '%', a truncated UTF-8 escape and a bad escape all make
  // decodeURIComponent throw; none may turn into a 500 on a public page.
  for (const value of ['%', '%E0%A4%A', 'abc%zz.']) {
    for (const route of routes) {
      const response = await f.server.request('GET', route, { headers: { Cookie: `vv_share_grant=${value}; other=1` } })
      assert.equal(response.status, 401, `${route} with cookie "${value}" must ask for the password, got ${response.status}`)
    }
  }

  // An undecodable cookie next to a working grant does not spoil the grant.
  const cookie = await unlock(f, share.token, '10.0.0.1')
  const mixed = await readMeta(f, share.token, `junk=%; ${cookie}`)
  assert.equal(mixed.status, 200, mixed.text)
})

test('the grant table is bounded: a cap per link, and no grant outlives its link', async t => {
  const f = await fixture(t)
  const share = await createLockedLink(f)
  // Fifty devices unlock, each from its own address.
  const cookies = []
  for (let i = 0; i < 50; i++) cookies.push(await unlock(f, share.token, `10.1.${Math.floor(i / 200)}.${(i % 200) + 1}`))
  assert.equal(f.server.state.shareGrantCount(), 50)

  // The fifty-first evicts the oldest grant: that browser is asked for the
  // password again, everything minted after it keeps working.
  const newest = await unlock(f, share.token, '10.9.0.1')
  assert.equal(f.server.state.shareGrantCount(), 50, 'the cap holds')
  assert.equal((await readMeta(f, share.token, cookies[0])).status, 401, 'the oldest grant is evicted')
  assert.equal((await readMeta(f, share.token, cookies[1])).status, 200)
  assert.equal((await readMeta(f, share.token, newest)).status, 200)

  // A revoked link takes its grants along at once.
  assert.equal((await f.server.request('DELETE', `/api/shares/${share.id}`)).status, 200)
  assert.equal(f.server.state.shareGrantCount(), 0, 'revoking drops the grants')

  // An expired link takes its grants along at the next read of the link list.
  const other = await createLockedLink(f)
  await unlock(f, other.token, '10.8.0.1')
  assert.equal(f.server.state.shareGrantCount(), 1)
  const stored = JSON.parse(f.server.state.select("SELECT value FROM settings WHERE key = 'shareLinks'")[0].value)
  stored[0].expiresAt = Date.now() - 1000
  f.server.state.exec("UPDATE settings SET value = ? WHERE key = 'shareLinks'", JSON.stringify(stored))
  assert.equal((await readMeta(f, other.token, '')).status, 404, 'the expired link is gone')
  assert.equal(f.server.state.shareGrantCount(), 0, 'and its grant went with it')
})
