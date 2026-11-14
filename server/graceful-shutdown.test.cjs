'use strict'

// Signal-led shutdown acceptance: SIGTERM must stop accepting connections,
// drain, flush, checkpoint and CLOSE the database (the -wal sidecar gone, the
// handle refuses further use), and exit cleanly. The old handler only killed
// the HLS transcodes and called process.exit(0) immediately. A second signal
// during shutdown must force-exit instead of running the sequence twice.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
const events = require('node:events')
const compiledServer = require('./server-bundle.cjs')

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-shutdown-'))
  const signalHandlers = new Map()
  const exitCalls = []
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    // The production app.listen is stubbed everywhere in the VM harnesses; the
    // shutdown sequence calls close()/closeAllConnections() on the returned
    // "server", so the stub must answer like one: close() reports an
    // immediately drained listener.
    capturedApp.listen = () => capturedApp
    capturedApp.close = callback => { if (callback) setImmediate(callback); return capturedApp }
    capturedApp.closeAllConnections = () => {}
    return capturedApp
  }, express)
  // Signal handlers are captured instead of attached to the real runner
  // process; process.exit is recorded, so invoking the handler here exercises
  // the real shutdown sequence without ending the test process.
  const isolatedProcess = Object.create(process, {
    cwd: { value: () => root },
    env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
    on: {
      value: (eventName, handler) => {
        if (eventName === 'SIGINT' || eventName === 'SIGTERM' || eventName === 'SIGBREAK') {
          signalHandlers.set(eventName, handler)
          return isolatedProcess
        }
        return process.on(eventName, handler)
      },
    },
    exit: {
      value: code => { exitCalls.push(code) },
    },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
      if (id === 'child_process' || id === 'node:child_process') {
        return {
          ...projectRequire('child_process'),
          spawn: () => {
            // A controllable fake child: it only closes when killed, so a
            // held ffmpeg slot stays held until the shutdown drain kills it.
            const child = new events.EventEmitter()
            child.unref = () => {}
            child.kill = () => { child.killed = true; child.emit('close', null, 'SIGTERM') }
            return child
          },
        }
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
  assert.equal(typeof capturedApp, 'function', 'the server must register its app')
  assert.equal(signalHandlers.has('SIGTERM'), true, 'SIGTERM must be handled')
  assert.equal(signalHandlers.has('SIGINT'), true, 'SIGINT must be handled')

  const library = path.join(root, 'library')
  fs.mkdirSync(library, { recursive: true })
  fs.writeFileSync(path.join(library, 'clip.mp4'), Buffer.alloc(1024, 3))
  const state = module.exports.__test
  // Open the database through the real startup path (the module initializes on
  // load) by touching its state; the -wal sidecar must exist while connected.
  assert.ok(fs.existsSync(path.join(root, 'data', 'videovault.db-wal')),
    'a live WAL connection keeps its -wal sidecar')
  // A minimal HTTP surface so tests can drive routes (scan path registration)
  // against the captured app.
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    try { module.exports.__closeDatabase?.() } catch { /* shutdown already closed it */ }
    if (server.listening) {
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const request = (method, route, body) => new Promise((resolve, reject) => {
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
        try { parsed = JSON.parse(text) } catch { /* non-JSON pages resolve as null */ }
        resolve({ status: res.statusCode, text, body: parsed })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
  return { root, library, state, signalHandlers, exitCalls, request }
}

async function until(check, message, timeout = 5000) {
  const deadline = Date.now() + timeout
  do {
    const result = check()
    if (result) return result
    await new Promise(resolve => setImmediate(resolve))
  } while (Date.now() < deadline)
  assert.fail(`Deadline waiting for ${message}`)
}

test('SIGTERM drains, closes the database and exits cleanly; a second signal force-exits', async t => {
  const f = await fixture(t)

  // Invoke the real handler the production code registered.
  f.signalHandlers.get('SIGTERM')()
  await until(() => f.exitCalls.length > 0, 'the shutdown to reach process.exit')

  assert.deepEqual(f.exitCalls, [0], 'a clean drain exits with code 0')
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'videovault.db-wal')), false,
    'the final TRUNCATE checkpoint and close must remove the -wal sidecar')
  assert.throws(() => f.state.select('SELECT COUNT(*) AS n FROM settings'),
    /not open/, 'the database handle must be closed, not left dangling')

  // Re-entry guard: a second signal while shutting down force-exits instead of
  // re-running the sequence against closed resources.
  f.signalHandlers.get('SIGTERM')()
  assert.deepEqual(f.exitCalls, [0, 1], 'the second signal must force-exit with code 1')
})

test('SIGTERM with an in-flight ffmpeg job drains before closing the database', async t => {
  const f = await fixture(t)
  // An in-flight ffmpeg job, represented by a held pool slot: the drain must
  // wait for the deadline before killing and closing, and the fake child must
  // receive the kill (the close callbacks settle during the bounded wait).
  assert.equal(f.state.ffmpegPool.acquire(), true, 'the slot must be free at boot')
  const started = Date.now()
  f.signalHandlers.get('SIGTERM')()
  await until(() => f.exitCalls.length > 0, 'the shutdown with an in-flight job to finish')

  const elapsed = Date.now() - started
  assert.ok(elapsed >= 1400, `the drain must wait for the in-flight job (only ${elapsed}ms)`)
  assert.ok(elapsed < 8000, `the drain must be bounded (${elapsed}ms)`)
  assert.deepEqual(f.exitCalls, [0])
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'videovault.db-wal')), false,
    'the database is closed only after the drain')
  assert.throws(() => f.state.select('SELECT COUNT(*) AS n FROM settings'), /not open/)
})

test('SIGTERM while a probe sits queued rejects it with the sentinel, not an unhandled rejection', async t => {
  const f = await fixture(t)
  // Register the library so a probe target exists.
  const scan = await f.request('POST', '/api/scan-paths', { path: f.library })
  assert.equal(scan.status, 200, scan.text)

  // Hold both background slots: the meta backfill probe (background priority)
  // then parks in the waiters queue, its launch deferred until a slot frees.
  assert.equal(f.state.ffmpegPool.acquire(), true)
  assert.equal(f.state.ffmpegPool.acquire(), true)
  const draining = f.state.metaBackfillTest.drainOnce()
  const raced = await Promise.race([
    draining.then(() => 'settled'),
    new Promise(resolve => setTimeout(() => resolve('queued'), 150)),
  ])
  assert.equal(raced, 'queued', 'the probe must be parked on the pool, not finished')

  // Shutdown suspends launches one macrotask after the HTTP drain resolves;
  // by the time the slot is released here every queued launch rejects with
  // the sentinel instead of spawning. The probe job's cleanup chain derived
  // from .finally() must carry its own catch — an unhandled rejection fails
  // the whole node:test run, which is exactly what this test pins.
  f.signalHandlers.get('SIGTERM')()
  await new Promise(resolve => setTimeout(resolve, 100))
  f.state.ffmpegPool.release()

  await until(() => f.exitCalls.length > 0, 'the shutdown with a queued probe to finish')
  assert.deepEqual(f.exitCalls, [0], 'a cancelled probe must not wedge or fail the shutdown')
  await draining // resolves through captureProbeMeta's rejection handler
  assert.throws(() => f.state.select('SELECT COUNT(*) AS n FROM settings'), /not open/)
})
