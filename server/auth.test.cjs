'use strict'

// Regression tests for the access-password gate: with no password the server
// behaves exactly like the trusted-LAN setup (open reads, same-origin writes);
// with a password set, only the host machine and browsers holding a session
// cookie get through — API surfaces answer 401 JSON, document navigations
// bounce to /auth. A set password also pins DLNA off, since the DLNA protocol
// cannot authenticate a renderer.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

// The auth module adopts this variable at boot; tests manage passwords via
// the HTTP surface, so it must stay unset.
delete process.env.VIDEOVAULT_PASSWORD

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-auth-'))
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

async function enablePassword(server, password) {
  const response = await server.request('POST', '/auth/password', { body: { password } })
  assert.equal(response.status, 200, response.text)
  return response
}

async function login(server, password, remoteAddress) {
  const response = await server.request('POST', '/auth/login', { body: { password }, remoteAddress })
  const cookie = (response.headers['set-cookie']?.[0] || '').split(';')[0]
  return { response, cookie }
}

const LAN_CLIENT = '192.168.1.50'
const ROUTE = id => `/api/videos/${id}/classification`

test('without a password the server stays an open trusted-LAN setup', async t => {
  const f = await fixture(t)
  // The SPA pages with limit=500; the unpaginated legacy download is
  // host-only now, so LAN browse fixtures paginate like the real client.
  const browse = await f.server.request('GET', '/api/videos?limit=500', { remoteAddress: LAN_CLIENT })
  assert.equal(browse.status, 200, 'no password means LAN clients browse as before')
})

test('removing cors() means cross-origin readers get no ACAO header', async t => {
  const f = await fixture(t)
  const response = await f.server.request('GET', '/api/videos?limit=500', {
    headers: { Origin: 'http://evil.example' },
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers['access-control-allow-origin'], undefined,
    'a foreign page must not be able to read API responses')
})

test('a set password gates LAN reads, streams and writes behind 401', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')

  const browse = await f.server.request('GET', '/api/videos', { remoteAddress: LAN_CLIENT })
  assert.equal(browse.status, 401, browse.text)

  const stream = await f.server.request('GET', `/video-stream/${f.id}`, { remoteAddress: LAN_CLIENT })
  assert.equal(stream.status, 401)

  const thumb = await f.server.request('GET', `/api/thumbnails/${f.id}`, { remoteAddress: LAN_CLIENT })
  assert.equal(thumb.status, 401)

  // Same-origin trust no longer buys anything without a session.
  const write = await f.server.request('PUT', ROUTE(f.id), {
    body: { tagIds: [], meta: { rating: 5 } },
    remoteAddress: LAN_CLIENT,
    headers: { Origin: `http://127.0.0.1:${f.server.port}` },
  })
  assert.equal(write.status, 401, 'same-origin LAN clients still need a session')
})

test('a cast token unblocks exactly one video and nothing else', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')

  // The signed-in browser (here: the host) mints the token.
  const minted = await f.server.request('POST', `/api/videos/${f.id}/cast-token`)
  assert.equal(minted.status, 200, minted.text)
  const { token, expiresAt } = minted.body.data
  assert.ok(token && expiresAt > Date.now())

  // A TV without cookies can now fetch the media and its artwork.
  const stream = await f.server.request('GET', `/video-stream/${f.id}?token=${encodeURIComponent(token)}`, { remoteAddress: LAN_CLIENT })
  assert.equal(stream.status, 200, stream.text)
  const thumb = await f.server.request('GET', `/api/thumbnails/${f.id}?token=${encodeURIComponent(token)}`, { remoteAddress: LAN_CLIENT })
  assert.notEqual(thumb.status, 401, 'artwork must not be blocked by the login gate')

  // The token is scoped to its video and its signature is checked.
  const other = await f.server.request('GET', `/video-stream/v_other?token=${encodeURIComponent(token)}`, { remoteAddress: LAN_CLIENT })
  assert.equal(other.status, 401, 'a token for one video must not unlock another')
  const tampered = await f.server.request('GET', `/video-stream/${f.id}?token=${encodeURIComponent(token.slice(0, -2) + 'xx')}`, { remoteAddress: LAN_CLIENT })
  assert.equal(tampered.status, 401)
  const noToken = await f.server.request('GET', `/video-stream/${f.id}`, { remoteAddress: LAN_CLIENT })
  assert.equal(noToken.status, 401, 'the token is the only credential a TV has')
})

