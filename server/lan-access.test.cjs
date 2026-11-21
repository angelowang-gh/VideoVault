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

test('a headerless LAN write is refused; the explicit client header is the allowlist', async t => {
  const f = await fixture(t)
  const headerless = await f.server.request('PUT', ROUTE(f.id), {
    ...CLASSIFY(f.id),
    remoteAddress: LAN_CLIENT,
  })
  assert.equal(headerless.status, 403, 'a LAN script is no longer equivalent to the SPA by omission')
  assert.match(headerless.body.error, /Library editing/)
  assert.equal(f.server.state.getState().videoMeta[f.id]?.rating, undefined, 'rejected writes must not save')

  const response = await f.server.request('PUT', ROUTE(f.id), {
    ...CLASSIFY(f.id),
    remoteAddress: LAN_CLIENT,
    headers: { 'X-VideoVault-Client': '1' },
  })
  assert.equal(response.status, 200, response.text)
  const state = f.server.state.getState()
  const meta = state.videoMeta[f.id]
  // The rating lands in the member slice; the shared base keeps the country.
  assert.equal(state.profileVideoMeta[`default:${f.id}`]?.rating, 4, 'the LAN write must reach the database')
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
  // The shared write guard phrases every rejection the same way now.
  assert.match(response.body.error, /Library editing/)
  assert.equal(f.server.state.getState().videoMeta[f.id]?.rating, undefined, 'rejected writes must not save')
})

test('every meta.ts write route rejects a cross-origin forgery', async t => {
  const f = await fixture(t)
  const cases = [
    ['POST', '/api/tags', { name: 'Injected', color: 'red' }],
    ['PUT', `/api/tags/${f.id}`, { name: 'Renamed' }],
    ['DELETE', '/api/tags/whatever'],
    ['PUT', `/api/videos/${f.id}/tags`, { tagIds: [] }],
    ['PUT', `/api/videos/${f.id}/meta`, { rating: 5 }],
    ['POST', '/api/videos/batch-meta', { updates: { [f.id]: { rating: 5 } } }],
    ['POST', '/api/videos/batch-tags', { videoIds: [f.id], mode: 'replace', tagIds: [] }],
    ['PUT', '/api/countries', { countries: ['Evil'] }],
    ['PUT', '/api/scenes', { scenes: ['Evil'] }],
    ['PUT', '/api/persons', { persons: ['Evil'] }],
  ]
  for (const [method, route, body] of cases) {
    const response = await f.server.request(method, route, {
      body,
      remoteAddress: LAN_CLIENT,
      headers: { Origin: 'http://evil.example' },
    })
    assert.equal(response.status, 403, `${method} ${route} must reject a forged origin, got ${response.status}`)
  }
  const state = f.server.state.getState()
  assert.equal(state.tags.some(t => t.name === 'Injected' || t.name === 'Renamed'), false,
    'no tag may be created or renamed by a forged request')
  assert.equal(state.videoMeta[f.id]?.rating, undefined, 'no metadata may be written by a forged request')
  assert.deepEqual(state.countries.includes('Evil'), false, 'no classification list may be rewritten')
})

test('the writable metadata whitelist rejects probed and unknown fields', async t => {
  const f = await fixture(t)
  // `width`, `codec` and `undecodable` are ffmpeg-owned; a request must not be
  // able to forge them, and an entirely unknown key must not be spread into
  // the persisted row either.
  for (const patch of [
    { width: 9999 },
    { codec: 'h264' },
    { undecodable: true },
    { duration: 12345 },
    { rating: 9 },
    { notAField: 'x' },
    'notanobject',
    ['array'],
  ]) {
    const response = await f.server.request('PUT', `/api/videos/${f.id}/meta`, { body: patch })
    assert.equal(response.status, 400, `PATCH ${JSON.stringify(patch)} must be rejected`)
  }
  // A legitimate user-owned patch still lands.
  const ok = await f.server.request('PUT', `/api/videos/${f.id}/meta`, { body: { rating: 4, synopsis: 'ok' } })
  assert.equal(ok.status, 200, ok.text)
  const state = f.server.state.getState()
  assert.equal(state.profileVideoMeta[`default:${f.id}`]?.rating, 4, 'the rating lands in the member slice')
  assert.equal(state.videoMeta[f.id].synopsis, 'ok')
})

test('batch-meta refuses an unbounded or partially invalid payload', async t => {
  const f = await fixture(t)
  const empty = await f.server.request('POST', '/api/videos/batch-meta', { body: { updates: {} } })
  assert.equal(empty.status, 400, 'an empty update set is pointless and must be refused')

  // A valid entry followed by an invalid one must write neither: validation
  // completes before the first persist, not interleaved with it. Note the
  // rejected id has to be genuinely malformed — the id alphabet is [a-z0-9]
  // after "v_", so "v_bad" would be perfectly legal.
  const mixed = await f.server.request('POST', '/api/videos/batch-meta', {
    body: { updates: { [f.id]: { rating: 5 }, 'v_../../etc': { rating: 1 } } },
  })
  assert.equal(mixed.status, 400, JSON.stringify(mixed.body))
  assert.equal(f.server.state.getState().videoMeta[f.id], undefined,
    'a rejected batch must not leave its earlier entries applied')
})

