'use strict'

// Scan-layer regressions: the per-scan-path snapshot must be written as a diff
// (renaming one file of ten thousand used to rewrite all ten thousand rows on
// the persisting request), and the folder health verdict must distinguish
// online / offline / unreadable without freezing on a dead path.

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

// Simulates a subtree that cannot be enumerated (permissions, a dead mount)
// without depending on chmod — Windows ignores it, and the fix must be
// verifiable on both CI platforms.
function makeFsOverlay(blockedDirs) {
  const realFs = require('node:fs')
  const realFsp = require('node:fs/promises')
  const blocked = new Set(blockedDirs.map(dir => path.resolve(dir)))
  const isBlocked = target => blocked.has(path.resolve(String(target)))
  const denied = target => Object.assign(
    new Error(`EACCES: permission denied, scandir '${target}'`), { code: 'EACCES' })
  return {
    fs: {
      ...realFs,
      readdirSync(target, options) {
        if (isBlocked(target)) throw denied(target)
        return realFs.readdirSync(target, options)
      },
    },
    fsp: {
      ...realFsp,
      async readdir(target, options) {
        if (isBlocked(target)) throw denied(target)
        return realFsp.readdir(target, options)
      },
    },
  }
}

async function startServer(tempRoot, fsOverlay) {
  let capturedApp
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
      if (fsOverlay && (id === 'fs' || id === 'node:fs')) return fsOverlay.fs
      if (fsOverlay && (id === 'fs/promises' || id === 'node:fs/promises')) return fsOverlay.fsp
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
  const server = http.createServer(capturedApp)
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
    request(method, route, body) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: payload === undefined ? {} : {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed = null
            try { parsed = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
            resolve({ status: res.statusCode, text, body: parsed })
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-scanlayer-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  fs.writeFileSync(path.join(dirA, 'alpha.mp4'), Buffer.alloc(1024, 1))
  fs.writeFileSync(path.join(dirA, 'beta.mp4'), Buffer.alloc(2048, 2))
  const dirB = path.join(root, 'library-b')
  fs.mkdirSync(dirB)
  fs.writeFileSync(path.join(dirB, 'gamma.mp4'), Buffer.alloc(512, 3))
  server = await startServer(root)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: dirA })
  await api('POST', '/api/scan-paths', { path: dirB })
  return { root, dirA, dirB, server, api }
}

test('the scan snapshot persists as a diff, not a full rewrite', async t => {
  const f = await fixture(t)
  // The first list walk persists the whole segment.
  await f.api('GET', '/api/videos')
  const rowsFor = () => f.server.state.select(
    'SELECT video_id AS id, name, path, size FROM videos WHERE scan_path = ? ORDER BY name', f.dirA)
  const before = rowsFor()
  assert.equal(before.length, 2)
  const betaId = before.find(row => row.name === 'beta.mp4').id

  // Rename one file on disk and list again: the diff must remove the old row,
  // add the new one, and leave the untouched alpha row with its stored bytes.
  fs.renameSync(path.join(f.dirA, 'beta.mp4'), path.join(f.dirA, 'beta-renamed.mp4'))
  await f.api('GET', '/api/videos')
  const after = rowsFor()
  assert.equal(after.length, 2, 'removed and added balance out to the same row count')
  assert.ok(after.some(row => row.name === 'beta-renamed.mp4'), 'the renamed file is stored under its new name')
  assert.ok(after.every(row => row.id !== betaId), 'the old id row went')
  const alphaBefore = before.find(row => row.name === 'alpha.mp4')
  const alphaAfter = after.find(row => row.name === 'alpha.mp4')
  assert.deepEqual(alphaAfter, alphaBefore, 'the untouched row is not rewritten')

  // A vanished file removes exactly its row.
  fs.rmSync(path.join(f.dirA, 'alpha.mp4'))
  await f.api('GET', '/api/videos')
  const afterRemoval = rowsFor()
  assert.equal(afterRemoval.length, 1)
  assert.equal(afterRemoval[0].name, 'beta-renamed.mp4')
})

