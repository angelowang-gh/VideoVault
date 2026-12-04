'use strict'

// The DNS rebinding gate: every request must name this machine in its Host
// header. The whitelist is loopback aliases + every local interface address +
// the hostname, port-blind. A request with an attacker-chosen Host (a domain
// that resolves at this machine's IP) is refused before auth, and the
// no-Origin LAN write convenience only applies to whitelisted Hosts too.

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

function makeFakeSpawn() {
  return () => {
    const child = new (projectRequire('events').EventEmitter)()
    child.unref = () => {}
    return child
  }
}

function startServer(tempRoot, env = {}) {
  let capturedApp
  const remotes = new Map()
  let requestNumber = 0
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess( {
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
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({
      state: module.exports.__test,
      async stop() {
        if (typeof closeDatabase === 'function') closeDatabase()
        if (!server.listening) return
        await new Promise((resolveClose, rejectClose) => {
          server.close(error => error ? rejectClose(error) : resolveClose())
          server.closeAllConnections()
        })
      },
      request(method, route, { body, headers, remoteAddress, host } = {}) {
        return new Promise((resolveRequest, rejectRequest) => {
          const payload = body === undefined ? undefined : JSON.stringify(body)
          const key = String(++requestNumber)
          if (remoteAddress) remotes.set(key, remoteAddress)
          const req = http.request({
            hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
            headers: {
              ...(host ? { Host: host } : {}),
              ...(payload === undefined ? {} : {
                'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
              }),
              ...headers,
              'x-fixture-request': key,
            },
          }, res => {
            const chunks = []
            res.on('data', chunk => chunks.push(chunk))
            res.on('error', rejectRequest)
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8')
              let parsed = null
              try { parsed = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
              resolveRequest({ status: res.statusCode, text, headers: res.headers, body: parsed })
            })
          })
          req.on('error', rejectRequest)
          req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
          req.end(payload)
        })
      },
    }))
  })
}

async function fixture(t, env) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-host-'))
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
  return { root, id: video.id, videoPath, server, state: server.state }
}

const REBINDING_HOST = 'evil.example:3001'

test('a foreign Host is refused before auth, a local one passes, ports are ignored', async t => {
  const f = await fixture(t)
  // The rebinding probe: a 403 whose body names the gate, on a read the
  // password-less deployment otherwise serves to anyone.
  const refused = await f.server.request('GET', '/api/videos', { host: REBINDING_HOST })
  assert.equal(refused.status, 403)
  assert.match(refused.text, /not this server/)
  // Same for a bare hostname without a port, and for a non-IP name that only
  // differs by case or by the port attached.
  assert.equal((await f.server.request('GET', '/api/videos', { host: 'Evil.Example' })).status, 403)
  // Loopback aliases on any port — the harness itself uses an ephemeral one.
  assert.equal((await f.server.request('GET', '/api/videos', { host: 'localhost:59999' })).status, 200)
  assert.equal((await f.server.request('GET', '/api/videos', { host: '127.0.0.1' })).status, 200)
  assert.equal((await f.server.request('GET', '/api/videos', { host: '[::1]:59999' })).status, 200)
  // Every current interface address works — that is how LAN devices connect.
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address || address.internal) continue
      const host = address.address.includes(':') ? `[${address.address}]:59999` : `${address.address}:59999`
      assert.equal((await f.server.request('GET', '/api/videos', { host })).status, 200,
        `Host ${host} must be allowed (this machine's own address)`)
    }
  }
  assert.equal((await f.server.request('GET', '/api/videos', { host: `${os.hostname().toLowerCase()}:59999` })).status, 200)
})

test('the client-header write trust never applies to a foreign Host', async t => {
  const f = await fixture(t)
  const route = `/api/videos/${f.id}/classification`
  const body = { body: { tagIds: [], meta: { rating: 4, country: 'Japan' } } }
  // A LAN client writing without Origin is trusted only with the explicit
  // client header — and only when the Host names this machine.
  const headerless = await f.server.request('PUT', route, {
    ...body, remoteAddress: '192.168.1.50', host: 'localhost:59999',
  })
  assert.equal(headerless.status, 403)
  const lan = await f.server.request('PUT', route, {
    ...body, remoteAddress: '192.168.1.50', host: 'localhost:59999',
    headers: { 'X-VideoVault-Client': '1' },
  })
  assert.equal(lan.status, 200)
  // The identical write against a rebinding Host is refused although the SPA
  // would have sent no Origin for it: the whitelist is what makes the
  // no-Origin rule safe, so it applies here too.
  const rebound = await f.server.request('PUT', route, {
    ...body, remoteAddress: '192.168.1.50', host: REBINDING_HOST,
    headers: { 'X-VideoVault-Client': '1' },
  })
  assert.equal(rebound.status, 403)
  // An Origin matching the foreign Host does not help either.
  const forged = await f.server.request('PUT', route, {
    ...body, remoteAddress: '192.168.1.50',
    headers: { Origin: `http://${REBINDING_HOST}` }, host: REBINDING_HOST,
  })
  assert.equal(forged.status, 403)
})

