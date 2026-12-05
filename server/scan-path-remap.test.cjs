'use strict'

// Scan path prefix remap: video ids hash the absolute path, so renaming a root
// folder, moving the library to another drive or changing a drive letter
// re-ids everything at the next scan — tags, ratings, progress, faces,
// collections and history all detach, and the orphan cleanup would then
// destroy them (backups included). The remap endpoint migrates every snapshot
// row under the old prefix whose file exists at the new location, with the
// same machinery a batch move uses, BEFORE any rescan. Video files are never
// touched: only ids, the snapshot, the configured scan paths and the per-id
// disk caches move.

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

// Mirrors the server's generateVideoId: assertions need the id the file gets.
function generateVideoId(filePath) {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

function makeFakeSpawn() {
  return () => {
    const child = new (projectRequire('events').EventEmitter)()
    child.unref = () => {}
    return child
  }
}

async function startServer(tempRoot, behavior = {}) {
  let capturedApp
  const remotes = new Map()
  let requestNumber = 0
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
      if (id === 'fs' || id === 'node:fs') {
        const wrapped = Object.create(projectRequire('fs'))
        wrapped.statSync = (target, ...rest) => {
          if (behavior.statThrow?.(target)) throw new Error('injected stat failure')
          return projectRequire('fs').statSync(target, ...rest)
        }
        return wrapped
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
  const server = http.createServer((req, res) => {
    const remote = remotes.get(req.headers['x-fixture-request'])
    remotes.delete(req.headers['x-fixture-request'])
    delete req.headers['x-fixture-request']
    if (remote) Object.defineProperty(req.socket, 'remoteAddress', { value: remote })
    capturedApp(req, res)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    port: server.address().port,
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { body, headers, remoteAddress } = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
            }),
            ...headers,
            'x-fixture-request': key,
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let body = null
            try { body = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
            resolve({ status: res.statusCode, text, body, headers: res.headers })
          })
        })
        req.on('error', reject)
        req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

const LAN_CLIENT = '192.168.1.50'

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-remap-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirA = path.join(root, 'library-a')
  fs.mkdirSync(dirA)
  const videoPath = path.join(dirA, 'clip.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(2048, 7))
  const id = generateVideoId(videoPath)
  const behavior = {}
  server = await startServer(root, behavior)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, { body })
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: dirA })
  // Warm the library snapshot, mirroring a real session that has listed the
  // library at least once before the folder moved.
  await api('GET', '/api/videos')
  return {
    root, id, videoPath, dirA, server, api,
    dataDir: path.join(root, 'data'),
    readState: () => JSON.parse(JSON.stringify(server.state.getState())),
    snapshot: () => server.state.getSnapshot(),
    // Starts a remap and polls to the final state, collapsing the 202 +
    // progress contract into the result object the assertions use. 'blocked'
    // is a final state: videos are missing at the new location and nothing
    // was committed unless `force` was passed. Non-202 calls return the raw
    // response body (with .error) for validation cases.
    async remap(oldPrefix, newPrefix, { force = false, status = 202 } = {}) {
      const response = await server.request('POST', '/api/scan-paths/remap', {
        body: { oldPrefix, newPrefix, force },
      })
      assert.equal(response.status, status, response.text)
      if (status !== 202) return response.body
      for (;;) {
        const progress = await api('GET', `/api/scan-paths/remap/progress?jobId=${encodeURIComponent(response.body.data.jobId)}`)
        if (progress.state === 'done' || progress.state === 'failed' || progress.state === 'blocked') return progress
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    },
    behavior,
  }
}

function seedLibraryData(f) {
  const faceId = 'face_1'
  const data = f.readState()
  data.tags.push({ id: 't_keep', name: 'Keep', color: 'red' })
  data.videoMeta[f.id] = { rating: 5, country: 'UK', scene: 'Daily', person: '', duration: 300 }
  data.videoTags[f.id] = ['t_keep']
  data.watchState[`default:${f.id}`] = { position: 50, duration: 300, watched: true, lastPlayedAt: 2 }
  data.profileVideoMeta[`default:${f.id}`] = { favorite: true, rating: null }
  data.faceProcessed[f.id] = true
  data.faces[faceId] = { id: faceId, videoId: f.id, clusterId: 'c1', descriptor: [0.3], createdAt: 1 }
  data.faceClusters.c1 = { id: 'c1', name: 'Bob', centroid: [0.3], faceIds: [faceId], createdAt: 1 }
  data.collections = [{ id: 'col1', name: 'List', createdAt: 1, items: [{ videoId: f.id, addedAt: 1 }] }]
  f.server.state.setState(data)
  fs.writeFileSync(path.join(f.dataDir, 'thumbnails', `${f.id}.jpg`), 'thumb')
  fs.mkdirSync(path.join(f.dataDir, 'shots', f.id), { recursive: true })
  fs.writeFileSync(path.join(f.dataDir, 'shots', f.id, '0.jpg'), 'shot')
  return faceId
}

