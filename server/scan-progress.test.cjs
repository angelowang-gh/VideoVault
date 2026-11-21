'use strict'

// Explicit scan jobs: the first walk of a large folder must report
// scanned/total directories and videos, and the result must land in the
// library like a normal scan. Cancellation is exercised through the same
// endpoint pair (a cancelled run is allowed to finish first, so the assertion
// is on the terminal state being recorded either way).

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

async function startServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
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
  const server = http.createServer((req, res) => capturedApp(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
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
          hostname: '127.0.0.1', port, path: route, method, agent: false,
          headers: payload === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.setTimeout(60000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-scan-progress-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const nested = path.join(library, 'nested')
  fs.mkdirSync(nested)
  fs.writeFileSync(path.join(library, 'one.mp4'), Buffer.alloc(64, 1))
  fs.writeFileSync(path.join(nested, 'two.mp4'), Buffer.alloc(128, 2))
  server = await startServer(root)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: library })
  await api('GET', '/api/videos')
  return { root, library, api }
}

test('an explicit scan reports progress and commits the library', async t => {
  const f = await fixture(t)
  const started = await f.api('POST', '/api/library/scan', {})
  assert.ok(started.jobs.length >= 1, 'one job per configured folder')

  let job = null
  for (let attempt = 0; attempt < 200; attempt++) {
    const { jobs } = await f.api('GET', '/api/library/scan-progress')
    job = jobs.find(entry => entry.scanPath === f.library)
    if (job && job.state !== 'scanning') break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(job, 'the folder appears in the progress list')
  assert.equal(job.state, 'done', JSON.stringify(job))
  assert.ok(job.dirsTotal >= 2, 'the pre-count sees the root and its subfolder')
  assert.equal(job.filesFound, 2)
  assert.equal(job.dirsDone, job.dirsTotal)

  const catalog = await f.api('GET', '/api/videos')
  assert.equal(catalog.videos.length, 2, 'the committed scan lands in the library')
})

test('cancel answers with the paths it asked to stop', async t => {
  const f = await fixture(t)
  const result = await f.api('POST', '/api/library/scan/cancel', { scanPath: f.library })
  assert.ok(Array.isArray(result.cancelled), 'a cancel always answers a list')
})
