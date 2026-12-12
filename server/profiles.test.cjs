'use strict'

// Regression tests for household profiles: the default member always exists,
// management is a host-machine decision, switching respects a profile's PIN,
// and every per-profile slice (watch progress, rating, favorite) stays
// isolated between members. The composite-key format itself is covered
// indirectly: progress written under one member must never leak into the
// other member's view.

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-profiles-'))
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
// The profile cookie exactly as the switch route sets it.
const profileCookie = profileId => `vv_profile=${profileId}`
const originOf = server => `http://127.0.0.1:${server.port}`

async function createProfile(server, name, options = {}) {
  const response = await server.request('POST', '/api/profiles', { body: { name }, ...options })
  assert.equal(response.status, 200, response.text)
  return response.body.data
}

test('the default profile always exists and unknown cookies fall back to it', async t => {
  const f = await fixture(t)
  const listing = await f.server.request('GET', '/api/profiles')
  assert.equal(listing.status, 200)
  assert.deepEqual(listing.body.data.profiles.map(profile => profile.id), ['default'])
  assert.equal(listing.body.data.current, 'default')
  assert.equal(listing.body.data.profiles[0].hasPin, false)

  // A cookie naming a profile that does not exist must not error or write
  // into a phantom member: the request lands on the default profile.
  const progress = await f.server.request('PUT', `/api/videos/${f.id}/progress`, {
    body: { position: 30, duration: 120 },
    headers: { Cookie: 'vv_profile=p_ghost' },
  })
  assert.equal(progress.status, 200, progress.text)
  const state = f.server.state.getState()
  assert.deepEqual(Object.keys(state.watchState), [`default:${f.id}`])
})

test('profile management is host-only; the list survives a restart', async t => {
  const f = await fixture(t)
  const forged = await f.server.request('POST', '/api/profiles', {
    body: { name: 'Kid' }, remoteAddress: LAN_CLIENT,
  })
  assert.equal(forged.status, 403, 'a LAN client must not shape the member list')

  const kid = await createProfile(f.server, 'Kid')
  assert.match(kid.id, /^p_[0-9a-f]+$/)
  assert.notEqual(kid.id, 'default')

  const renamed = await f.server.request('PUT', `/api/profiles/${kid.id}`, { body: { name: 'Kid Jr.' } })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.body.data.name, 'Kid Jr.')

  const refused = await f.server.request('DELETE', '/api/profiles/default', { body: {} })
  assert.equal(refused.status, 400, 'the default profile is the fallback landing spot')

  // Restart on the same data directory: the member list must reload from disk,
  // not from memory. The restarted server is stopped here too — the fixture
  // teardown only knows the original handle.
  await f.server.stop()
  f.server = await startServer(f.root)
  const listing = await f.server.request('GET', '/api/profiles')
  assert.deepEqual(listing.body.data.profiles.map(profile => profile.name), ['默认', 'Kid Jr.'])
  await f.server.stop()
})

test('switching profiles is a trusted write and honors a profile PIN', async t => {
  const f = await fixture(t)
  const kid = await createProfile(f.server, 'Kid')
  await f.server.request('PUT', `/api/profiles/${kid.id}/pin`, { body: { pin: '4321' } })

  // A LAN device may switch (it is the family's own device), but only with
  // the member's PIN and only from a same-origin page.
  const forgedNoOrigin = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id }, remoteAddress: LAN_CLIENT,
  })
  assert.equal(forgedNoOrigin.status, 403)

  const wrongPin = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id, pin: '0000' },
    remoteAddress: LAN_CLIENT, headers: { Origin: originOf(f.server) },
  })
  assert.equal(wrongPin.status, 403, 'a wrong PIN must not open the profile')
  assert.equal(wrongPin.body.error, 'Incorrect PIN', 'the prompt shows inline feedback for a typo')

  const ok = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id, pin: '4321' },
    remoteAddress: LAN_CLIENT, headers: { Origin: originOf(f.server) },
  })
  assert.equal(ok.status, 200, ok.text)
  const cookie = (ok.headers['set-cookie']?.[0] || '')
  assert.match(cookie, /^vv_profile=p_[0-9a-f]+/)
  assert.match(cookie, /HttpOnly/i)
  assert.match(cookie, /SameSite=Lax/)

  // Clearing the PIN re-opens the profile to a plain switch.
  await f.server.request('PUT', `/api/profiles/${kid.id}/pin`, { body: { pin: null } })
  const plain = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id },
    remoteAddress: LAN_CLIENT, headers: { Origin: originOf(f.server) },
  })
  assert.equal(plain.status, 200, plain.text)
})