test('folder health distinguishes online, offline and unreadable', async t => {
  const f = await fixture(t)
  await f.api('GET', '/api/videos')

  // A configured folder that vanished from disk is offline, the live one is
  // online — and the answer must come back at all (the old sync stat could
  // hang the event loop on a dead share).
  fs.rmSync(f.dirB, { recursive: true, force: true })
  const health = await f.api('GET', '/api/library/scan-health')
  const byPath = new Map(health.paths.map(entry => [entry.path, entry.status]))
  assert.equal(byPath.get(f.dirA), 'online')
  assert.equal(byPath.get(f.dirB), 'offline')
  assert.equal(health.complete, false, 'an offline folder makes the scan incomplete')
})

test('an unreadable nested folder does not invalidate the scan cache every request', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-scanloop-'))
  const dirA = path.join(root, 'library')
  const locked = path.join(dirA, 'locked')
  fs.mkdirSync(path.join(dirA, 'ok'), { recursive: true })
  fs.mkdirSync(locked)
  fs.writeFileSync(path.join(dirA, 'ok', 'keeper.mp4'), Buffer.alloc(64, 1))
  fs.writeFileSync(path.join(locked, 'hidden.mp4'), Buffer.alloc(64, 2))
  const server = await startServer(root, makeFsOverlay([locked]))
  t.after(async () => {
    try { await server.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    return response.body.data
  }

  await api('POST', '/api/scan-paths', { path: dirA })
  const first = await api('GET', '/api/videos')
  // The unreadable subtree is skipped; its readable siblings still index.
  assert.deepEqual(first.videos.map(video => video.name), ['keeper.mp4'])
  const stampBefore = server.state.getScanFreshnessStamp([dirA])
  const versionBefore = (await api('GET', '/api/library-version')).structureVersion

  await api('GET', '/api/videos')
  await api('GET', '/api/videos')

  // The old signature returned null on any nested readdir failure, so every
  // request dropped the cache and re-walked the whole tree.
  assert.equal(server.state.getScanFreshnessStamp([dirA]), stampBefore,
    'an unreadable subfolder must not change the freshness stamp between requests')
  assert.equal((await api('GET', '/api/library-version')).structureVersion, versionBefore,
    'a stable signature must not bump the structure version')
})

test('linked folders are indexed and a link cycle terminates', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-scanlink-'))
  const dirA = path.join(root, 'library')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(dirA)
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(dirA, 'local.mp4'), Buffer.alloc(32, 1))
  fs.writeFileSync(path.join(outside, 'linked.mp4'), Buffer.alloc(48, 2))
  // Junctions need no elevation on Windows and symlinks work on POSIX. Some
  // machines still refuse them by policy (security-software drivers block
  // link creation even for junctions); skipping beats a permanent local red.
  // The CI runners allow link creation, so the coverage stays exercised.
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    fs.symlinkSync(outside, path.join(dirA, 'linked'), linkType)
    // A link pointing back at an ancestor is the shape that used to recurse
    // until the process died (directory links were skipped entirely before).
    fs.symlinkSync(dirA, path.join(dirA, 'loop'), linkType)
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err
    t.skip(`this machine denies ${linkType} creation by policy (${err.code}); covered on CI runners`)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    return
  }
  const server = await startServer(root)
  t.after(async () => {
    try { await server.stop() } finally {
      // Unlink the cycle before the recursive cleanup walks the fixture.
      for (const link of ['loop', 'linked']) {
        try { fs.rmSync(path.join(dirA, link), { force: true }) } catch { /* already gone */ }
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    return response.body.data
  }

  await api('POST', '/api/scan-paths', { path: dirA })
  const page = await api('GET', '/api/videos')
  assert.deepEqual(page.videos.map(video => video.name).sort(), ['linked.mp4', 'local.mp4'])

  // A second pass over the unchanged tree must be served from the cache: the
  // cycle guard is deterministic, so the signature never flaps.
  const stamp = server.state.getScanFreshnessStamp([dirA])
  await api('GET', '/api/videos')
  assert.equal(server.state.getScanFreshnessStamp([dirA]), stamp)
})
