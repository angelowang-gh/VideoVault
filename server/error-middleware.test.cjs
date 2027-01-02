'use strict'

// The JSON error middleware at the end of server/index.ts stands between a
// missed throw and Express's HTML 500, which would break the JSON contract the
// UI and the LAN API clients rely on. No test reached it before; both of its
// branches are pinned here. A failure before any byte is sent answers with the
// generic JSON 500. A failure after the response has started on the wire
// cannot answer anything, so it is handed to Express's default handler, which
// destroys the socket: the client sees a cut-off response instead of a
// connection that never ends. The middleware used to return silently there,
// and the error went unlogged.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const { makeIsolatedProcess } = require('./test-process.cjs')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
// Compile the actual middleware without importing the production port-3001 listener.
const compiledServer = require('./server-bundle.cjs')

function makeFakeSpawn() {
  return () => {
    const child = new (projectRequire('events').EventEmitter)()
    child.unref = () => {}
    return child
  }
}

// Boots the real middleware stack over a throwaway data directory. The test
// routes are the only thing added to it.
async function startServer(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-error-middleware-'))
  let capturedApp
  // Every line the server puts out, from both of its writers: the logger
  // goes through process.stderr/stdout, the bare console.* calls through the
  // console below.
  const logged = []
  const sink = text => { logged.push(String(text)); return true }
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    // Registered before the bundle adds anything of its own, so a failure
    // here travels the whole stack and reaches the error middleware the
    // bundle installs last.
    capturedApp.get('/__test/throw', () => { throw new Error('boom before headers') })
    capturedApp.get('/__test/throw-after-write', (_req, res) => {
      res.type('text/plain').write('partial')
      throw new Error('boom after headers')
    })
    // The API envelope's own already-on-the-wire branch: same failure shape,
    // but under a route the envelope claims.
    capturedApp.get('/api/__test/throw-after-write', (_req, res) => {
      res.type('text/plain').write('partial')
      throw new Error('boom after headers')
    })
    return capturedApp
  }, express)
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
    process: makeIsolatedProcess({
      cwd: { value: () => root },
      env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
      stderr: { value: { write: sink } },
      stdout: { value: { write: sink } },
    }),
    Buffer,
    TextDecoder,
    TextEncoder,
    console: {
      log() {},
      warn() {},
      error: (...parts) => logged.push(parts.map(String).join(' ')),
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  const closeDatabase = typeof module.exports.__closeDatabase === 'function' ? module.exports.__closeDatabase : null
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  // One hook, in one order: the server and its database go first, then the
  // root they sit in. after hooks run in the order they are registered, and
  // the reverse order leaves the database open under Windows (EPERM on
  // removal). The removal is checked, not assumed.
  t.after(async () => {
    if (closeDatabase) closeDatabase()
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
        // Whatever is still open — a response nobody ended — goes with it.
        server.closeAllConnections()
      })
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    assert.ok(!fs.existsSync(root), `${root} was not removed`)
  })
  return { port: server.address().port, logged: () => logged }
}

function requestJson(port, route) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: route, agent: false }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, type: res.headers['content-type'], text })
      })
    }).on('error', reject)
  })
}

// How a response ended. 'hung' when nothing ended it within the window: no
// end, error or close — the connection simply stayed open. The client side is
// then destroyed too, or its open socket would keep the test process alive.
function settle(port, route, windowMs = 3000) {
  return new Promise(resolve => {
    let settled = false
    const done = outcome => { if (!settled) { settled = true; resolve(outcome) } }
    const req = http.get({ hostname: '127.0.0.1', port, path: route, agent: false }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      const report = how => {
        clearTimeout(timer)
        done({ how, body: Buffer.concat(chunks).toString('utf8'), complete: res.complete })
      }
      res.on('end', () => report('end'))
      res.on('aborted', () => report('aborted'))
      res.on('error', err => report(`response error ${err.code}`))
      res.on('close', () => report('close'))
    })
    const timer = setTimeout(() => {
      done({ how: 'hung', body: '', complete: false })
      req.destroy()
    }, windowMs)
    req.on('error', err => {
      clearTimeout(timer)
      done({ how: `request error ${err.code}`, body: '', complete: false })
    })
  })
}

test('a failure before any byte is sent answers with the generic JSON 500', async t => {
  const server = await startServer(t)

  const answer = await requestJson(server.port, '/__test/throw')

  assert.equal(answer.status, 500)
  assert.match(String(answer.type), /^application\/json/)
  assert.deepEqual(JSON.parse(answer.text), { success: false, error: 'Internal server error' })
  assert.ok(!answer.text.includes('boom'), 'the cause stays off the wire')
  assert.ok(server.logged().some(line => line.includes('boom before headers')), 'the cause is logged server-side')
})

test('a failure after the response has started cuts the connection off instead of leaving it open', async t => {
  const server = await startServer(t)

  const outcome = await settle(server.port, '/__test/throw-after-write')

  assert.notEqual(outcome.how, 'hung', 'the response never ended: the socket was left open')
  assert.equal(outcome.complete, false, 'the response must not end as a complete one')
  assert.equal(outcome.body, 'partial')
  // Nothing more can reach the client, so the server log is the only place
  // this failure leaves a trace.
  assert.ok(server.logged().some(line => line.includes('boom after headers')), 'the cause is logged server-side')
})

test('an API failure after the response has started cuts the connection off instead of leaving it open', async t => {
  // The API envelope used to `return` on sent headers just like the fallback
  // middleware below it did: a streaming response failing mid-flight hung
  // until the client gave up.
  const server = await startServer(t)

  const outcome = await settle(server.port, '/api/__test/throw-after-write')

  assert.notEqual(outcome.how, 'hung', 'the response never ended: the socket was left open')
  assert.equal(outcome.complete, false, 'the response must not end as a complete one')
  assert.equal(outcome.body, 'partial')
  assert.ok(server.logged().some(line => line.includes('boom after headers')), 'the cause is logged server-side')
})