function assertLibraryFollowed(f, oldId, newId, faceId, newPath, expectedDir) {
  const data = f.readState()
  assert.equal(data.videoMeta[oldId], undefined)
  assert.equal(data.videoMeta[newId].rating, 5, 'ratings follow the file')
  assert.deepEqual(data.videoTags[newId], ['t_keep'], 'tags are re-keyed, not duplicated')
  assert.equal(data.videoTags[oldId], undefined)
  assert.equal(data.watchState[`default:${newId}`].position, 50, 'watch progress follows the file')
  assert.equal(data.profileVideoMeta[`default:${newId}`].favorite, true, 'per-profile meta follows the file')
  assert.equal(data.faceProcessed[oldId], undefined)
  assert.equal(data.faceProcessed[newId], true, 'face processing state follows the file')
  assert.equal(data.faces[faceId].videoId, newId, 'face records follow the file')
  assert.equal(data.collections[0].items[0].videoId, newId, 'collection entries follow the file')
  assert.ok(fs.existsSync(path.join(f.dataDir, 'thumbnails', `${newId}.jpg`)), 'the thumbnail cache follows the id')
  assert.ok(fs.existsSync(path.join(f.dataDir, 'shots', newId, '0.jpg')), 'the shots cache follows the id')

  const snapshot = f.snapshot()
  assert.equal(snapshot[oldId], undefined)
  assert.equal(snapshot[newId].path, newPath, 'the snapshot tracks the new location')
  assert.deepEqual(data.scanPaths, [expectedDir], 'the configured scan paths move with the tree')
}

test('remapping a renamed root folder keeps every record attached', async t => {
  const f = await fixture(t)
  const faceId = seedLibraryData(f)

  // The user renames the folder on disk, exactly the case where a plain rescan
  // would re-id the whole library.
  const dirB = path.join(f.root, 'library-b')
  fs.renameSync(f.dirA, dirB)
  const newPath = path.join(dirB, 'clip.mp4')
  const newId = generateVideoId(newPath)

  const result = await f.remap(f.dirA, dirB)
  assert.equal(result.state, 'done')
  assert.equal(result.migratedCount, 1)
  assert.deepEqual(result.unmatched, [])
  assertLibraryFollowed(f, f.id, newId, faceId, newPath, dirB)
})

test('a moved tree to a fresh location remaps without touching the old files', async t => {
  // The disk-swap scenario: the content was restored onto the new location
  // (D:\media → E:\media), the old path may or may not still be around. The
  // remap matches purely on file existence at the new prefix.
  const f = await fixture(t)
  const faceId = seedLibraryData(f)
  const dirE = path.join(f.root, 'library-e')
  fs.mkdirSync(dirE)
  fs.copyFileSync(f.videoPath, path.join(dirE, 'clip.mp4'))
  const newPath = path.join(dirE, 'clip.mp4')
  const newId = generateVideoId(newPath)

  const result = await f.remap(f.dirA, dirE)
  assert.equal(result.state, 'done')
  assert.equal(result.migratedCount, 1)
  assert.deepEqual(result.unmatched, [])
  assertLibraryFollowed(f, f.id, newId, faceId, newPath, dirE)
  // The original file is left alone — remap is a metadata operation.
  assert.ok(fs.existsSync(f.videoPath), 'the old file is never deleted by a remap')
})

test('a case-only folder rename remaps too', async t => {
  // Media → media changes every id (the hash sees the raw string) even though
  // Windows treats both names as one directory; the lowercase path-key check
  // used elsewhere must not mistake this for a no-op.
  const f = await fixture(t)
  const faceId = seedLibraryData(f)
  const dirUpper = path.join(f.root, 'LIBRARY-A')
  fs.renameSync(f.dirA, dirUpper)
  const newPath = path.join(dirUpper, 'clip.mp4')
  const newId = generateVideoId(newPath)

  const result = await f.remap(f.dirA, dirUpper)
  assert.equal(result.state, 'done')
  assert.equal(result.migratedCount, 1)
  assertLibraryFollowed(f, f.id, newId, faceId, newPath, dirUpper)
})

