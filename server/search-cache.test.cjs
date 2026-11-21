'use strict'

// The row-level search caches: the haystack used to be rebuilt for every row
// on every query; it now hangs off the memo-held row objects and re-derives
// when the meta version moves. These tests pin the correctness contract that
// matters more than the speedup: an edit (title, tag rename) is reflected in
// the very next query, never served stale from the cache.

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-searchcache-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  fs.writeFileSync(path.join(library, 'matrix-clip.mp4'), Buffer.alloc(1024, 1))
  fs.writeFileSync(path.join(library, 'casino-clip.mp4'), Buffer.alloc(2048, 2))
  server = await startServer(root)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: library })
  // Warm the rows memo AND the per-row caches: the first search populates
  // them, and everything after must not serve stale rows.
  await api('GET', '/api/videos')
  const idFor = async name => {
    const page = await api('GET', '/api/videos?limit=50')
    const found = page.videos.find(video => video.name === name)
    assert.ok(found, `${name} must be scanned`)
    return found.id
  }
  return {
    root, library, server, api,
    idFor,
    search: async term => {
      const page = await api('GET', `/api/videos?searchQuery=${encodeURIComponent(term)}`)
      return page.videos.map(video => video.name).sort()
    },
  }
}

test('a title edit is reflected in the very next search (cache re-derives on metaVersion)', async t => {
  const f = await fixture(t)
  const id = await f.idFor('matrix-clip.mp4')
  // Prime the row cache with the current (empty) meta: query once.
  assert.deepEqual(await f.search('matrix'), ['matrix-clip.mp4'])
  assert.deepEqual(await f.search('wind'), [], 'no title yet — the term must miss')

  await f.api('PUT', `/api/videos/${id}/meta`, { title: 'Second Wind' })
  // The very next query must see the new title, not the cached haystack.
  assert.deepEqual(await f.search('wind'), ['matrix-clip.mp4'])
  // "matrix" still hits by the filename — the name is always in the haystack.
  assert.deepEqual(await f.search('matrix'), ['matrix-clip.mp4'])
})

test('a tag rename is reflected in the very next search (tag names join live)', async t => {
  const f = await fixture(t)
  const id = await f.idFor('casino-clip.mp4')
  const tag = await f.api('POST', '/api/tags', { name: 'Heist', color: 'blue' })
  await f.api('PUT', `/api/videos/${id}/tags`, { tagIds: [tag.id] })

  assert.deepEqual(await f.search('heist'), ['casino-clip.mp4'], 'the tag hits before the rename')

  await f.api('PUT', `/api/tags/${tag.id}`, { name: 'Caper' })
  assert.deepEqual(await f.search('caper'), ['casino-clip.mp4'], 'the renamed tag hits immediately')
  assert.deepEqual(await f.search('heist'), [], 'the old tag name must miss immediately')
})

test('pinyin search works and repeats return stable results', async t => {
  const f = await fixture(t)
  const id = await f.idFor('matrix-clip.mp4')
  await f.api('PUT', `/api/videos/${id}/meta`, { title: '战火' })

  // Primes the row cache, then the pinyin fields ride along per row.
  assert.deepEqual(await f.search('zhanhuo'), ['matrix-clip.mp4'], 'full pinyin of the title hits')
  assert.deepEqual(await f.search('zh'), ['matrix-clip.mp4'], 'initials hit')
  // A second run goes through the caches — results must not drift.
  assert.deepEqual(await f.search('zhanhuo'), ['matrix-clip.mp4'])
  assert.deepEqual(await f.search('wind'), [])
})