test('a cast token does not outlive the access password it was minted under', async t => {
  const f = await fixture(t)
  // Minted while the library was open. A foreign page cannot read this answer
  // (no CORS), but a LAN device could mint freely — and the token used to stay
  // valid for two hours after a password went on.
  const open = await f.server.request('POST', `/api/videos/${f.id}/cast-token`, {
    remoteAddress: LAN_CLIENT, headers: { 'X-VideoVault-Client': '1' },
  })
  assert.equal(open.status, 200, open.text)
  const openToken = encodeURIComponent(open.body.data.token)

  await enablePassword(f.server, 'hunter2')
  const survived = await f.server.request('GET', `/video-stream/${f.id}?token=${openToken}`, { remoteAddress: LAN_CLIENT })
  assert.equal(survived.status, 401, 'a token minted on the open library must die with the password going on')

  // A token minted afterwards works — until the password changes again, the
  // same rule every live session follows.
  const fresh = await f.server.request('POST', `/api/videos/${f.id}/cast-token`)
  assert.equal(fresh.status, 200, fresh.text)
  const freshToken = encodeURIComponent(fresh.body.data.token)
  const playing = await f.server.request('GET', `/video-stream/${f.id}?token=${freshToken}`, { remoteAddress: LAN_CLIENT })
  assert.equal(playing.status, 200, playing.text)
  await enablePassword(f.server, 'changed-password')
  const rotated = await f.server.request('GET', `/video-stream/${f.id}?token=${freshToken}`, { remoteAddress: LAN_CLIENT })
  assert.equal(rotated.status, 401, 'changing the password revokes outstanding cast tokens like sessions')
})

test('the host machine keeps full access without signing in', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')
  const browse = await f.server.request('GET', '/api/videos')
  assert.equal(browse.status, 200)
  assert.equal(f.server.state.getState().videoMeta[f.id], undefined)
})

test('document navigations bounce to the login page, /auth itself stays open', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')

  const root = await f.server.request('GET', '/', { remoteAddress: LAN_CLIENT })
  assert.equal(root.status, 302)
  assert.equal(root.headers.location, '/auth?next=%2F')

  const deep = await f.server.request('GET', '/video/some-id?x=1', { remoteAddress: LAN_CLIENT })
  assert.equal(deep.status, 302)
  assert.equal(deep.headers.location, `/auth?next=${encodeURIComponent('/video/some-id?x=1')}`)

  // A path that parses to "//host" must not ride along as the next target:
  // sent raw (a browser would shorten it before sending), it is still the
  // address of another host once the login page reads it back.
  const slashed = await f.server.request('GET', '/..//evil.example/x', { remoteAddress: LAN_CLIENT })
  assert.equal(slashed.status, 302)
  assert.equal(slashed.headers.location, '/auth?next=%2F', 'a path that shortens to //host must not become the next target')

  const page = await f.server.request('GET', '/auth', { remoteAddress: LAN_CLIENT })
  assert.equal(page.status, 200)
  assert.match(page.text, /<form id="form">/)
  assert.match(page.headers['content-type'], /text\/html/)

  const status = await f.server.request('GET', '/auth/status', { remoteAddress: LAN_CLIENT })
  assert.equal(status.status, 200)
  assert.deepEqual(status.body.data, {
    enabled: true, authenticated: false, managerPasswordEnabled: false,
    lanTrusted: false, lanTrustedByEnv: false, bindLoopback: false,
  })
})