test('X-Forwarded-For stays forgeable-proof unless VIDEOVAULT_TRUST_PROXY=1', async t => {
  // Default: a header cannot make a LAN client local. The local-only
  // scan-paths POST answers 403 to the spoofed "proxy chain".
  const plain = await fixture(t)
  const refused = await plain.server.request('POST', '/api/scan-paths', {
    body: { path: plain.root },
    remoteAddress: '192.168.1.50',
    headers: { 'X-Forwarded-For': '127.0.0.1', 'X-Forwarded-Proto': 'https' },
  })
  assert.equal(refused.status, 403, 'a direct client must not become local via X-Forwarded-For')
  await plain.server.stop()

  // Opting in: the proxy's forwarded client IP is believed — a proxied
  // external client is NOT local, while a proxied loopback client is.
  const trusting = await fixture(t, { VIDEOVAULT_TRUST_PROXY: '1' })
  const external = await trusting.server.request('POST', '/api/scan-paths', {
    body: { path: trusting.root },
    remoteAddress: '192.168.1.50',
    headers: { 'X-Forwarded-For': '192.0.2.9' },
  })
  assert.equal(external.status, 403, 'a proxied external client stays outside the local gate')
  const proxiedLocal = await trusting.server.request('POST', '/api/scan-paths', {
    body: { path: trusting.root },
    remoteAddress: '192.168.1.50',
    headers: { 'X-Forwarded-For': '127.0.0.1' },
  })
  assert.equal(proxiedLocal.status, 200, 'a proxy that vouches for a loopback client passes the local gate')
})

test('a prepended X-Forwarded-For entry cannot impersonate the host through a trusted proxy', async t => {
  const trusting = await fixture(t, { VIDEOVAULT_TRUST_PROXY: '1' })
  // The nginx preset most deployments copy is $proxy_add_x_forwarded_for,
  // which APPENDS the real peer. With `trust proxy = true` Express believes the
  // LEFTMOST entry, i.e. whatever the client typed, so this request looked
  // like the host machine. Counting hops from the socket believes only the
  // entry the proxy itself wrote (the rightmost one).
  const forged = await trusting.server.request('POST', '/api/scan-paths', {
    body: { path: trusting.root },
    remoteAddress: '192.168.1.50',
    headers: { 'X-Forwarded-For': '127.0.0.1, 192.0.2.9' },
  })
  assert.equal(forged.status, 403, 'the leftmost entry is client-controlled and must be ignored')

  // The same forgery must not satisfy the access password either: the gate
  // decides on the resolved IP, and here it is the real external peer.
  const secured = await fixture(t, { VIDEOVAULT_TRUST_PROXY: '1', VIDEOVAULT_PASSWORD: 'trust-no-one' })
  const spoofed = await secured.server.request('POST', '/api/scan-paths', {
    body: { path: secured.root },
    remoteAddress: '192.168.1.50',
    headers: { 'X-Forwarded-For': '127.0.0.1, 192.0.2.9' },
  })
  assert.equal(spoofed.status, 401, 'a forged header must not grant the host bypass')
})

