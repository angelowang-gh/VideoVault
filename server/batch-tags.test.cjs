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

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-batch-tags-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videos = {}
  for (const name of ['a.mp4', 'b.mp4']) {
    const filePath = path.join(library, name)
    fs.writeFileSync(filePath, Buffer.alloc(16, 1))
    videos[name.replace('.mp4', '')] = generateVideoId(filePath)
  }
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  server = await startServer(root)
  await api('POST', '/api/scan-paths', { path: library })
  // Warm the library snapshot so later listings remain write-free.
  await api('GET', '/api/videos')
  // Two tags for assignment scenarios.
  const red = await api('POST', '/api/tags', { name: 'Favorite', color: 'red' })
  const blue = await api('POST', '/api/tags', { name: 'Watch Later', color: 'blue' })
  // Give video a pre-existing tag so union/replace behavior is observable.
  await api('PUT', `/api/videos/${videos.a}/tags`, { tagIds: [blue.id] })
  server.resetIO()
  return { root, server, api, videos, tags: { red, blue }, dataFile: path.join(root, 'data', 'app-data.json') }
}

const readTagsFor = async (f, id) => {
  const listed = await f.api('GET', '/api/videos')
  return listed.videos.find(v => v.id === id).tagIds.sort()
}

test('add mode unions into existing tags; replace mode overwrites; replace with [] clears', async t => {
  const f = await fixture(t)
  const { a, b } = f.videos
  const { red, blue } = f.tags

  const added = await f.api('POST', '/api/videos/batch-tags', { videoIds: [a, b], mode: 'add', tagIds: [red.id] })
  assert.deepEqual([...added.updated[a]].sort(), [blue.id, red.id].sort(), 'add keeps existing tags')
  assert.deepEqual(added.updated[b], [red.id], 'add applies to untagged videos')

  const replaced = await f.api('POST', '/api/videos/batch-tags', { videoIds: [a, b], mode: 'replace', tagIds: [blue.id, red.id] })
  assert.deepEqual([...replaced.updated[a]].sort(), [blue.id, red.id].sort())
  assert.deepEqual([...replaced.updated[b]].sort(), [blue.id, red.id].sort())
  assert.deepEqual(await readTagsFor(f, b), [blue.id, red.id].sort(), 'the list endpoint reflects the batch result')

  const cleared = await f.api('POST', '/api/videos/batch-tags', { videoIds: [a, b], mode: 'replace', tagIds: [] })
  assert.deepEqual(cleared.updated[a], [])
  assert.deepEqual(cleared.updated[b], [])
})

test('duplicate ids in the request collapse into one assignment', async t => {
  const f = await fixture(t)
  const { b } = f.videos
  const { red } = f.tags
  const result = await f.api('POST', '/api/videos/batch-tags', { videoIds: [b, b], mode: 'add', tagIds: [red.id, red.id] })
  assert.deepEqual(result.updated[b], [red.id])
  assert.equal(Object.keys(result.updated).length, 1)
})

test('unknown tags and malformed requests are rejected without saving', async t => {
  const f = await fixture(t)
  const { a } = f.videos
  const before = f.server.state.getState()

  const invalidRequests = [
    { videoIds: [a], mode: 'add', tagIds: ['t_missing'] },
    { videoIds: [], mode: 'add', tagIds: [] },
    { videoIds: ['not-an-id'], mode: 'add', tagIds: [] },
    { videoIds: [a], mode: 'merge', tagIds: [] },
    { videoIds: [a], mode: 'add', tagIds: 'red' },
    { videoIds: 'a', mode: 'add', tagIds: [] },
    {},
  ]
  for (const body of invalidRequests) {
    await f.api('POST', '/api/videos/batch-tags', body, 400)
  }
  assert.deepEqual(f.server.writes, [], 'rejected requests must not write any JSON-era files')
  assert.deepEqual(f.server.state.getState(), before, 'rejected requests must not change stored data')
})

test('rule suggestions preview decades, then apply creates one tag and converges', async t => {
  const f = await fixture(t)
  const { a, b } = f.videos
  await f.api('PUT', `/api/videos/${a}/meta`, { year: 1994 })
  await f.api('PUT', `/api/videos/${b}/meta`, { year: 1995 })

  const preview = await f.api('GET', '/api/tags/suggestions')
  const decade = preview.suggestions.find(suggestion => suggestion.tag === '1990s')
  assert.ok(decade, 'both years fall in the 1990s bucket')
  assert.equal(decade.count, 2)
  assert.deepEqual([...decade.examples].sort(), ['a.mp4', 'b.mp4'])
  assert.equal(decade.reason, 'Release decade')

  const applied = await f.api('POST', '/api/tags/suggestions/apply', { tags: ['1990s'] })
  assert.equal(applied.applied.length, 1)
  assert.deepEqual(applied.applied[0], { tag: '1990s', count: 2, created: true })
  const tags = await f.api('GET', '/api/tags')
  const created = tags.find(tag => tag.name === '1990s')
  assert.ok(created, 'the missing tag is created once')
  assert.ok((await readTagsFor(f, a)).includes(created.id))
  assert.ok((await readTagsFor(f, b)).includes(created.id))

  // Re-running converges: videos already carrying the tag are not proposed again.
  const again = await f.api('GET', '/api/tags/suggestions')
  assert.equal(again.suggestions.some(suggestion => suggestion.tag === '1990s'), false)
  // A stale preview cannot write an arbitrary tag name.
  await f.api('POST', '/api/tags/suggestions/apply', { tags: ['1990s'] }, 409)
})