test('signing in with the right password grants a working session cookie', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')

  const wrong = await login(f.server, 'wrong', LAN_CLIENT)
  assert.equal(wrong.response.status, 401)
  assert.equal(wrong.cookie, '', 'a failed login must not set a cookie')

  const ok = await login(f.server, 'hunter2', LAN_CLIENT)
  assert.equal(ok.response.status, 200, ok.response.text)
  assert.match(ok.cookie, /^vv_session=[0-9a-f]{64}$/)
  assert.match(ok.response.headers['set-cookie'][0], /HttpOnly/i)
  assert.match(ok.response.headers['set-cookie'][0], /SameSite=Strict/)

  const browse = await f.server.request('GET', '/api/videos?limit=500', {
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: ok.cookie },
  })
  assert.equal(browse.status, 200, browse.text)

  // A write with no Origin header must now carry the client header: a LAN
  // script is no longer silently equivalent to the SPA.
  const headerless = await f.server.request('PUT', ROUTE(f.id), {
    body: { tagIds: [], meta: { rating: 5 } },
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: ok.cookie },
  })
  assert.equal(headerless.status, 403, 'a headerless LAN write is refused')

  const write = await f.server.request('PUT', ROUTE(f.id), {
    body: { tagIds: [], meta: { rating: 5 } },
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: ok.cookie, 'X-VideoVault-Client': '1' },
  })
  assert.equal(write.status, 200, write.text)
  // Ratings are per profile: the session's member slice (the default member —
  // the login flow sets no profile cookie) holds the written value.
  assert.equal(f.server.state.getState().profileVideoMeta[`default:${f.id}`]?.rating, 5)

  // An authenticated /auth visit follows the sanitized next target.
  const bounce = await f.server.request('GET', `/auth?next=${encodeURIComponent('//evil.example')}`, {
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: ok.cookie },
  })
  assert.equal(bounce.status, 302)
  assert.equal(bounce.headers.location, '/', 'an off-app next target must not survive sanitization')

  const logout = await f.server.request('POST', '/auth/logout', {
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: ok.cookie },
  })
  assert.equal(logout.status, 200)
  const afterLogout = await f.server.request('GET', '/api/videos', {
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: ok.cookie },
  })
  assert.equal(afterLogout.status, 401, 'logout must kill the session server-side')
})

// The post-login target is the one place a stranger gets to choose where a
// signed-in browser goes next: the link that leads to the login page carries
// it. Every form it can arrive in is held to one rule — a path on this app,
// or "/". A browser reads "\" as "/" in an http URL, so "/\evil.example" is a
// protocol-relative URL to another host although it starts with a single
// slash; "no //" alone let it through.
const OFF_APP_TARGETS = [
  ['a protocol-relative path', `next=${encodeURIComponent('//evil.example')}`],
  ['a backslash, which a browser reads as a second slash', `next=${encodeURIComponent('/\\evil.example')}`],
  ['the same backslash, percent-encoded in the link', 'next=/%5Cevil.example'],
  // Parsing keeps these on this origin but shortens them to a path that
  // itself begins with two slashes — which names another host again as soon
  // as a browser reads the result back.
  ['a double-dot segment before an empty segment', 'next=/..//evil.example'],
  ['a single-dot segment before an empty segment', 'next=/.//evil.example'],
  ['the same dot, percent-encoded in the link', 'next=/%2e//evil.example'],
  ['a real segment undone before an empty segment', 'next=/video/..//evil.example/p?q=1'],
  ['an absolute URL elsewhere', `next=${encodeURIComponent('https://evil.example')}`],
  ['a script URL', `next=${encodeURIComponent('javascript:alert(1)')}`],
  ['a repeated parameter, the first value being the hostile one', 'next=//evil.example&next=/video'],
  ['a number', 'next=123'],
  ['an empty value', 'next='],
]
const ON_APP_TARGETS = [
  ['the root', 'next=%2F', '/'],
  ['a deep link with a query', `next=${encodeURIComponent('/video/v_1?x=1')}`, '/video/v_1?x=1'],
]

test('an authenticated /auth visit follows only a target on this app, and never fails on an odd one', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')
  const { cookie } = await login(f.server, 'hunter2', LAN_CLIENT)
  assert.ok(cookie)

  for (const [what, query] of OFF_APP_TARGETS) {
    const bounce = await f.server.request('GET', `/auth?${query}`, { remoteAddress: LAN_CLIENT, headers: { Cookie: cookie } })
    assert.equal(bounce.status, 302, `${what}: status ${bounce.status}`)
    assert.equal(bounce.headers.location, '/', `${what}: the target must fall back to /`)
  }
  for (const [what, query, expected] of ON_APP_TARGETS) {
    const bounce = await f.server.request('GET', `/auth?${query}`, { remoteAddress: LAN_CLIENT, headers: { Cookie: cookie } })
    assert.equal(bounce.status, 302, `${what}: status`)
    assert.equal(bounce.headers.location, expected, `${what}: the target must be kept`)
  }
  // A control character is not part of a path, whatever the parser would
  // make of it (it would drop it and return a different, valid-looking path).
  const control = await f.server.request('GET', '/auth?next=/video%0A', { remoteAddress: LAN_CLIENT, headers: { Cookie: cookie } })
  assert.equal(control.headers.location, '/', 'a control character in the target must not be quietly dropped')
})