test('videos not yet at the new location block the remap: nothing is committed', async t => {
  // The copy is half done. The folder is on its way from A to B, the old one
  // is still in place, and one recorded video has not arrived at B yet.
  const f = await fixture(t)
  const faceId = seedLibraryData(f)
  const latePath = path.join(f.dirA, 'late.mp4')
  fs.writeFileSync(latePath, Buffer.alloc(1024, 3))
  const lateId = generateVideoId(latePath)
  await apiList(f)
  const dirB = path.join(f.root, 'library-b')
  fs.mkdirSync(dirB)
  fs.copyFileSync(f.videoPath, path.join(dirB, 'clip.mp4'))

  const result = await f.remap(f.dirA, dirB)
  assert.equal(result.state, 'blocked')
  assert.equal(result.migratedCount, 0)
  assert.deepEqual(result.unmatched, [{ path: latePath, name: 'late.mp4' }])

  // Committing here would point the folders at B while late.mp4 is still only
  // in A: the next scan would take it for gone and drop its row, and the
  // orphan cleanup could then erase its records for good. So nothing moved.
  const data = f.readState()
  assert.equal(data.videoMeta[f.id].rating, 5, 'the record is still keyed by the old id')
  assert.deepEqual(data.scanPaths, [f.dirA], 'the configured folders still point at the old location')
  let snapshot = f.snapshot()
  assert.equal(snapshot[f.id].path, f.videoPath)
  assert.equal(snapshot[lateId].path, latePath, 'the late file keeps its row')
  // An ordinary rescan in the meantime sees both files where they are.
  assert.equal(await apiList(f), 2, 'the late file is still listed from the old location')
  snapshot = f.snapshot()
  assert.equal(snapshot[lateId]?.path, latePath, 'a rescan must not take the late file for gone')

  // The copy finishes; the same remap now goes through whole.
  fs.copyFileSync(latePath, path.join(dirB, 'late.mp4'))
  const done = await f.remap(f.dirA, dirB)
  assert.equal(done.state, 'done')
  assert.equal(done.migratedCount, 2)
  assert.deepEqual(done.unmatched, [])
  assertLibraryFollowed(f, f.id, generateVideoId(path.join(dirB, 'clip.mp4')), faceId, path.join(dirB, 'clip.mp4'), dirB)
})

test('force commits the videos that are there and reports the rest', async t => {
  // The files that are missing are not coming — the folder was renamed after
  // some videos were deleted. The user says so with force; what is there
  // moves, and the missing ones keep their old records to be dealt with in
  // the orphan report.
  const f = await fixture(t)
  seedLibraryData(f)
  // A ghost snapshot row whose file exists nowhere: planting it directly into
  // the snapshot table keeps the scan pipeline out of the picture.
  const ghostPath = path.join(f.dirA, 'ghost.mp4')
  f.server.state.exec(
    'INSERT OR REPLACE INTO library_snapshot (video_id, path, name, size) VALUES (?, ?, ?, ?)',
    'v_ghostrow', ghostPath, 'ghost.mp4', 1,
  )
  const dirB = path.join(f.root, 'library-b')
  fs.renameSync(f.dirA, dirB)
  const newPath = path.join(dirB, 'clip.mp4')
  const newId = generateVideoId(newPath)

  const result = await f.remap(f.dirA, dirB, { force: true })
  assert.equal(result.state, 'done')
  assert.equal(result.migratedCount, 1)
  assert.deepEqual(result.unmatched, [{ path: ghostPath, name: 'ghost.mp4' }])

  const snapshot = f.snapshot()
  assert.equal(snapshot[newId].path, newPath, 'the real file migrated')
  assert.equal(snapshot.v_ghostrow.path, ghostPath, 'the ghost row stays untouched for manual recovery')
  assert.deepEqual(f.readState().scanPaths, [dirB])
})

