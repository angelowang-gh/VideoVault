'use strict'

// Local metadata pipeline: Kodi-style NFO files and sibling poster art fill
// empty fields and the cover slot, never overwrite a set value, and the import
// is idempotent.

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
  const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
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
            const raw = Buffer.concat(chunks)
            let parsed = null
            try { parsed = JSON.parse(raw.toString('utf8')) } catch { /* binary or error page */ }
            resolve({ status: res.statusCode, raw, body: parsed, headers: res.headers })
          })
        })
        req.on('error', reject)
        req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

const NFO = `<?xml version="1.0" encoding="UTF-8"?>
<movie>
  <title>Amélie &amp; Friends</title>
  <year>2001</year>
  <plot><![CDATA[A shy waitress <i>changes</i> lives.]]></plot>
  <studio>UGC</studio>
  <actor><name>Audrey Tautou</name></actor>
  <actor><name>Mathieu Kassovitz</name></actor>
</movie>`

test('NFO fields and sibling posters fill empty metadata once, never overwrite', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-localmeta-'))
  const dir = path.join(root, 'library')
  const sub = path.join(dir, 'sub')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(dir, 'movie.mp4'), Buffer.alloc(128, 1))
  fs.writeFileSync(path.join(dir, 'movie.nfo'), NFO)
  const poster = Buffer.from('poster-bytes-for-movie')
  fs.writeFileSync(path.join(dir, 'poster.jpg'), poster)
  // A folder-wide movie.nfo is the fallback for every video in that folder.
  fs.writeFileSync(path.join(sub, 'other.mkv'), Buffer.alloc(64, 2))
  fs.writeFileSync(path.join(sub, 'movie.nfo'),
    '<movie><title>Folder Movie</title><year>1999</year></movie>')

  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  server = await startServer(root)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text ?? ''}`)
    return response.body.data
  }

  await api('POST', '/api/scan-paths', { path: dir })
  const before = await api('GET', '/api/videos')
  const byName = new Map(before.videos.map(video => [video.name, video]))
  const movie = byName.get('movie.mp4')
  const other = byName.get('other.mkv')
  assert.ok(movie && other)
  assert.equal(movie.meta.title ?? null, null, 'nothing is filled before the import runs')

  const first = await api('POST', '/api/library/metadata/import-local')
  assert.equal(first.scanned, 2)
  assert.equal(first.updated, 2)
  assert.equal(first.posters, 1)

  const after = await api('GET', '/api/videos')
  const movieAfter = after.videos.find(video => video.id === movie.id)
  assert.equal(movieAfter.meta.title, 'Amélie & Friends')
  assert.equal(movieAfter.meta.year, 2001)
  assert.equal(movieAfter.meta.studio, 'UGC')
  assert.equal(movieAfter.meta.synopsis, 'A shy waitress changes lives.')
  assert.deepEqual(movieAfter.meta.cast, ['Audrey Tautou', 'Mathieu Kassovitz'])
  assert.ok(movieAfter.meta.cover && movieAfter.meta.cover.version > 0, 'the poster claims the cover slot')

  const otherAfter = after.videos.find(video => video.id === other.id)
  assert.equal(otherAfter.meta.title, 'Folder Movie')
  assert.equal(otherAfter.meta.year, 1999)

  // The imported poster is what the thumbnail endpoint serves.
  const thumb = await server.request('GET', `/api/thumbnails/${movie.id}`)
  assert.equal(thumb.status, 200)
  assert.deepEqual(thumb.raw, poster)

  // Repeat import: nothing changes, so nothing is reported or rewritten.
  const second = await api('POST', '/api/library/metadata/import-local')
  assert.equal(second.updated, 0)
  assert.equal(second.posters, 0)
})
