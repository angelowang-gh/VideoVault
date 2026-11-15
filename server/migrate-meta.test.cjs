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
    // Atomic saves land the payload in a tmp copy that is renamed into place.
    dataFileWrites: () => writes.filter(file =>
      file === path.join(tempRoot, 'data', 'app-data.json') ||
      file === path.join(tempRoot, 'data', 'app-data.json.tmp')),
    resetIO() { writes.length = 0 },
    state: module.exports.__test,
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

const FILE_BYTES = Buffer.alloc(2048, 7)

// Warms the library: registers the scan path and builds the initial snapshot.
async function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-migrate-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  const ids = {}
  for (const [key, relative] of Object.entries(files)) {
    const filePath = path.join(library, relative)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, FILE_BYTES)
    ids[key] = generateVideoId(filePath)
  }
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  server = await startServer(root)
  await api('POST', '/api/scan-paths', { path: library })
  const catalog = await api('GET', '/api/videos') // builds the initial snapshot
  assert.equal(catalog.migrations.length, 0, 'the first scan has nothing to reconcile')
  const dataFile = path.join(root, 'data', 'app-data.json')
  return {
    root, library, server, api, ids, dataFile,
    snapshotFile: path.join(root, 'data', 'library-snapshot.json'),
    readData: () => server.state.getState(),
  }
}

async function seedUserData(f, id) {
  const red = await f.api('POST', '/api/tags', { name: 'Favorite', color: 'red' })
  await f.api('PUT', `/api/videos/${id}/tags`, { tagIds: [red.id] })
  await f.api('PUT', `/api/videos/${id}/meta`, { rating: 4 })
  await f.api('PUT', `/api/videos/${id}/progress`, { position: 60, duration: 600 })
  f.server.resetIO()
  return red.id
}

function seedCaches(root, id) {
  const thumbDir = path.join(root, 'data', 'thumbnails')
  const shotsDir = path.join(root, 'data', 'shots', id)
  fs.mkdirSync(thumbDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })
  fs.writeFileSync(path.join(thumbDir, `${id}.jpg`), Buffer.from('thumb'))
  fs.writeFileSync(path.join(thumbDir, `${id}.cover.jpg`), Buffer.from('cover'))
  fs.writeFileSync(path.join(shotsDir, '0.jpg'), Buffer.from('shot'))
  fs.writeFileSync(path.join(shotsDir, 'meta.json'), JSON.stringify({ times: [1], width: 1280 }))
}

test('a moved and renamed file keeps tags, rating, watch progress and caches', async t => {
  const f = await fixture(t, { a: 'clip01.mp4' })
  const redTagId = await seedUserData(f, f.ids.a)
  seedCaches(f.root, f.ids.a)

  // Move into a subfolder and rename; size and a similar name stay.
  const target = path.join(f.library, 'sub', 'clip01-renamed.mp4')
  fs.mkdirSync(path.dirname(target))
  fs.renameSync(path.join(f.library, 'clip01.mp4'), target)
  const newId = generateVideoId(target)

  const catalog = await f.api('GET', '/api/videos')
  assert.deepEqual(catalog.migrations, [{ videoId: newId, oldId: f.ids.a, name: 'clip01-renamed.mp4' }])
  const moved = catalog.videos.find(v => v.id === newId)
  assert.ok(moved, 'the new path must be listed')
  assert.equal(catalog.videos.find(v => v.id === f.ids.a), undefined)
  assert.deepEqual(moved.tagIds, [redTagId])
  assert.equal(moved.meta.rating, 4)
  assert.equal(moved.watch.position, 60)
  assert.equal(moved.watch.watched, false)

  // The stale identity must not linger anywhere.
  const data = f.readData()
  assert.equal(data.videoMeta[f.ids.a], undefined)
  assert.equal(data.videoTags[f.ids.a], undefined)
  assert.equal(data.watchState[f.ids.a], undefined)
  assert.equal(data.videoTags[newId][0], redTagId)

  // Thumbnail and screenshot caches moved to the new id.
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'thumbnails', `${newId}.jpg`)), true)
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'thumbnails', `${newId}.cover.jpg`)), true)
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'shots', newId, '0.jpg')), true)
  assert.equal(fs.existsSync(path.join(f.root, 'data', 'shots', f.ids.a)), false)

})