test('after a forced remap the records left behind are what the orphan report lists', async t => {
  // The cost of force, pinned because the dialog states it: the video that
  // was not there keeps its record under its old id and is listed as an
  // orphan at once — it sits outside every configured folder now. A file
  // that arrives afterwards is a new video; nothing pairs it with the record.
  const f = await fixture(t)
  seedLibraryData(f)
  const latePath = path.join(f.dirA, 'late.mp4')
  fs.writeFileSync(latePath, Buffer.alloc(1024, 3))
  const lateId = generateVideoId(latePath)
  await apiList(f)
  const seeded = f.readState()
  seeded.videoMeta[lateId] = { rating: 3, country: '', scene: '', person: '', duration: 100 }
  f.server.state.setState(seeded)
  const dirB = path.join(f.root, 'library-b')
  fs.mkdirSync(dirB)
  fs.copyFileSync(f.videoPath, path.join(dirB, 'clip.mp4'))

  const result = await f.remap(f.dirA, dirB, { force: true })
  assert.equal(result.state, 'done')
  assert.deepEqual(result.unmatched, [{ path: latePath, name: 'late.mp4' }])
  const orphans = await f.api('GET', '/api/library/orphans')
  assert.deepEqual(
    orphans.entries.map(entry => [entry.id, entry.name, entry.kinds]),
    [[lateId, 'late.mp4', ['meta']]],
    'the orphan report names the video and nothing else',
  )
  assert.equal(f.readState().videoMeta[lateId].rating, 3, 'the record itself is untouched, for the user to deal with')

  // The file turns up at the new location after the folders were moved.
  const lateAtB = path.join(dirB, 'late.mp4')
  fs.copyFileSync(latePath, lateAtB)
  const listed = await f.api('GET', '/api/videos?limit=500')
  assert.deepEqual(
    listed.videos.map(video => video.id).sort(),
    [generateVideoId(lateAtB), generateVideoId(path.join(dirB, 'clip.mp4'))].sort(),
    'both files are listed from the new location, the late one under a new id',
  )
  assert.equal(f.readState().videoMeta[generateVideoId(lateAtB)]?.rating, undefined, 'it comes in as a new video, without the old rating')
  assert.equal(f.readState().videoMeta[lateId].rating, 3, 'and the old record stays where it was')
})

// The number of videos /api/videos lists right now.
async function apiList(f) {
  return (await f.api('GET', '/api/videos?limit=500')).total
}

test('remap validates its inputs and stays host-only', async t => {
  const f = await fixture(t)
  fs.mkdirSync(path.join(f.root, 'library-z'))
  const missing = await f.remap(f.dirA, path.join(f.root, 'nope'), { status: 400 })
  assert.match(missing.error ?? '', /does not exist/)

  const same = await f.server.request('POST', '/api/scan-paths/remap', {
    body: { oldPrefix: f.dirA, newPrefix: f.dirA },
  })
  assert.equal(same.status, 400)
  assert.match(same.body.error, /must differ/)

  // force is a decision, not a string: "yes", 1 and "false" are all refused.
  const dirY = path.join(f.root, 'library-y')
  fs.mkdirSync(dirY)
  for (const force of ['yes', 1, 'false', null]) {
    const typo = await f.server.request('POST', '/api/scan-paths/remap', {
      body: { oldPrefix: f.dirA, newPrefix: dirY, force },
    })
    assert.equal(typo.status, 400, `${JSON.stringify(force)}: ${typo.text}`)
    assert.match(typo.body.error, /force must be true or false/)
  }

  const noEntries = await f.remap(path.join(f.root, 'never-scanned'), path.join(f.root, 'library-z'), { status: 404 })
  assert.match(noEntries.error ?? '', /No library entries/)

  const lan = await f.server.request('POST', '/api/scan-paths/remap', {
    body: { oldPrefix: f.dirA, newPrefix: path.join(f.root, 'library-b') },
    remoteAddress: LAN_CLIENT,
  })
  assert.equal(lan.status, 403)

  const progress = await f.server.request('GET', '/api/scan-paths/remap/progress?jobId=remap-unknown')
  assert.equal(progress.status, 404)
})

test('a remap failure rolls back instead of leaving half-migrated ids', async t => {
  const f = await fixture(t)
  seedLibraryData(f)
  // Force a mid-transaction failure: statSync throws for the new path right
  // after migrateVideoData already ran, so the transaction must roll every id
  // back instead of leaving half of them migrated.
  const dirB = path.join(f.root, 'library-b')
  fs.renameSync(f.dirA, dirB)
  const newPath = path.join(dirB, 'clip.mp4')
  f.behavior.statThrow = target => target === newPath
  const result = await f.remap(f.dirA, dirB)
  assert.equal(result.state, 'failed')
  f.behavior.statThrow = undefined

  const data = f.readState()
  assert.equal(data.videoMeta[f.id].rating, 5, 'the old id keeps its records')
  assert.equal(data.videoMeta[generateVideoId(newPath)], undefined,
    'no half-migrated new id remains')
  const snapshot = f.snapshot()
  assert.equal(snapshot[f.id].path, f.videoPath, 'the snapshot rolled back too')
})