test('the login answer names only a target on this app, whatever type it arrived as', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')

  const offApp = ['//evil.example', '/\\evil.example', '/..//evil.example', 'https://evil.example', 'javascript:alert(1)', '/video\n', ['/video', '//evil.example'], 123, null]
  for (const next of offApp) {
    const attempt = await f.server.request('POST', '/auth/login', { body: { password: 'hunter2', next }, remoteAddress: LAN_CLIENT })
    assert.equal(attempt.status, 200, `next ${JSON.stringify(next)}: status ${attempt.status} ${attempt.text}`)
    assert.equal(attempt.body.data.next, '/', `next ${JSON.stringify(next)}: the target must fall back to /`)
  }

  const kept = await f.server.request('POST', '/auth/login', {
    body: { password: 'hunter2', next: '/video/v_1?x=1' }, remoteAddress: LAN_CLIENT,
  })
  assert.equal(kept.body.data.next, '/video/v_1?x=1')
})

// The page is a static document: its own script reads the link's next value
// and is the only check on where a successful sign-in goes. Run that script.
async function landingFor(pageHtml, search) {
  const script = /<script>([\s\S]*?)<\/script>/.exec(pageHtml)?.[1]
  assert.ok(script, 'the login page carries an inline script')
  const landed = []
  const handlers = {}
  const element = () => ({ value: 'hunter2', disabled: false, textContent: '', select() {}, addEventListener(type, fn) { handlers[type] = fn } })
  vm.runInNewContext(script, {
    URL, URLSearchParams, JSON,
    location: { search, origin: 'http://vault.test:3001', replace: target => landed.push(target) },
    document: { getElementById: element },
    fetch: () => Promise.resolve({ ok: true }),
  }, { filename: 'login-page-inline' })
  assert.equal(typeof handlers.submit, 'function', 'the script wires the form')
  handlers.submit({ preventDefault() {} })
  // fetch() resolves on a microtask; the redirect happens in its .then.
  await new Promise(resolve => setImmediate(resolve))
  return landed
}

test('the login page sends a signed-in browser only to a target on this app', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')
  const page = await f.server.request('GET', '/auth', { remoteAddress: LAN_CLIENT })
  assert.equal(page.status, 200)

  for (const [what, query] of OFF_APP_TARGETS) {
    assert.deepEqual(await landingFor(page.text, `?${query}`), ['/'], `${what}: the page must land on /`)
  }
  for (const [what, query, expected] of ON_APP_TARGETS) {
    assert.deepEqual(await landingFor(page.text, `?${query}`), [expected], `${what}: the page must keep the target`)
  }
  // The page reads the first value only, so a second one can never matter.
  assert.deepEqual(await landingFor(page.text, '?next=/video&next=//evil.example'), ['/video'])
})

test('password changes and removal behave like the settings panel expects', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')
  const session = await login(f.server, 'hunter2', LAN_CLIENT)
  assert.equal(session.response.status, 200)

  const forbidden = await f.server.request('POST', '/auth/password', {
    body: { password: 'newpass' },
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: session.cookie },
  })
  assert.equal(forbidden.status, 403, 'only the host machine may change the password')

  const change = await f.server.request('POST', '/auth/password', { body: { password: 'newpass' } })
  assert.equal(change.status, 200)
  assert.equal(change.body.data.enabled, true)
  assert.match(change.body.data.message, /sign in again/)

  const stale = await f.server.request('GET', '/api/videos', {
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: session.cookie },
  })
  assert.equal(stale.status, 401, 'a password change must sign every device out')

  const relogin = await login(f.server, 'newpass', LAN_CLIENT)
  assert.equal(relogin.response.status, 200)

  const remove = await f.server.request('POST', '/auth/password', { body: { password: '' } })
  assert.equal(remove.status, 200)
  assert.equal(remove.body.data.enabled, false)

  const open = await f.server.request('GET', '/api/videos?limit=500', { remoteAddress: LAN_CLIENT })
  assert.equal(open.status, 200, 'removing the password restores open-LAN mode')

  const status = await f.server.request('GET', '/auth/status', { remoteAddress: LAN_CLIENT })
  assert.deepEqual(status.body.data, {
    enabled: false, authenticated: true, managerPasswordEnabled: false,
    lanTrusted: false, lanTrustedByEnv: false, bindLoopback: true,
  })
})

