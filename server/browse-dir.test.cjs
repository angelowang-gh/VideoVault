'use strict'

// Tests for the folder-picker backend: drive roots without a path, filtered
// and sorted subdirectory listings below one, and the clear errors that
// replace the old silent nothing-found experience of a mistyped path.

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
  const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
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
  const server = http.createServer(capturedApp)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(route) {
      return new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method: 'GET', agent: false,
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => resolve({
            status: res.statusCode,
            text: Buffer.concat(chunks).toString('utf8'),
          }))
        })
        req.on('error', reject)
        req.setTimeout(10000, () => req.destroy(new Error(`GET ${route} timed out`)))
        req.end()
      })
    },
  }
}

test('no path lists drive roots', { skip: process.platform !== 'win32' && 'drive-root enumeration is a Windows concept (linux roots are mounts, already covered by the dir tree tests)' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-browse-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const server = await startServer(root)
  try {
    const response = await server.request('/api/browse-dir')
    assert.equal(response.status, 200, response.text)
    const data = JSON.parse(response.text).data
    assert.equal(data.current, null)
    assert.equal(data.parent, null)
    assert.ok(Array.isArray(data.entries) && data.entries.length >= 1, 'at least one drive exists')
    for (const entry of data.entries) {
      assert.match(entry.path, /^[A-Z]:\\$/)
      assert.equal(entry.name, entry.path)
    }
  } finally {
    await server.stop()
  }
})

test('a directory lists only its subdirectories, sorted, system folders skipped', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-browse-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  // Browse a dedicated subfolder: the server itself creates data/ next to
  // everything else, and the picker must not have to care.
  const browseRoot = path.join(root, 'library')
  fs.mkdirSync(browseRoot)
  fs.mkdirSync(path.join(browseRoot, 'Movies'))
  fs.mkdirSync(path.join(browseRoot, 'archive'))
  fs.mkdirSync(path.join(browseRoot, '$RECYCLE.BIN'))
  fs.mkdirSync(path.join(browseRoot, 'System Volume Information'))
  fs.writeFileSync(path.join(browseRoot, 'note.txt'), 'x')
  const server = await startServer(root)
  try {
    const response = await server.request(`/api/browse-dir?path=${encodeURIComponent(browseRoot)}`)
    assert.equal(response.status, 200, response.text)
    const data = JSON.parse(response.text).data
    assert.equal(data.current, browseRoot)
    assert.ok(data.parent && data.parent.length < browseRoot.length, 'parent points one level up')
    assert.deepEqual(data.entries.map(entry => entry.name), ['archive', 'Movies'], 'files and system folders are skipped, dirs sorted')
  } finally {
    await server.stop()
  }
})

test('a drive root answers with a null parent', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-browse-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const driveRoot = path.parse(root).root
  const server = await startServer(root)
  try {
    const response = await server.request(`/api/browse-dir?path=${encodeURIComponent(driveRoot)}`)
    assert.equal(response.status, 200, response.text)
    const data = JSON.parse(response.text).data
    assert.equal(data.current, driveRoot)
    assert.equal(data.parent, null, 'a drive root has no parent')
  } finally {
    await server.stop()
  }
})

test('bad paths answer with actionable errors instead of silence', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-browse-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  fs.writeFileSync(path.join(root, 'note.txt'), 'x')
  const server = await startServer(root)
  try {
    const missing = await server.request(`/api/browse-dir?path=${encodeURIComponent(path.join(root, 'nope'))}`)
    assert.equal(missing.status, 400)
    assert.match(missing.text, /Path does not exist/)
    const file = await server.request(`/api/browse-dir?path=${encodeURIComponent(path.join(root, 'note.txt'))}`)
    assert.equal(file.status, 400)
    assert.match(file.text, /Path is not a folder/)
  } finally {
    await server.stop()
  }
})