test('PIN attempts are throttled like logins', async t => {
  // A 4-8 digit PIN without throttling falls to minute-scale enumeration, and
  // every attempt pays a blocking scryptSync — the login limiter's 15-minute /
  // 8-failure window is reused for exactly that shape of abuse.
  const f = await fixture(t)
  const kid = await createProfile(f.server, 'Kid')
  await f.server.request('PUT', `/api/profiles/${kid.id}/pin`, { body: { pin: '4321' } })

  const sameOrigin = { Origin: originOf(f.server) }
  for (let attempt = 0; attempt < 8; attempt++) {
    const wrong = await f.server.request('POST', '/api/profiles/switch', {
      body: { id: kid.id, pin: '9999' },
      remoteAddress: LAN_CLIENT, headers: sameOrigin,
    })
    assert.equal(wrong.status, 403, `attempt ${attempt + 1} must be a plain PIN refusal`)
    assert.equal(wrong.body.error, 'Incorrect PIN')
  }
  const locked = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id, pin: '9999' },
    remoteAddress: LAN_CLIENT, headers: sameOrigin,
  })
  assert.equal(locked.status, 429, 'the 9th attempt must be throttled')
  assert.match(locked.body.error, /Too many failed attempts/)
  // Even the correct PIN is refused while the window is open: the lock is on
  // the address, not on the guess.
  const correctDuringLock = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id, pin: '4321' },
    remoteAddress: LAN_CLIENT, headers: sameOrigin,
  })
  assert.equal(correctDuringLock.status, 429)

  // A different address is unaffected.
  const otherDevice = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id, pin: '4321' },
    remoteAddress: '192.168.1.51', headers: sameOrigin,
  })
  assert.equal(otherDevice.status, 200, otherDevice.text)

  // Resetting the limiter (fixture hook) re-opens the address.
  f.server.state.authResetInMemoryState()
  const afterReset = await f.server.request('POST', '/api/profiles/switch', {
    body: { id: kid.id, pin: '4321' },
    remoteAddress: LAN_CLIENT, headers: sameOrigin,
  })
  assert.equal(afterReset.status, 200, afterReset.text)
})

test('a missing PIN and a wrong PIN answer differently but both count as failures', async t => {
  // The split exists for the switcher's two branches: "no PIN" opens the
  // prompt (stale hasPin), "wrong PIN" is shown inline. Neither may soften the
  // shared login limiter — a client must not get unlimited guesses by varying
  // which of the two refusals it provokes.
  const f = await fixture(t)
  const kid = await createProfile(f.server, 'Kid')
  await f.server.request('PUT', `/api/profiles/${kid.id}/pin`, { body: { pin: '4321' } })
  const sameOrigin = { Origin: originOf(f.server) }
  const attempt = (pin) => f.server.request('POST', '/api/profiles/switch', {
    body: pin === undefined ? { id: kid.id } : { id: kid.id, pin },
    remoteAddress: LAN_CLIENT, headers: sameOrigin,
  })

  const missing = await attempt()
  assert.equal(missing.status, 403)
  assert.equal(missing.body.error, 'This profile is protected by a PIN')
  const wrong = await attempt('0000')
  assert.equal(wrong.status, 403)
  assert.equal(wrong.body.error, 'Incorrect PIN')

  for (let remaining = 0; remaining < 6; remaining += 1) {
    const refusal = await attempt(`111${remaining}`)
    assert.equal(refusal.status, 403)
    assert.equal(refusal.body.error, 'Incorrect PIN')
  }
  // Eight failures of either kind have been used; even the correct PIN is
  // refused inside the window.
  const locked = await attempt('4321')
  assert.equal(locked.status, 429)
  assert.match(locked.body.error, /Too many failed attempts/)
})

