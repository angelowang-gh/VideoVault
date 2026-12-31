'use strict'

// Redaction at the log exit: HLS and cast links carry their playback token in
// the URL query (?token=...), and the request log, the audit line and the
// error log embed req.originalUrl verbatim. The redaction lives inside the
// logger's line builder, so every sink — stdout, stderr and data/logs/
// server.log — gets the same rule. These tests drive the real middleware stack
// (harness identical to error-middleware.test.cjs) and the real file sink in
// an isolated process, then assert the raw token appears nowhere while the
// diagnostic content (method, path, non-sensitive params, status, duration,
// error cause) survives.

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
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
const compiledServer = require('./server-bundle.cjs')

function makeFakeSpawn() {
  return () => {
    const child = new (projectRequire('events').EventEmitter)()
    child.unref = () => {}
    return child
  }
}

async function startServer(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-log-redact-'))
  let capturedApp
  const logged = []
  const sink = text => { logged.push(String(text)); return true }
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    // Registered BEFORE the bundle adds anything of its own (same as
    // error-middleware.test.cjs): a failure here travels forward through the
    // whole stack and reaches the JSON error middleware the bundle installs
    // last.
    capturedApp.get('/api/__test/throw', () => { throw new Error('boom before headers') })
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
  // Registered AFTER the bundle's own middleware chain: the request log (with
  // the redaction inside it) must run before these test routes match.
  // fail-late answers 500 JSON itself — a failing endpoint's log line is what
  // the redaction assertions below inspect.
  capturedApp.get('/api/__test/ok', (_req, res) => { res.json({ ok: true }) })
  capturedApp.post('/api/__test/mutate', (_req, res) => { res.json({ ok: true }) })
  capturedApp.get('/api/__test/fail-late', (_req, res) => {
    res.status(500).json({ success: false, error: 'Internal server error' })
  })
  const closeDatabase = typeof module.exports.__closeDatabase === 'function' ? module.exports.__closeDatabase : null
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    if (closeDatabase) closeDatabase()
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      })
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  return { port: server.address().port, logged: () => logged }
}

function requestJson(port, method, route) {
  return new Promise((resolve, reject) => {
    const payload = method === 'POST' ? '{}' : undefined
    const req = http.request({
      hostname: '127.0.0.1', port, path: route, method, agent: false,
      headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

function assertNoRawToken(lines, token) {
  for (const line of lines) {
    assert.ok(!line.includes(token), `the raw token leaked into a log line: ${line.slice(0, 200)}`)
  }
}

test('a successful token-bearing request logs a redacted query and keeps the diagnostics', async t => {
  const server = await startServer(t)

  const answer = await requestJson(server.port, 'GET', '/api/__test/ok?token=SECRET-GET&x=2')
  assert.equal(answer.status, 200)

  const lines = server.logged()
  assertNoRawToken(lines, 'SECRET-GET')
  const requestLine = lines.find(line => /GET \/api\/__test\/ok\?token=<redacted>&x=2 200 \d+ms/.test(line))
  assert.ok(requestLine, `the redacted request line is missing:\n${lines.join('\n')}`)
})

test('the audit line for a mutating token-bearing request is redacted too', async t => {
  const server = await startServer(t)

  const answer = await requestJson(server.port, 'POST', '/api/__test/mutate?token=SECRET-POST')
  assert.equal(answer.status, 200)

  const lines = server.logged()
  assertNoRawToken(lines, 'SECRET-POST')
  const auditLine = lines.find(line => /\[audit\] POST \/api\/__test\/mutate\?token=<redacted> 200 from .+ \((host|lan)\)/.test(line))
  assert.ok(auditLine, `the redacted audit line is missing:\n${lines.join('\n')}`)
})

test('a failing token-bearing request redacts stdout and stderr and keeps the diagnostics', async t => {
  const server = await startServer(t)

  // A failing endpoint registered late (after the request log) answers 500
  // JSON; its log line carries the originalUrl with the token.
  const answer = await requestJson(server.port, 'GET', '/api/__test/fail-late?token=SECRET-FAIL')
  assert.equal(answer.status, 500)
  assert.deepEqual(JSON.parse(answer.text), { success: false, error: 'Internal server error' })

  const lines = server.logged()
  assertNoRawToken(lines, 'SECRET-FAIL')
  // stdout: the request line.
  assert.ok(lines.some(line => /GET \/api\/__test\/fail-late\?token=<redacted> 500 \d+ms/.test(line)), 'the redacted request line is missing')

  // The early-registered throw route rides the app's own /api error
  // middleware: the client keeps the error reason (the app's contract), the
  // server-side error line is redacted, and no token appears anywhere.
  const thrown = await requestJson(server.port, 'GET', '/api/__test/throw?token=SECRET-THROW')
  assert.equal(thrown.status, 500)
  assert.ok(thrown.text.includes('boom before headers'), 'the app keeps the error reason visible to the API client')
  assertNoRawToken(lines.concat([thrown.text]), 'SECRET-THROW')
  assert.ok(lines.some(line => /GET \/api\/__test\/throw\?token=<redacted> failed:/.test(line)), 'the redacted error line is missing')
  assert.ok(server.logged().some(line => line.includes('boom before headers')), 'the cause is logged server-side')
})

test('the file sink redacts too: server.log carries no raw token after installLogFile', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-logredact-file-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const script = `
    import { installLogFile, logInfo, logError, logFilePath } from './server/core/logger.ts'
    installLogFile()
    logInfo('GET /video-stream/v1/master.m3u8?token=SECRET-FILE 200 3ms')
    logError('GET /video-stream/v1/master.m3u8?token=SECRET-FILE failed:', new Error('boom in file'))
    process.stdout.write('LOGFILE:' + logFilePath())
  `
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: projectRoot,
    env: { ...process.env, VIDEOVAULT_DATA_DIR: root },
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(result.status, 0, `logger child failed: ${result.stderr}`)
  const marker = result.stdout.split('LOGFILE:').pop()
  const logFile = marker.trim()
  assert.ok(fs.existsSync(logFile), `the log file was not written: ${logFile}`)
  const contents = fs.readFileSync(logFile, 'utf8')
  assert.ok(!contents.includes('SECRET-FILE'), 'the raw token leaked into server.log')
  assert.ok(contents.includes('token=<redacted>'), 'the redacted placeholder is missing')
  assert.ok(contents.includes('boom in file'), 'the error cause must stay diagnosable')
})