test('an offline folder elsewhere does not disable move detection for the rest of the library', async t => {
  const f = await fixture(t, { a: 'clip01.mp4' })
  const redTagId = await seedUserData(f, f.ids.a)

  // A second, independent scan path that is about to go offline (an unplugged
  // drive, or a locked subdirectory, both of which end up in offlinePaths).
  const archive = path.join(f.root, 'archive')
  fs.mkdirSync(archive)
  fs.writeFileSync(path.join(archive, 'kept.mp4'), FILE_BYTES)
  await f.api('POST', '/api/scan-paths', { path: archive })
  await f.api('GET', '/api/videos')
  fs.rmSync(archive, { recursive: true, force: true })

  const target = path.join(f.library, 'clip01-renamed.mp4')
  fs.renameSync(path.join(f.library, 'clip01.mp4'), target)
  const newId = generateVideoId(target)

  const catalog = await f.api('GET', '/api/videos')
  assert.deepEqual(catalog.migrations, [{ videoId: newId, oldId: f.ids.a, name: 'clip01-renamed.mp4' }],
    'the rename happened in a readable folder, so it must still migrate')
  const moved = catalog.videos.find(v => v.id === newId)
  assert.ok(moved, 'the renamed file must be listed')
  assert.deepEqual(moved.tagIds, [redTagId])
  assert.equal(moved.meta.rating, 4)
  // The offline folder's own row is carried forward rather than dropped.
  assert.ok(f.server.state.getSnapshot()[generateVideoId(path.join(archive, 'kept.mp4'))],
    'the offline folder keeps its snapshot row')
})

test('a same-size file in an existing folder never inherits a vanished file\'s data', async t => {
  const f = await fixture(t, { a: 'movies/clip01.mp4', b: 'backup/keep.mp4' })
  const redTagId = await seedUserData(f, f.ids.a)

  // The NAS two-end shape: one end loses a file, the other already had a
  // same-size folder. Pairing across those folders is not evidence of a move.
  fs.rmSync(path.join(f.library, 'movies'), { recursive: true })
  const target = path.join(f.library, 'backup', 'clip01.mp4')
  fs.copyFileSync(path.join(f.library, 'backup', 'keep.mp4'), target)
  const newId = generateVideoId(target)

  const catalog = await f.api('GET', '/api/videos')
  assert.deepEqual(catalog.migrations, [], 'the destination folder existed, so cross-folder pairing is refused')
  assert.deepEqual(
    catalog.migrationRejections,
    [{ path: target, name: 'clip01.mp4', oldPath: path.join(f.library, 'movies', 'clip01.mp4') }],
    'the refusal is reported so the user knows to recover by hand',
  )
  const created = catalog.videos.find(v => v.id === newId)
  assert.deepEqual(created.tagIds, [])
  assert.equal(created.meta.rating, 0)
  assert.ok(!created.watch, 'no resume position was carried over')
  // The vanished identity keeps its records for manual recovery.
  const data = f.readData()
  assert.deepEqual(data.videoTags[f.ids.a], [redTagId])
})

test('two vanished files with the same name and size never auto-pick a winner', async t => {
  const f = await fixture(t, { x: 'x/dup.mp4', y: 'y/dup.mp4' })
  const tagX = await f.api('POST', '/api/tags', { name: 'TagX', color: 'red' })
  const tagY = await f.api('POST', '/api/tags', { name: 'TagY', color: 'blue' })
  await f.api('PUT', `/api/videos/${f.ids.x}/tags`, { tagIds: [tagX.id] })
  await f.api('PUT', `/api/videos/${f.ids.y}/tags`, { tagIds: [tagY.id] })
  f.server.resetIO()

  // Both originals vanish; one identical file re-appears elsewhere.
  fs.rmSync(path.join(f.library, 'x'), { recursive: true })
  fs.rmSync(path.join(f.library, 'y'), { recursive: true })
  const target = path.join(f.library, 'z', 'dup.mp4')
  fs.mkdirSync(path.dirname(target))
  fs.writeFileSync(target, FILE_BYTES)
  const newId = generateVideoId(target)

  const catalog = await f.api('GET', '/api/videos')
  assert.deepEqual(catalog.migrations, [], 'an ambiguous match must not migrate')
  assert.deepEqual(catalog.videos.find(v => v.id === newId).tagIds, [])
  // Both vanished identities keep their records for manual recovery.
  const data = f.readData()
  assert.deepEqual(data.videoTags[f.ids.x], [tagX.id])
  assert.deepEqual(data.videoTags[f.ids.y], [tagY.id])
})