test('a set password pins DLNA off at both the switch and the HTTP surface', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')

  const dlna = await f.server.request('GET', '/dlna/device.xml', { remoteAddress: LAN_CLIENT })
  assert.equal(dlna.status, 404, 'the DLNA surface must not leak around the gate')

  const enable = await f.server.request('PUT', '/api/library/dlna', { body: { enabled: true } })
  assert.equal(enable.status, 409)
  assert.match(enable.body.error, /access password/)

  const turnOff = await f.server.request('PUT', '/api/library/dlna', { body: { enabled: false } })
  assert.equal(turnOff.status, 200, 'switching DLNA off stays allowed')
})

test('failed logins from one address are throttled', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'hunter2')
  for (let i = 0; i < 8; i++) {
    const attempt = await login(f.server, `guess-${i}`, LAN_CLIENT)
    assert.equal(attempt.response.status, 401)
  }
  const blocked = await login(f.server, 'hunter2', LAN_CLIENT)
  assert.equal(blocked.response.status, 429, 'even the right password waits out the window')

  f.server.state.authResetInMemoryState()
  const recovered = await login(f.server, 'hunter2', LAN_CLIENT)
  assert.equal(recovered.response.status, 200, 'a reset window accepts the right password again')
})

test('an unauthenticated LAN caller gets liveness only from /api/health', async t => {
  const f = await fixture(t)
  await enablePassword(f.server, 'trust-no-one')
  // The gate whitelists /api/health so a monitor can see the process is alive.
  // The full body costs a BEGIN IMMEDIATE, a statfs, a directory census and
  // possibly an ffmpeg spawn — not something an anonymous caller may trigger in
  // a loop.
  const lite = await f.server.request('GET', '/api/health', { remoteAddress: LAN_CLIENT })
  assert.equal(lite.status, 200, lite.text)
  assert.equal(lite.body.data.status, 'alive')
  assert.equal(lite.body.data.database, undefined, 'the expensive detail must not be built for an unauthenticated caller')
  assert.equal(lite.body.data.ffmpeg, undefined)

  // A signed-in LAN client and the host still get the full report.
  const session = await login(f.server, 'trust-no-one', LAN_CLIENT)
  const signedIn = await f.server.request('GET', '/api/health', {
    remoteAddress: LAN_CLIENT,
    headers: { Cookie: session.cookie },
  })
  assert.equal(signedIn.status === 200 || signedIn.status === 503, true, signedIn.text)
  assert.notEqual(signedIn.body.data.database, undefined, 'an authenticated caller gets the real report')

  const host = await f.server.request('GET', '/api/health')
  assert.notEqual(host.body.data.database, undefined, 'the host always gets the real report')
})

test('cast progress is readable from the LAN but only the host may change it', async t => {
  const f = await fixture(t)

  // The player on a LAN browser needs the state to decide whether to poll
  // the receiver, so the read stays open in trusted-LAN mode.
  const read = await f.server.request('GET', '/api/library/cast-progress', { remoteAddress: LAN_CLIENT })
  assert.equal(read.status, 200)
  assert.equal(read.body.data.enabled, true)

  const write = await f.server.request('PUT', '/api/library/cast-progress', { body: { enabled: false }, remoteAddress: LAN_CLIENT })
  assert.equal(write.status, 403)
  assert.match(write.body.error, /only available to local clients/)

  const still = await f.server.request('GET', '/api/library/cast-progress', { remoteAddress: LAN_CLIENT })
  assert.equal(still.body.data.enabled, true, 'a refused write must not change the setting')
})
