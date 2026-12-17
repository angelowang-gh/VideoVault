'use strict'

// Duplicates resolution: keep one copy of a confirmed group, merge the
// donors' tags/ratings/favorites/watch progress into it per profile, and
// recycle the donors through the restorable stash pipeline.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const { createFakeRecycleBin } = require('./test-recycle-bin.cjs')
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

// The recycle-bin step shells out to PowerShell. A fake bin answers it
// (test-recycle-bin.cjs): the donors are moved into a directory of the
// fixture as $I/$R pairs, which is what a successful SendToRecycleBin looks
// like to the route.
async function startServer(tempRoot, binRoot) {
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
    env: { value: { ...process.env, VIDEOVAULT_RECYCLE_BIN_ROOT: binRoot } },
  })
  const spawn = createFakeRecycleBin({ binRoot, behavior: { deleteFiles: true } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'child_process' || id === 'node:child_process') {
        return { ...projectRequire('child_process'), spawn }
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
  // Long-path normalization: see the note in duplicates.test.cjs — 8.3 short
  // segments (runner TEMP) must not diverge from the engine's path-keyed state.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-dupres-')))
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
  const binRoot = path.join(root, 'fake-recycle-bin')
  server = await startServer(root, binRoot)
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


test('resolve merges tags/rating/watch into the keeper and recycles the donors restorably', { skip: process.platform !== 'win32' && 'Windows recycle-bin behavior (PowerShell + $I/$R records); the linux app-trash path has no PowerShell or $I files' }, async t => {
  const f = await fixture(t)
  // Same bytes as the fixture video: equal size is the detector's hard gate.
  const twinBytes = Buffer.alloc(2048, 7)
  const twinPath = path.join(f.root, "library-a", "twin.mkv")
  fs.writeFileSync(twinPath, twinBytes)
  await f.server.request("GET", "/api/videos")
  const twinId = generateVideoId(twinPath)

  // Confirm the duplicate group: refresh indexes the files, the explicit
  // check schedules the hashing, and the group publishes once the full
  // hashes settle.
  await f.server.request("POST", "/api/video-duplicates/refresh", { body: {} })
  const bootstrap = await f.server.request("GET", "/api/video-duplicates")
  const checked = await f.server.request("POST", "/api/video-duplicates/check", {
    body: { all: true, generation: bootstrap.body.data.generation },
  })
  assert.equal(checked.status, 200, checked.text)
  // The SPA alternates refresh polls with the state read: only refresh
  // re-validates the run's confirmed groups into the published view.
  // 300 x 100ms: the GitHub windows runner needs well over 5s for the
  // full-file hashes to settle (first CI run failed at exactly this wait).
  let refreshed = await f.server.request("POST", "/api/video-duplicates/refresh", { body: {} })
  for (let i = 0; i < 300 && !(refreshed.body?.data?.groups ?? []).some((ids) => ids.includes(f.id) && ids.includes(twinId)); i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    refreshed = await f.server.request("POST", "/api/video-duplicates/refresh", { body: {} })
  }
  assert.equal(refreshed.status, 200, refreshed.text)
  const group = refreshed.body.data.groups.find((ids) => ids.includes(f.id) && ids.includes(twinId))
  const sizes = [f.videoPath, twinPath].map(p => fs.statSync(p).size)
  const hashRows = f.server.state.select("SELECT stat_key, full FROM duplicate_hashes")
  assert.ok(group, `sizes=${JSON.stringify(sizes)} hashes=${JSON.stringify(hashRows)} state=${JSON.stringify(refreshed.body?.data)}`)

  // Give the keeper a tag, the donor a rating, a favorite and progress —
  // all of it must end up on the keeper after the resolve.
  const tag = await f.server.request("POST", "/api/tags", { body: { name: "Keeper tag" } })
  await f.server.request("PUT", `/api/videos/${f.id}/tags`, { body: { tagIds: [tag.body.data.id] } })
  await f.server.request("PUT", `/api/videos/${twinId}/meta`, { body: { rating: 5, favorite: true } })
  await f.server.request("PUT", `/api/videos/${twinId}/progress`, { body: { position: 80, duration: 100 } })
  await f.server.request("PUT", `/api/videos/${f.id}/progress`, { body: { position: 30, duration: 100 } })

  const resolved = await f.server.request("POST", "/api/video-duplicates/resolve", {
    body: { keepVideoId: f.id, deleteVideoIds: [twinId], migrate: { tags: true, rating: true, favorite: true, watch: true } },
  })
  assert.equal(resolved.status, 200, resolved.text)
  assert.deepEqual(resolved.body.data.deleted, [twinId])
  assert.equal(fs.existsSync(twinPath), false, "the donor left the disk")

  const state = f.server.state.getState()
  assert.deepEqual(state.videoTags[f.id], [tag.body.data.id], "the keeper keeps its own tags")
  assert.equal(state.profileVideoMeta[`default:${f.id}`]?.rating, 5, "the donor rating landed on the keeper")
  assert.equal(state.profileVideoMeta[`default:${f.id}`]?.favorite, true)
  assert.equal(state.watchState[`default:${f.id}`].position, 80, "the further watch position wins")
  assert.equal(state.watchState[`default:${twinId}`], undefined, "the donor rows are gone")
  assert.equal(getRecentlyDeletedCount(f), 1, "the donor is restorable from the trash")
  // The trash row names the bin record the shell wrote, so the donor's
  // restore goes straight to it.
  const [donorRow] = f.server.state.select("SELECT recycle_record FROM recently_deleted")
  assert.ok(donorRow.recycle_record, "the donor's bin record is stored with its trash row")
  assert.equal(path.basename(donorRow.recycle_record).slice(0, 2), "$I")
  assert.ok(fs.existsSync(donorRow.recycle_record), "the record is the fake bin's own $I file")
})

test('resolve refuses ids outside the confirmed group', async t => {
  const f = await fixture(t)
  await f.server.request("POST", "/api/video-duplicates/refresh", { body: {} })
  const stranger = "v_stranger1"
  const refused = await f.server.request("POST", "/api/video-duplicates/resolve", {
    body: { keepVideoId: f.id, deleteVideoIds: [stranger] },
  })
  assert.equal(refused.status, 409, refused.text)
})

function getRecentlyDeletedCount(f) {
  const rows = f.server.state.select("SELECT COUNT(*) AS count FROM recently_deleted")
  return rows[0].count
}