test('a two-proxy chain keeps each device in its own rate-limit bucket', async t => {
  // Client → edge proxy → inner proxy → app. Both proxies append (the nginx
  // $proxy_add_x_forwarded_for preset), so the app sees "<client>, <edge>":
  // the LAST entry is the edge that every device shares.
  const viaTwoProxies = (f, client, password) => f.server.request('POST', '/auth/login', {
    body: { password },
    remoteAddress: '10.0.0.2', // the inner proxy's own socket
    headers: { 'X-Forwarded-For': `${client}, 10.0.0.1` },
  })

  // One declared hop reads that shared edge as the client, so the whole
  // household sits in one login throttle: the collapse the hop count exists for.
  const shared = await fixture(t, { VIDEOVAULT_TRUST_PROXY: '1', VIDEOVAULT_PASSWORD: 'trust-no-one' })
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await viaTwoProxies(shared, '192.168.1.10', 'wrong')).status, 401)
  }
  assert.equal((await viaTwoProxies(shared, '192.168.1.11', 'trust-no-one')).status, 429,
    'one declared hop buckets every device behind the second proxy together')
  await shared.server.stop()

  // Declaring the chain as it is (two hops) keys the bucket by the client the
  // edge reported: the lockout stays with the device that earned it.
  const counted = await fixture(t, {
    VIDEOVAULT_TRUST_PROXY: '1', VIDEOVAULT_TRUST_PROXY_HOPS: '2', VIDEOVAULT_PASSWORD: 'trust-no-one',
  })
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await viaTwoProxies(counted, '192.168.1.10', 'wrong')).status, 401)
  }
  assert.equal((await viaTwoProxies(counted, '192.168.1.10', 'wrong')).status, 429, 'device A is locked out')
  assert.equal((await viaTwoProxies(counted, '192.168.1.11', 'trust-no-one')).status, 200,
    'device B shares the edge proxy and must not inherit the lockout')

  // The same resolved address decides the local gate. The host's own browser
  // behind both proxies is still the host, and a loopback entry prepended by
  // an outside client is still two hops too far away to count.
  const folder = path.join(counted.root, 'proxied')
  fs.mkdirSync(folder)
  const hostBehindProxies = await counted.server.request('POST', '/api/scan-paths', {
    body: { path: folder },
    remoteAddress: '10.0.0.2',
    headers: { 'X-Forwarded-For': '127.0.0.1, 10.0.0.1' },
  })
  assert.equal(hostBehindProxies.status, 200, 'the loopback client the edge reported passes the local gate')
  const outside = await counted.server.request('POST', '/api/scan-paths', {
    body: { path: folder },
    remoteAddress: '10.0.0.2',
    headers: { 'X-Forwarded-For': '127.0.0.1, 192.0.2.9, 10.0.0.1' },
  })
  assert.equal(outside.status, 401, 'a prepended loopback entry must not pass as the host through two hops')
})

test('a reverse proxy keeps writes working by preserving Host, not rewriting it', async t => {
  // This is the deployment contract documented in docs/远程访问方案.md: the
  // proxy forwards the public name unchanged and writes the real client IP.
  const f = await fixture(t, { VIDEOVAULT_TRUST_PROXY: '1', VIDEOVAULT_ALLOWED_HOSTS: 'media.example.net' })
  const preserved = await f.server.request('POST', '/api/tags', {
    body: { name: 'Proxy OK' },
    remoteAddress: '192.168.1.50',
    headers: { Host: 'media.example.net', Origin: 'https://media.example.net', 'X-Forwarded-For': '192.168.1.50' },
  })
  assert.equal(preserved.status, 200, 'preserved Host + matching Origin passes the host gate and the write guard')

  // Rewriting Host to the loopback name (an older suggestion) leaves the
  // browser's Origin pointing at the public name, so saving is refused. The
  // docs must therefore say "preserve", never "rewrite".
  const rewritten = await f.server.request('POST', '/api/tags', {
    body: { name: 'Rewritten' },
    remoteAddress: '192.168.1.50',
    headers: { Host: 'localhost:3001', Origin: 'https://media.example.net', 'X-Forwarded-For': '192.168.1.50' },
  })
  assert.equal(rewritten.status, 403, 'a rewritten Host no longer matches the Origin')
})

test('session cookies gain the Secure flag when the request arrived over TLS', async t => {
  // Password on, trust proxy on, X-Forwarded-Proto: https — the login sets
  // Secure. The same login without the TLS signal must stay untagged (the
  // default deployment is plain HTTP; Secure would make the cookie unsendable).
  const f = await fixture(t, { VIDEOVAULT_TRUST_PROXY: '1', VIDEOVAULT_PASSWORD: 'trust-no-one' })
  const tlsLogin = await f.server.request('POST', '/auth/login', {
    body: { password: 'trust-no-one' },
    remoteAddress: '192.168.1.50',
    headers: { 'X-Forwarded-Proto': 'https' },
  })
  assert.equal(tlsLogin.status, 200)
  assert.match(String(tlsLogin.headers['set-cookie']), /Secure/,
    'a TLS-terminated login must tag the session cookie Secure')
  assert.match(String(tlsLogin.headers['set-cookie']), /HttpOnly/)

  const plainLogin = await f.server.request('POST', '/auth/login', {
    body: { password: 'trust-no-one' },
    remoteAddress: '192.168.1.50',
  })
  assert.equal(plainLogin.status, 200)
  assert.doesNotMatch(String(plainLogin.headers['set-cookie']), /Secure/,
    'a plain-HTTP login must not send an unsendable Secure cookie')
})

