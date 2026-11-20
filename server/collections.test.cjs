'use strict'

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
// Compile the actual routes without importing the production port-3001 listener.
const compiledServer = require('./server-bundle.cjs')

// Mirrors the server's generateVideoId: the fixture must derive real ids from real paths.
function generateVideoId(filePath) {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

async function startServer(tempRoot) {
  let capturedApp
  const writes = []
  const observedFs = Object.create(fs)
  for (const method of ['writeFileSync', 'writeFile']) {
    observedFs[method] = (...args) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : args[0]
      assert.equal(typeof file, 'string', 'fixture saves should use a file path')
      const relative = path.relative(tempRoot, file)
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
        'the isolated server must never write outside its temporary fixture')
      writes.push(file)
      return fs[method](...args)
    }
  }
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
      if (id === 'fs' || id === 'node:fs') return observedFs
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
  const port = server.address().port
  return {
    writes,
    state: module.exports.__test,
    resetIO() { writes.length = 0 },
    async stop() {
      if (typeof closeDatabase === "function") closeDatabase()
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
              resolve({
                status: res.statusCode,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.setTimeout(5000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t, { withMoveTarget = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-collections-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videos = {}
  for (const name of ['a.mp4', 'b.mp4', 'c.mp4']) {
    const filePath = path.join(library, name)
    fs.writeFileSync(filePath, Buffer.alloc(16, 1))
    videos[name.replace('.mp4', '')] = generateVideoId(filePath)
  }
  if (withMoveTarget) {
    fs.mkdirSync(path.join(root, 'target'))
    fs.writeFileSync(path.join(root, 'target', 'keep.txt'), 'x')
  }
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  // Batch move is 202 + progress poll now; this collapses the job contract
  // back into the single `{ moved, failed }` shape the assertions use.
  const moveBatch = async body => {
    const started = await api('POST', '/api/videos/batch-move', body, 202)
    for (;;) {
      const progress = await api('GET', `/api/videos/batch-move/progress?batchId=${encodeURIComponent(started.batchId)}`)
      if (progress.state === 'done') return { moved: progress.moved, failed: progress.failed }
      if (progress.state === 'failed') throw new Error(progress.error ?? 'Batch move failed')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  server = await startServer(root)
  await api('POST', '/api/scan-paths', { path: library })
  if (withMoveTarget) await api('POST', '/api/scan-paths', { path: path.join(root, 'target') })
  await api('GET', '/api/videos')
  server.resetIO()
  return { root, server, api, moveBatch, videos, dataFile: path.join(root, 'data', 'app-data.json') }
}

const listCollections = async f => f.api('GET', '/api/collections')

test('create, rename and delete collections; missing ids 404 without saving', async t => {
  const f = await fixture(t)

  const created = await f.api('POST', '/api/collections', { name: '  Weekend  ' })
  assert.equal(created.name, 'Weekend', 'names are trimmed')
  assert.deepEqual(created.items, [])
  assert.equal((await listCollections(f)).length, 1)

  await f.api('POST', '/api/collections', { name: '  ' }, 400)
  await f.api('POST', '/api/collections', { name: 'x'.repeat(201) }, 400)

  const renamed = await f.api('PUT', `/api/collections/${created.id}`, { name: 'Weekend picks' })
  assert.equal(renamed.name, 'Weekend picks')
  f.server.resetIO()

  await f.api('PUT', '/api/collections/v_missing', { name: 'nope' }, 404)
  await f.api('DELETE', '/api/collections/v_missing', undefined, 404)

  // A delete drops the list and its entries, so it only runs against the
  // scope the impact endpoint reported; a bare call is refused.
  await f.api('DELETE', `/api/collections/${created.id}`, undefined, 409)
  const impact = await f.api('GET', `/api/collections/${created.id}/impact`)
  assert.equal(impact.itemCount, 0)
  await f.api('DELETE', `/api/collections/${created.id}`, { previewToken: impact.previewToken })
  assert.deepEqual(await listCollections(f), [])
})

test('item endpoints append uniquely, remove, and reorder', async t => {
  const f = await fixture(t)
  const { a, b, c } = f.videos

  const created = await f.api('POST', '/api/collections', { name: 'List' })
  f.server.resetIO()

  let collection = await f.api('POST', `/api/collections/${created.id}/videos`, { videoIds: [a, b] })
  assert.deepEqual(collection.items.map(item => item.videoId), [a, b], 'append keeps request order')

  collection = await f.api('POST', `/api/collections/${created.id}/videos`, { videoIds: [b, c] })
  assert.deepEqual(collection.items.map(item => item.videoId), [a, b, c],
    're-adding an existing member never duplicates it, new ones go to the end')

  collection = await f.api('DELETE', `/api/collections/${created.id}/videos`, { videoIds: [a] })
  assert.deepEqual(collection.items.map(item => item.videoId), [b, c])

  collection = await f.api('PUT', `/api/collections/${created.id}/videos`, { videoIds: [c, b] })
  assert.deepEqual(collection.items.map(item => item.videoId), [c, b], 'PUT replaces the whole order')

  collection = await f.api('PUT', `/api/collections/${created.id}/videos`, { videoIds: [] })
  assert.deepEqual(collection.items, [], 'an empty PUT clears the list')
})

test('malformed item requests are rejected without saving', async t => {
  const f = await fixture(t)
  const { a } = f.videos
  const created = await f.api('POST', '/api/collections', { name: 'List' })

  const invalidBodies = [
    {},
    { videoIds: 'a' },
    { videoIds: ['not-an-id'] },
  ]
  for (const body of invalidBodies) {
    await f.api('POST', `/api/collections/${created.id}/videos`, body, 400)
    await f.api('DELETE', `/api/collections/${created.id}/videos`, body, 400)
    await f.api('PUT', `/api/collections/${created.id}/videos`, body, 400)
  }
  // POST/DELETE require at least one id; PUT [] is the documented "clear" call.
  await f.api('POST', `/api/collections/${created.id}/videos`, { videoIds: [] }, 400)
  await f.api('DELETE', `/api/collections/${created.id}/videos`, { videoIds: [] }, 400)
  await f.api('POST', '/api/collections/v_missing/videos', { videoIds: [a] }, 404)
  assert.deepEqual(await listCollections(f).then(list => list[0].items), [])
})

test('moving a video migrates its collection entry to the new id in place', async t => {
  const f = await fixture(t, { withMoveTarget: true })
  const { a } = f.videos
  const target = path.join(f.root, 'target')

  const created = await f.api('POST', '/api/collections', { name: 'List' })
  await f.api('POST', `/api/collections/${created.id}/videos`, { videoIds: [a] })

  const { moved } = await f.moveBatch({ videoIds: [a], targetPath: target })
  assert.equal(moved.length, 1)

  const items = await listCollections(f).then(list => list[0].items)
  assert.deepEqual(items.map(item => item.videoId), [moved[0].newId],
    'the entry keeps its slot under the moved video id')
})