test('watch progress and ratings stay isolated per profile', async t => {
  const f = await fixture(t)
  const kid = await createProfile(f.server, 'Kid')

  // The kid watches first.
  const kidProgress = await f.server.request('PUT', `/api/videos/${f.id}/progress`, {
    body: { position: 100, duration: 200, session: 'kid', seq: 1 },
    headers: { Cookie: profileCookie(kid.id) },
  })
  assert.equal(kidProgress.status, 200, kidProgress.text)
  assert.equal(kidProgress.body.data.position, 100)

  // The default member rates the video.
  const rating = await f.server.request('PUT', `/api/videos/${f.id}/meta`, {
    body: { rating: 4 },
  })
  assert.equal(rating.status, 200, rating.text)
  assert.equal(rating.body.data.rating, 4)
  assert.equal(rating.body.data.ratingSource, 'user')

  // Each view shows exactly its own slice.
  const kidView = await f.server.request('GET', '/api/videos', {
    headers: { Cookie: profileCookie(kid.id) },
  })
  const kidVideo = kidView.body.data.videos.find(video => video.id === f.id)
  assert.equal(kidVideo.watch.position, 100, 'the kid sees their own progress')
  assert.equal(kidVideo.meta.rating, 0, 'the kid does not see the default member rating')
  assert.equal(kidVideo.meta.ratingSource, undefined)

  const defaultView = await f.server.request('GET', '/api/videos')
  const defaultVideo = defaultView.body.data.videos.find(video => video.id === f.id)
  assert.equal(defaultVideo.watch, null, 'the default member has no progress')
  assert.equal(defaultVideo.meta.rating, 4)

  // Writing from the kid's device must not touch the default member's rows.
  await f.server.request('PUT', `/api/videos/${f.id}/meta`, {
    body: { rating: 2 }, headers: { Cookie: profileCookie(kid.id) },
  })
  const state = f.server.state.getState()
  assert.equal(state.profileVideoMeta[`${kid.id}:${f.id}`]?.rating, 2, 'the kid override row holds their rating')
  assert.equal(state.profileVideoMeta[`default:${f.id}`]?.rating, 4, 'the default override row is untouched')
  // A rating-only write never creates a shared base row at all.
  assert.equal(state.videoMeta[f.id]?.rating ?? 0, 0, 'hand-set ratings never enter the shared base')
})

test('history, stats and deletion follow the profile', async t => {
  const f = await fixture(t)
  const kid = await createProfile(f.server, 'Kid')
  await f.server.request('PUT', `/api/videos/${f.id}/progress`, {
    body: { position: 100, duration: 200, session: 'kid', seq: 1 },
    headers: { Cookie: profileCookie(kid.id) },
  })

  const kidHistory = await f.server.request('GET', '/api/watch-history', {
    headers: { Cookie: profileCookie(kid.id) },
  })
  assert.equal(kidHistory.body.data.entries.length, 1)
  const defaultHistory = await f.server.request('GET', '/api/watch-history')
  assert.equal(defaultHistory.body.data.entries.length, 0, 'the default member has no history')

  const kidStats = await f.server.request('GET', '/api/watch-stats', {
    headers: { Cookie: profileCookie(kid.id) },
  })
  assert.ok(kidStats.body.data.totals.plays >= 1, 'the session lands in the kid stats')
  const defaultStats = await f.server.request('GET', '/api/watch-stats')
  assert.equal(defaultStats.body.data.totals.plays, 0)

  // Deleting the kid removes their rows; the default member is untouched.
  const removed = await f.server.request('DELETE', `/api/profiles/${kid.id}`, { body: {} })
  assert.equal(removed.status, 200, removed.text)
  const state = f.server.state.getState()
  assert.equal(state.watchState[`${kid.id}:${f.id}`], undefined)
  assert.equal(state.videoMeta[f.id], undefined)
  assert.equal((await f.server.request('GET', '/api/watch-history')).body.data.entries.length, 0)
  const events = f.server.state.select('SELECT COUNT(*) AS count FROM play_events WHERE profile_id = ?', kid.id)
  assert.equal(events[0].count, 0, 'the session history dies with the profile')
})
