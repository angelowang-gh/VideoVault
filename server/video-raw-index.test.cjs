'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')

// The raw-video lookup index shared by /video-stream and every per-video
// endpoint. A miss used to wipe the index and rebuild it from the whole scan
// cache — O(library) per request, repeatable at request rate with random ids
// on a LAN-open install. The fix caches the negative answer per scan-cache
// generation: the rebuild would serve the same committed cache in production,
// so a same-generation miss is authoritative. These tests count actual index
// builds through the harness instrumentation.
const { startServer } = (() => {
  const http = require('node:http')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const projectRoot = path.resolve(__dirname, '..')
  const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
  const express = projectRequire('express')
  const sourcePath = path.join(__dirname, 'index.ts')
  const compiledServer = require('./server-bundle.cjs')

  async function startServer(tempRoot) {
    let capturedApp
    const timers = new Set()
    const wrappedExpress = Object.assign(function (...args) {
      assert.equal(capturedApp, undefined)
      capturedApp = express(...args)
      capturedApp.listen = () => capturedApp
      return capturedApp
    }, express)
    const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
    const module = { exports: {} }
    const instrumentation = `
      module.exports.__rawIndex = {
        enableProduction: markProductionListening,
        builds: () => videoRawIndexBuilds,
        lookup: videoId => findVideo(loadData(true), videoId) !== null,
        idOf: filePath => generateVideoId(filePath),
        invalidate: invalidateScanCache,
        jobStates: () => [...scanJobs.values()].map(job => job.state),
        settle: () => Promise.all([...scanRevalidateInFlight.values()]),
      }
    `
    vm.runInNewContext(compiledServer + instrumentation, {
      require: id => {
        if (id === 'express') return wrappedExpress
        if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
        if (id === 'child_process' || id === 'node:child_process') {
          return { ...projectRequire('child_process'), spawn: () => { throw new Error('no spawn in raw-index tests') } }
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
      setTimeout: (callback, delay, ...args) => {
        const timer = setTimeout(callback, delay, ...args)
        timers.add(timer)
        return timer
      },
      clearTimeout,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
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
      scan: module.exports.__rawIndex,
      async stop() {
        for (const timer of timers) clearTimeout(timer)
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
  return { startServer }
})()

async function until(call, predicate, label) {
  for (let i = 0; i < 300; i++) {
    const value = await call()
    if (predicate(value)) return value
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`condition not met: ${label}`)
}

async function fixture(t, { production }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-rawidx-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library, { recursive: true })
  for (const [index, name] of ['clip-alpha.mp4', 'clip-beta.mp4'].entries()) {
    const filePath = path.join(library, name)
    fs.writeFileSync(filePath, Buffer.alloc(1024, index))
    fs.utimesSync(filePath, new Date('2024-01-01'), new Date('2024-01-01'))
  }
  server = await startServer(root)
  const scan = server.scan
  if (production) scan.enableProduction()
  const added = await server.request('POST', '/api/scan-paths', { path: library })
  assert.equal(added.status, 200, added.text)
  if (production) {
    // The scan-path add starts a scan job in production; the generation only
    // bumps once the walk commits, so the tests must wait it out.
    await until(
      () => scan.jobStates(),
      states => states.length > 0 && states.every(state => state !== 'scanning'),
      'scan job to finish',
    )
    await scan.settle()
  }
  return { root, library, scan }
}

test('in production, repeated unknown ids cost one index build per generation', async t => {
  const f = await fixture(t, { production: true })
  // First miss builds the index once.
  assert.equal(f.scan.lookup('v_zzunknown0'), false)
  assert.equal(f.scan.builds(), 1)
  // The flood: every further miss answers from the cached negative verdict.
  for (let i = 1; i < 9; i++) {
    assert.equal(f.scan.lookup(`v_zzunknown${i}`), false)
  }
  assert.equal(f.scan.builds(), 1, 'same-generation misses must not rebuild the index')
  // Known ids keep flowing through the same index without a rebuild.
  assert.equal(f.scan.lookup(f.scan.idOf(path.join(f.library, 'clip-alpha.mp4'))), true)
  assert.equal(f.scan.builds(), 1)
})

test('in production, a generation bump restores full discovery', async t => {
  const f = await fixture(t, { production: true })
  assert.equal(f.scan.lookup('v_zzunknown'), false)
  assert.equal(f.scan.builds(), 1)

  // A file lands in the library and the cache is invalidated (what the
  // watcher-driven invalidation and committed rescans do). The next lookup
  // rebuilds once — over fresh disk, invalidated paths never reload the
  // snapshot — and finds the new file.
  const latePath = path.join(f.library, 'clip-late.mp4')
  fs.writeFileSync(latePath, Buffer.alloc(1024, 9))
  f.scan.invalidate(f.library)
  assert.equal(f.scan.lookup(f.scan.idOf(latePath)), true)
  assert.equal(f.scan.builds(), 2)
  // The negative answers of the old generation are gone with it: one build
  // covers the whole new generation, further misses stay free.
  assert.equal(f.scan.lookup('v_zzunknown'), false)
  assert.equal(f.scan.builds(), 2)
})

test('outside production the per-request fresh scan stays: a new file is found immediately', async t => {
  const f = await fixture(t, { production: false })
  assert.equal(f.scan.lookup('v_zzunknown'), false)
  // No invalidation step at all: the miss-path rebuild revalidates the scan
  // cache synchronously outside production, so a file dropped into the folder
  // is found by the very next lookup — the freshness the original fallback
  // provided must survive.
  const latePath = path.join(f.library, 'clip-dev-late.mp4')
  fs.writeFileSync(latePath, Buffer.alloc(1024, 7))
  assert.equal(f.scan.lookup(f.scan.idOf(latePath)), true)
})