test('the host reaching itself through its own LAN address keeps host-only capability', async t => {
  // A machine that opens http://192.168.x.x:3001 itself is still the host: the
  // peer address belongs to one of its own interfaces. That used to count as
  // remote, and because the server publishes the same verdict via
  // /api/library-version, both the guards and the UI treated the host as a LAN
  // visitor — duplicate write controls, shots generation, trash restore and
  // import/export all disappeared.
  const ownAddress = Object.values(os.networkInterfaces())
    .flat()
    .filter(Boolean)
    .find(address => !address.internal && (address.family === 'IPv4' || address.family === 4))
  if (!ownAddress) {
    t.skip('no non-internal IPv4 interface on this machine')
    return
  }
  const f = await fixture(t)
  const origin = `http://${ownAddress.address}:${f.server.port}`
  const selfViaLan = await f.server.request('GET', '/api/library-version', {
    remoteAddress: ownAddress.address,
    headers: { Origin: origin },
  })
  assert.equal(selfViaLan.status, 200, selfViaLan.text)
  assert.equal(selfViaLan.body.data.local, true, 'the downlinked verdict must say local')

  const backups = await f.server.request('GET', '/api/library/db-backups', {
    remoteAddress: ownAddress.address,
    headers: { Origin: origin },
  })
  assert.equal(backups.status, 200, backups.text)

  // A real LAN device still counts as remote, even when it claims the host's
  // own address as its Origin.
  const remote = await f.server.request('GET', '/api/library-version', {
    remoteAddress: LAN_CLIENT,
    headers: { Origin: origin },
  })
  assert.equal(remote.body.data.local, false)
  const remoteBackups = await f.server.request('GET', '/api/library/db-backups', {
    remoteAddress: LAN_CLIENT,
    headers: { Origin: origin },
  })
  assert.equal(remoteBackups.status, 403, remoteBackups.text)

  // Being the host is not enough: a foreign page running on the host must not
  // pass the Origin leg.
  const forged = await f.server.request('GET', '/api/library/db-backups', {
    remoteAddress: ownAddress.address,
    headers: { Origin: 'http://evil.example' },
  })
  assert.equal(forged.status, 403, forged.text)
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

test('thumbnail uploads and cover selection stay behind the trusted-write guard', async t => {
  const f = await fixture(t)
  const thumbPath = path.join(f.root, 'data', 'thumbnails', `${f.id}.jpg`)
  const upload = `data:image/jpeg;base64,${Buffer.alloc(32, 7).toString('base64')}`

  // A LAN script cannot create the thumbnail file...
  const forgedUpload = await f.server.request('POST', `/api/thumbnails/${f.id}`, {
    body: { dataUrl: upload }, remoteAddress: LAN_CLIENT, headers: { Origin: 'http://evil.example' },
  })
  assert.equal(forgedUpload.status, 403, forgedUpload.text)
  // ...nor repoint a cover, which also persists metadata.
  const forgedCover = await f.server.request('PUT', `/api/videos/${f.id}/cover`, {
    body: { shotIndex: 1, shotVersion: 1 }, remoteAddress: LAN_CLIENT, headers: { Origin: 'http://evil.example' },
  })
  assert.equal(forgedCover.status, 403, forgedCover.text)
  assert.equal(fs.existsSync(thumbPath), false, 'a rejected upload must not write a file')
  assert.equal(f.server.state.getState().videoMeta[f.id], undefined)

  // An unknown id is not an arbitrary file name for a trusted caller either.
  const unknown = await f.server.request('POST', '/api/thumbnails/v_unknown', { body: { dataUrl: upload } })
  assert.equal(unknown.status, 404, unknown.text)
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'thumbnails', 'v_unknown.jpg')), false)

  // A trusted upload lands, but an oversized body is refused before any write.
  const accepted = await f.server.request('POST', `/api/thumbnails/${f.id}`, { body: { dataUrl: upload } })
  assert.equal(accepted.status, 200, accepted.text)
  assert.deepEqual(fs.readFileSync(thumbPath), Buffer.alloc(32, 7))
  const huge = `data:image/jpeg;base64,${Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64')}`
  const oversized = await f.server.request('POST', `/api/thumbnails/${f.id}`, { body: { dataUrl: huge } })
  assert.equal(oversized.status, 413, oversized.text)
  assert.deepEqual(fs.readFileSync(thumbPath), Buffer.alloc(32, 7), 'the oversized upload must not replace the file')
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

test('irreversible deletes stay host-only even for a same-origin LAN client', async t => {
  const f = await fixture(t)
  // Real rows to delete, so a regression would show up as lost data and not
  // just as a status code.
  const tag = await f.server.request('POST', '/api/tags', { body: { name: 'Keep me', color: 'blue' } })
  assert.equal(tag.status, 200, tag.text)
  const tagId = tag.body.data.id
  const collection = await f.server.request('POST', '/api/collections', { body: { name: 'Keep me too' } })
  assert.equal(collection.status, 200, collection.text)
  const collectionId = collection.body.data.id
  const sameOrigin = { Origin: `http://127.0.0.1:${f.server.port}` }
  const deletes = [
    ['DELETE', `/api/tags/${tagId}`],
    ['DELETE', `/api/collections/${collectionId}`],
    ['DELETE', '/api/faces/f_unknown'],
    ['DELETE', '/api/face-clusters/c_unknown'],
    ['POST', '/api/faces/orphan-cleanup/merge', { clusterIds: ['c_unknown'], confirm: true }],
    ['POST', '/api/faces/orphan-cleanup/purge/preview', { clusterIds: ['c_unknown'] }],
    ['POST', '/api/faces/orphan-cleanup/purge', { clusterIds: ['c_unknown'], token: 'x' }],
    ['GET', '/api/videos/convert-settings?refresh=1'],
  ]
  for (const [method, route, body] of deletes) {
    const response = await f.server.request(method, route, { body, remoteAddress: LAN_CLIENT, headers: sameOrigin })
    assert.equal(response.status, 403,
      `${method} ${route} must be host-only, got ${response.status}: ${response.text}`)
    assert.match(response.body.error, /only available to local clients/)
  }
  const state = f.server.state.getState()
  assert.equal(state.tags.some(entry => entry.id === tagId), true, 'the LAN delete must not remove the tag')
  assert.equal(state.collections.some(entry => entry.id === collectionId), true,
    'the LAN delete must not remove the collection')

  // The host still owns these operations (with the usual preview token).
  const tagImpact = await f.server.request('GET', `/api/tags/${tagId}/impact`)
  assert.equal(tagImpact.status, 200, tagImpact.text)
  const hostDelete = await f.server.request('DELETE', `/api/tags/${tagId}`, {
    body: { previewToken: tagImpact.body.data.previewToken },
  })
  assert.equal(hostDelete.status, 200, hostDelete.text)
  const collectionImpact = await f.server.request('GET', `/api/collections/${collectionId}/impact`)
  assert.equal(collectionImpact.status, 200, collectionImpact.text)
  const hostCollectionDelete = await f.server.request('DELETE', `/api/collections/${collectionId}`, {
    body: { previewToken: collectionImpact.body.data.previewToken },
  })
  assert.equal(hostCollectionDelete.status, 200, hostCollectionDelete.text)
})

// The dev Vite proxy (vite.config sets xfwd) appends the real client address
// to X-Forwarded-For. A loopback peer carrying that header is unwound: a LAN
// visitor behind `vite --host` must lose the local-only gates, while the
// host's own browser behind the same proxy stays local. A direct client's
// forged header is still ignored — only a loopback socket is unwound.
test('the dev vite proxy is unwound from X-Forwarded-For on loopback peers', async t => {
  const f = await fixture(t)

  // LAN device behind the proxy: loopback socket + forwarded LAN address.
  const proxiedLan = await f.server.request('GET', '/api/library-version', {
    remoteAddress: '127.0.0.1',
    headers: { 'X-Forwarded-For': '192.168.1.50' },
  })
  assert.equal(proxiedLan.status, 200, proxiedLan.text)
  assert.equal(proxiedLan.body.data.local, false, 'a proxied LAN visitor must not read as local')
  const proxiedBrowse = await f.server.request('GET', '/api/browse-dir', {
    remoteAddress: '127.0.0.1',
    headers: { 'X-Forwarded-For': '192.168.1.50' },
  })
  assert.equal(proxiedBrowse.status, 403, proxiedBrowse.text)
  assert.match(proxiedBrowse.body.error, /only available to local clients/)

  // The host's own browser behind the same proxy: forwarded loopback.
  const proxiedHost = await f.server.request('GET', '/api/browse-dir', {
    remoteAddress: '127.0.0.1',
    headers: { 'X-Forwarded-For': '127.0.0.1' },
  })
  assert.equal(proxiedHost.status, 200, proxiedHost.text)

  // The host browsing via its own LAN address behind the proxy keeps host
  // capability, exactly like a direct connection from that interface.
  const ownAddress = Object.values(os.networkInterfaces())
    .flat()
    .filter(Boolean)
    .find(address => !address.internal && (address.family === 'IPv4' || address.family === 4))
  if (ownAddress) {
    const proxiedSelfLan = await f.server.request('GET', '/api/browse-dir', {
      remoteAddress: '127.0.0.1',
      headers: { 'X-Forwarded-For': ownAddress.address },
    })
    assert.equal(proxiedSelfLan.status, 200, proxiedSelfLan.text)
  }

  // A direct LAN client forging the header gains nothing: its socket is not
  // loopback, so the header is ignored outright.
  const forged = await f.server.request('GET', '/api/browse-dir', {
    remoteAddress: LAN_CLIENT,
    headers: { 'X-Forwarded-For': '127.0.0.1' },
  })
  assert.equal(forged.status, 403, forged.text)

  // No forwarded header: the loopback socket still means local, unchanged.
  const directHost = await f.server.request('GET', '/api/browse-dir', {
    remoteAddress: '127.0.0.1',
  })
  assert.equal(directHost.status, 200, directHost.text)
})