test('a rename inside one folder migrates even when the name is unrelated', async t => {
  const f = await fixture(t, { a: 'clip01.mp4' })
  const redTagId = await seedUserData(f, f.ids.a)

  const target = path.join(f.library, 'gx010099.mp4')
  fs.renameSync(path.join(f.library, 'clip01.mp4'), target)
  const newId = generateVideoId(target)

  const catalog = await f.api('GET', '/api/videos')
  // One file left the folder and one appeared, same size and extension: that
  // pairing is unique, so the labels follow the file instead of being lost.
  assert.deepEqual(catalog.migrations, [{ videoId: newId, oldId: f.ids.a, name: 'gx010099.mp4' }])
  assert.deepEqual(catalog.videos.find(v => v.id === newId).tagIds, [redTagId],
    'the renamed file keeps its labels')
})

test('copying a file is not mistaken for a move', async t => {
  const f = await fixture(t, { a: 'clip01.mp4' })
  const redTagId = await seedUserData(f, f.ids.a)

  fs.copyFileSync(path.join(f.library, 'clip01.mp4'), path.join(f.library, 'copy.mp4'))
  const copyId = generateVideoId(path.join(f.library, 'copy.mp4'))

  const catalog = await f.api('GET', '/api/videos')
  assert.deepEqual(catalog.migrations, [], 'nothing vanished, so nothing may migrate')
  assert.deepEqual(catalog.videos.find(v => v.id === copyId).tagIds, [], 'the copy starts fresh')
  assert.deepEqual(catalog.videos.find(v => v.id === f.ids.a).tagIds, [redTagId], 'the original keeps its tags')
})

test('faces keep pointing at the video after a move and a full reload', async t => {
  const f = await fixture(t, { a: 'clip01.mp4' })
  const clusterId = 'cluster-1'
  const faceId = 'face-1'
  f.server.state.setState({
    ...f.readData(),
    faceProcessed: { [f.ids.a]: true },
    faces: { [faceId]: { id: faceId, videoId: f.ids.a, clusterId, descriptor: [0.1, 0.2, 0.3], createdAt: 1 } },
    faceClusters: { [clusterId]: { id: clusterId, name: 'Alice', centroid: [0.1, 0.2, 0.3], faceIds: [faceId], createdAt: 1 } },
  })

  const target = path.join(f.library, 'clip01-moved.mp4')
  fs.renameSync(path.join(f.library, 'clip01.mp4'), target)
  const newId = generateVideoId(target)

  const catalog = await f.api('GET', '/api/videos')
  assert.equal(catalog.migrations.length, 1, 'the move migrates')
  assert.equal(f.readData().faces[faceId].videoId, newId, 'the live session follows the move')

  // The restart regression: loadAllData() rebuilds faces from the persisted
  // JSON, so a column-only video_id update used to revert the association
  // right here.
  f.server.state.reload()
  const reloaded = f.readData()
  assert.equal(reloaded.faces[faceId].videoId, newId, 'the association survives a restart')
  assert.equal(reloaded.faceProcessed[f.ids.a], undefined)
  assert.equal(reloaded.faceProcessed[newId], true)
  // faceIds is rebuilt inside the VM sandbox; copy it out so deepEqual
  // compares same-realm arrays instead of prototypes.
  assert.deepEqual([...reloaded.faceClusters[clusterId].faceIds], [faceId])

  // Libraries damaged by the old build heal on load: the column was always
  // written from live memory, so it wins over the stale JSON blob.
  const stale = { ...JSON.parse(JSON.stringify(reloaded.faces[faceId])), videoId: f.ids.a }
  f.server.state.exec('UPDATE faces SET data = ? WHERE id = ?', JSON.stringify(stale), faceId)
  f.server.state.reload()
  assert.equal(f.readData().faces[faceId].videoId, newId, 'a stale JSON blob heals from the column')
})