test('orphan listing hides absolute paths from LAN clients; cleanup is host-only', async t => {
  const f = await fixture(t)
  // A record whose video is gone is an orphan; plant one directly.
  f.state.exec("INSERT OR IGNORE INTO video_meta (video_id, meta) VALUES ('v_orphan1', '{}')")
  f.state.reload()

  const lanList = await f.server.request('GET', '/api/library/orphans', { remoteAddress: '192.168.1.50' })
  assert.equal(lanList.status, 200)
  const orphan = lanList.body.data.entries.find(entry => entry.id === 'v_orphan1')
  assert.ok(orphan, 'the planted orphan must be listed')
  assert.equal('path' in orphan, false, 'the readable listing must not expose absolute paths')

  // Cleanup scrubs the daily backups — the destructive class reserved for the
  // host machine, so a LAN write-level client (even same-origin, even with no
  // password set) is refused at both the preview and the write.
  const lanPreview = await f.server.request('POST', '/api/library/orphans/cleanup/preview', {
    body: { ids: ['v_orphan1'] }, remoteAddress: '192.168.1.50',
  })
  assert.equal(lanPreview.status, 403)
  const lanCleanup = await f.server.request('POST', '/api/library/orphans/cleanup', {
    body: { ids: ['v_orphan1'], previewToken: 'x' }, remoteAddress: '192.168.1.50',
  })
  assert.equal(lanCleanup.status, 403)

  // The host flow is unchanged: scoped preview, token-checked cleanup.
  const hostPreview = await f.server.request('POST', '/api/library/orphans/cleanup/preview', {
    body: { ids: ['v_orphan1'] },
  })
  assert.equal(hostPreview.status, 200)
  assert.equal(hostPreview.body.data.targets, 1)
  const hostCleanup = await f.server.request('POST', '/api/library/orphans/cleanup', {
    body: { ids: ['v_orphan1'], previewToken: hostPreview.body.data.previewToken },
  })
  assert.equal(hostCleanup.status, 200)
  assert.equal(hostCleanup.body.data.cleaned, 1)
})

test('VIDEOVAULT_ALLOWED_HOSTS extends the whitelist (exact and wildcard), foreign hosts stay refused', async t => {
  const f = await fixture(t, { VIDEOVAULT_ALLOWED_HOSTS: 'mybox.example, *.media.internal' })
  assert.equal((await f.server.request('GET', '/api/videos', { host: 'mybox.example:3001' })).status, 200,
    'an exact env entry must be allowed')
  assert.equal((await f.server.request('GET', '/api/videos', { host: 'cam.media.internal:3001' })).status, 200,
    'a *.wildcard entry must cover its subdomains')
  assert.equal((await f.server.request('GET', '/api/videos', { host: 'media.internal:3001' })).status, 200,
    'the wildcard apex name itself must be allowed too')
  assert.equal((await f.server.request('GET', '/api/videos', { host: 'evil.example:3001' })).status, 403,
    'the env entry must not widen the gate for unrelated names')
  assert.equal((await f.server.request('GET', '/api/videos', { host: 'internal:3001' })).status, 403,
    'a suffix-only lookalike must not match the wildcard')
})

test('a blocked document navigation gets a diagnosable HTML page instead of JSON', async t => {
  const f = await fixture(t)
  const page = await f.server.request('GET', '/', {
    host: 'evil.example:3001',
    headers: { Accept: 'text/html,application/xhtml+xml' },
  })
  assert.equal(page.status, 403)
  assert.match(page.headers['content-type'] ?? '', /text\/html/)
  assert.match(page.text, /evil\.example/, 'the page must name the Host that was refused')
  assert.match(page.text, /localhost/, 'the page must show a Host that works')
  // API clients on the same blocked Host keep the machine-readable answer.
  const apiCall = await f.server.request('GET', '/api/videos', { host: 'evil.example:3001' })
  assert.equal(apiCall.status, 403)
  assert.match(apiCall.headers['content-type'] ?? '', /json/)
})

test('the allowed-hosts listing is host-only, the settings display reads it', async t => {
  const f = await fixture(t)
  const hostView = await f.server.request('GET', '/api/access/allowed-hosts')
  assert.equal(hostView.status, 200)
  assert.ok(Array.isArray(hostView.body.data.hosts) && hostView.body.data.hosts.length > 0,
    'the accepted names must be listed')
  assert.ok(hostView.body.data.hosts.includes('localhost'))

  const lanView = await f.server.request('GET', '/api/access/allowed-hosts', { remoteAddress: '192.168.1.50' })
  assert.equal(lanView.status, 403, 'this machine\'s own addresses are not a LAN client\'s business')
})
