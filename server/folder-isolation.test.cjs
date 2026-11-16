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
const sourcePath = path.join(projectRoot, 'server', 'index.ts')
// Compile the real entry point in memory; never import its production listener.
const compiledServer = require('./server-bundle.cjs')
const thumbBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
)
const descriptor = value => Array.from({ length: 128 }, (_, i) => i === 0 ? value : 0)
const detectedFace = value => ({
  descriptor: descriptor(value),
  thumbDataUrl: `data:image/png;base64,${thumbBytes.toString('base64')}`,
})

async function startServer(tempRoot) {
  const dataWrites = []
  const dataFile = path.join(tempRoot, 'data', 'app-data.json')
  // Observe real persistence without replacing it or mutating the shared fs module.
  const observedFs = Object.assign({}, fs, {
    writeFileSync(file, ...args) {
      const result = fs.writeFileSync(file, ...args)
      // Atomic saves land the payload in a tmp copy that is renamed onto the
      // data file, so read the content back while the written file still exists.
      if (file === dataFile || file === `${dataFile}.tmp`) {
        dataWrites.push(fs.readFileSync(file, 'utf8'))
      }
      return result
    },
  })
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined, 'the entry point should create one app')
    capturedApp = express(...args)
    // Do not call through, even if the entry point requests production port 3001.
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => id === 'express' ? wrappedExpress
      : id === 'fs' || id === 'node:fs' ? observedFs : projectRequire(id),
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname: path.dirname(sourcePath),
    process: isolatedProcess,
    Buffer,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function', 'capture the real Express application')
  const closeDatabase = typeof module.exports.__closeDatabase === 'function'
    ? module.exports.__closeDatabase
    : null

  const server = http.createServer(capturedApp)
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
  } catch (error) {
    server.close()
    throw error
  }
  const port = server.address().port
  return {
    dataWrites,
    state: module.exports.__test,
    async stop() {
      if (typeof closeDatabase === "function") closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, body, options = {}) {
      return new Promise((resolve, reject) => {
        const payload = options.rawBody ?? (body === undefined ? undefined : JSON.stringify(body))
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: route,
          method,
          agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }),
            ...options.headers,
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const bytes = Buffer.concat(chunks)
            try {
              resolve({
                status: res.statusCode,
                body: res.headers['content-type']?.includes('application/json')
                  ? JSON.parse(bytes.toString('utf8')) : bytes,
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

async function fixture(t, clusterSeeds) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-folder-isolation-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const dirs = {
    old: path.join(tempRoot, 'old-library'),
    current: path.join(tempRoot, 'current-library'),
    nested: path.join(tempRoot, 'current-library', 'nested'),
    // A string-prefix check must not mistake this sibling for a loaded folder.
    sibling: path.join(tempRoot, 'current-library-extra'),
    gone: path.join(tempRoot, 'gone-library'),
  }
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })
  const files = {
    old: path.join(dirs.old, 'old.mp4'),
    current: path.join(dirs.current, 'current.mp4'),
    nested: path.join(dirs.nested, 'nested.mp4'),
    incoming: path.join(dirs.current, 'incoming.mp4'),
    noFaces: path.join(dirs.current, 'no-faces.mp4'),
    missing: path.join(dirs.current, 'missing.mp4'),
    sibling: path.join(dirs.sibling, 'sibling.mp4'),
    gone: path.join(dirs.gone, 'gone.mp4'),
  }
  for (const file of Object.values(files)) fs.writeFileSync(file, '')
  server = await startServer(tempRoot)

  const api = async (method, route, body, expectedStatus = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, expectedStatus, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, expectedStatus < 400)
    return response.body.data
  }
  for (const key of ['old', 'current', 'sibling', 'gone']) {
    await api('POST', '/api/scan-paths', { path: dirs[key] })
  }
  // Obtain IDs through the real scanner rather than duplicating its hash algorithm.
  const { videos, total } = await api('GET', '/api/videos')
  assert.equal(total, Object.keys(files).length)
  const ids = Object.fromEntries(Object.entries(files).map(([key, file]) => {
    const video = videos.find(v => v.path === file)
    assert.ok(video, `scanner should find ${key}`)
    return [key, video.id]
  }))
  assert.equal(new Set(Object.values(ids)).size, Object.keys(files).length)
  const dataFile = path.join(tempRoot, 'data', 'app-data.json')
  const facesDir = path.join(tempRoot, 'data', 'faces')
  const readData = () => JSON.parse(JSON.stringify(server.state.getState()))
  const canonicalize = value => {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`
    }
    return JSON.stringify(value)
  }
  const data = readData()
  data.faces = {}
  data.faceClusters = {}
  function addCluster(id, members) {
    const faceIds = members.map(([faceId, videoKey, value]) => {
      data.faces[faceId] = {
        id: faceId, videoId: ids[videoKey], clusterId: id,
        descriptor: typeof value === 'number' ? descriptor(value) : value, createdAt: 1,
      }
      fs.writeFileSync(path.join(facesDir, `${faceId}.jpg`), thumbBytes)
      return faceId
    })
    const valid = faceIds.map(faceId => data.faces[faceId].descriptor)
      .filter(d => Array.isArray(d) && d.length === 128 && d.every(Number.isFinite))
    data.faceClusters[id] = {
      id, name: `Fixture ${id}`, faceIds, createdAt: 1,
      centroid: valid.length
        ? valid[0].map((_, i) => valid.reduce((sum, d) => sum + d[i], 0) / valid.length)
        : descriptor(0),
    }
  }
  // Old-first ordering and duplicate video IDs distinguish scoped avatars, centroids and counts.
  for (const [id, members] of clusterSeeds ?? [
    ['mixed', [
      ['old-mixed', 'old', 9],
      ['current-first', 'current', 0],
      ['current-second', 'current', 0.2],
      ['nested-face', 'nested', 0.4],
    ]],
    ['old-only', [['old-face', 'old', 6]]],
    ['sibling-only', [['sibling-face', 'sibling', 12]]],
    ['missing-only', [['missing-face', 'missing', 15]]],
    ['gone-only', [['gone-face', 'gone', 18]]],
  ]) addCluster(id, members)
  data.faceProcessed = Object.fromEntries(
    Object.entries(ids).filter(([key]) => key !== 'incoming').map(([, id]) => [id, true]),
  )
  data.faceProcessed.v_never_scanned = true
  server.state.setState(data)
  for (const key of ['old', 'sibling', 'gone']) {
    await api('DELETE', '/api/scan-paths', { path: dirs[key] })
  }
  fs.unlinkSync(files.missing)
  fs.rmSync(dirs.gone, { recursive: true })

  return {
    api, dirs, files, ids, readData, dataFile,
    get state() { return server.state },
    request: (...args) => server.request(...args),
    dataWrites: () => [...server.dataWrites],
    diskState: () => ({
      json: canonicalize(readData()),
      thumbnails: fs.readdirSync(facesDir).sort().map(name => [
        name, fs.readFileSync(path.join(facesDir, name)).toString('base64'),
      ]),
    }),
    async restart() {
      await server.stop()
      server = await startServer(tempRoot)
    },
  }
}

function assertIds(actual, expected) {
  assert.deepEqual([...actual].sort(), [...expected].sort())
}

function assertActiveCatalog(catalog, ids) {
  assert.equal(catalog.clusters.length, 1)
  const mixed = catalog.clusters[0]
  assert.equal(mixed.id, 'mixed')
  assert.equal(mixed.name, 'Fixture mixed')
  assert.equal(mixed.faceCount, 3)
  assertIds(mixed.videoIds, [ids.current, ids.nested])
  assert.equal(mixed.repFaceUrl, '/api/face-thumbs/current-first')
  // A processed video with no faces is still active; an unprocessed one is not.
  assertIds(catalog.processedVideoIds, [ids.current, ids.nested, ids.noFaces])
}

async function match(f, ...values) {
  return (await f.api('POST', '/api/faces/match', { descriptors: values.map(descriptor) })).recommendations
}

function assertMatch(recommendations, { clusterId = 'mixed', repFace = 'current-first', count = 2, distance = 0 } = {}) {
  assert.equal(recommendations.length, 1)
  assert.equal(recommendations[0].clusterId, clusterId)
  assert.equal(recommendations[0].repFaceUrl, `/api/face-thumbs/${repFace}`)
  assert.equal(recommendations[0].videoCount, count)
  assert.equal(recommendations[0].distance, distance)
}

function assertRetainedData(before, after) {
  const { scanPaths: ignoredBefore, ...oldData } = before
  const { scanPaths: ignoredAfter, ...newData } = after
  assert.deepEqual(newData, oldData, 'folder visibility must not destroy persisted records')
}

test('GET /api/faces filters clusters, representatives, counts and processed IDs to existing loaded videos', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  const catalog = await f.api('GET', '/api/faces')
  assertActiveCatalog(catalog, f.ids)
  const thumb = await f.request('GET', catalog.clusters[0].repFaceUrl)
  assert.equal(thumb.status, 200)
  assert.deepEqual(thumb.body, thumbBytes)
  assert.deepEqual(f.diskState(), before, 'reading the active projection must not rewrite stored data')
})

test('match recomputes a mixed cluster centroid from active descriptors only, without persisting the projection', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  assertMatch(await match(f, 0.2))
  assertMatch(await match(f, 0), { distance: 0.2 })
  assert.deepEqual(await match(f, 2.4, 9, 6, 12, 15, 18), [],
    'neither the stored mixed centroid nor any inactive-only cluster may match')
  assert.deepEqual(f.diskState(), before)
})

test('removing and re-adding a folder hides then restores old identities, processed flags and thumbnails', async t => {
  const f = await fixture(t)
  await f.api('POST', '/api/scan-paths', { path: f.dirs.old })
  const restoredCatalog = await f.api('GET', '/api/faces')
  const before = f.diskState()
  const mixed = restoredCatalog.clusters.find(c => c.id === 'mixed')
  assert.equal(mixed.faceCount, 4)
  assertIds(mixed.videoIds, [f.ids.current, f.ids.nested, f.ids.old])
  assert.equal(mixed.repFaceUrl, '/api/face-thumbs/old-mixed')
  assertIds(restoredCatalog.clusters.map(c => c.id), ['mixed', 'old-only'])
  assertIds(restoredCatalog.processedVideoIds, [f.ids.current, f.ids.nested, f.ids.noFaces, f.ids.old])
  assertMatch(await match(f, 2.4), { repFace: 'old-mixed', count: 3 })

  await f.api('DELETE', '/api/scan-paths', { path: f.dirs.old })
  assertActiveCatalog(await f.api('GET', '/api/faces'), f.ids)
  assert.deepEqual(await match(f, 6), [])
  assertRetainedData(JSON.parse(before.json), f.readData())
  assert.deepEqual(f.diskState().thumbnails, before.thumbnails)

  await f.api('POST', '/api/scan-paths', { path: f.dirs.old })
  assert.deepEqual(await f.api('GET', '/api/faces'), restoredCatalog)
  assertMatch(await match(f, 6), { clusterId: 'old-only', repFace: 'old-face', count: 1 })
  const restoredThumb = await f.request('GET', '/api/face-thumbs/old-mixed')
  assert.equal(restoredThumb.status, 200)
  assert.deepEqual(restoredThumb.body, thumbBytes)
  assert.deepEqual(f.diskState(), before)
})

test('nested and overlapping scan paths deduplicate faces and retain children when the parent is removed', async t => {
  const f = await fixture(t)
  const before = f.readData()
  await f.api('POST', '/api/scan-paths', { path: f.dirs.nested })
  assertActiveCatalog(await f.api('GET', '/api/faces'), f.ids)
  assertMatch(await match(f, 0.2))
  const videos = await f.api('GET', '/api/videos')
  assert.equal(videos.total, 4)
  assertIds(videos.videos.map(v => v.id), [f.ids.current, f.ids.nested, f.ids.incoming, f.ids.noFaces])

  await f.api('DELETE', '/api/scan-paths', { path: f.dirs.current })
  const catalog = await f.api('GET', '/api/faces')
  assert.equal(catalog.clusters.length, 1)
  assert.equal(catalog.clusters[0].faceCount, 1)
  assert.deepEqual(catalog.clusters[0].videoIds, [f.ids.nested])
  assert.equal(catalog.clusters[0].repFaceUrl, '/api/face-thumbs/nested-face')
  assert.deepEqual(catalog.processedVideoIds, [f.ids.nested])
  assertMatch(await match(f, 0.4), { repFace: 'nested-face', count: 1 })
  await f.api('POST', '/api/faces/batch', { videoId: f.ids.current, faces: [] }, 404)
  assertRetainedData(before, f.readData())
})

test('file disappearance and restoration are observed live without GET /api/videos warming', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  fs.unlinkSync(f.files.nested)
  const catalog = await f.api('GET', '/api/faces')
  assert.equal(catalog.clusters.length, 1)
  assert.equal(catalog.clusters[0].faceCount, 2)
  assert.deepEqual(catalog.clusters[0].videoIds, [f.ids.current])
  assertIds(catalog.processedVideoIds, [f.ids.current, f.ids.noFaces])
  assertMatch(await match(f, 0.1), { count: 1 })
  await f.api('POST', '/api/faces/batch', { videoId: f.ids.nested, faces: [detectedFace(0.4)] }, 404)
  await f.api('POST', `/api/videos/${f.ids.nested}/face-assign`, {
    clusterId: 'mixed', faces: [detectedFace(0.4)],
  }, 404)

  fs.unlinkSync(f.files.current)
  const emptyFaces = await f.api('GET', '/api/faces')
  assert.deepEqual(emptyFaces.clusters, [])
  assert.deepEqual(emptyFaces.processedVideoIds, [f.ids.noFaces])
  assert.deepEqual(await match(f, 0.2), [])
  fs.writeFileSync(f.files.current, '')
  fs.writeFileSync(f.files.nested, '')
  assertActiveCatalog(await f.api('GET', '/api/faces'), f.ids)
  assertMatch(await match(f, 0.2))
  assert.deepEqual(f.diskState(), before)
})

test('a configured directory disappearing and returning is rescanned without stale cached membership', async t => {
  const f = await fixture(t)
  fs.mkdirSync(f.dirs.gone)
  fs.writeFileSync(f.files.gone, '')
  await f.api('POST', '/api/scan-paths', { path: f.dirs.gone })
  assertMatch(await match(f, 18), { clusterId: 'gone-only', repFace: 'gone-face', count: 1 })
  const before = f.diskState()
  fs.rmSync(f.dirs.gone, { recursive: true })
  assertActiveCatalog(await f.api('GET', '/api/faces'), f.ids)
  assert.deepEqual(await match(f, 18), [])
  await f.api('POST', '/api/faces/batch', { videoId: f.ids.gone, faces: [] }, 404)
  fs.mkdirSync(f.dirs.gone)
  fs.writeFileSync(f.files.gone, '')
  assertMatch(await match(f, 18), { clusterId: 'gone-only', repFace: 'gone-face', count: 1 })
  assert.deepEqual(f.diskState(), before)
})

test('zero scan paths expose no face data, reject writes, and preserve everything for re-adding', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  await f.api('DELETE', '/api/scan-paths', { path: f.dirs.current })
  const empty = f.diskState()
  assert.deepEqual(await f.api('GET', '/api/faces'), { clusters: [], processedVideoIds: [] })
  assert.deepEqual(await match(f, 0.2, 6, 12, 15, 18), [])
  await f.api('POST', '/api/faces/batch', { videoId: f.ids.incoming, faces: [detectedFace(0.2)] }, 404)
  await f.api('POST', '/api/faces/batch', { videoId: f.ids.incoming, faces: [] }, 404)
  for (const clusterId of [undefined, 'mixed']) {
    await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, {
      clusterId, faces: [detectedFace(0.2)],
    }, 404)
  }
  assert.deepEqual(f.diskState(), empty)
  assertRetainedData(JSON.parse(before.json), f.readData())
  await f.api('POST', '/api/scan-paths', { path: f.dirs.current })
  assertActiveCatalog(await f.api('GET', '/api/faces'), f.ids)
  assert.deepEqual(f.diskState(), before)
})

test('batch rejects removed-folder, prefix-sibling, missing-file, missing-directory and unknown videos with 404', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  for (const videoId of [f.ids.old, f.ids.sibling, f.ids.missing, f.ids.gone, 'v_unknown']) {
    for (const faces of [[], [detectedFace(0.2)]]) {
      await f.api('POST', '/api/faces/batch', { videoId, faces }, 404)
      assert.deepEqual(f.diskState(), before, `rejected batch for ${videoId} must not write data or thumbnails`)
    }
  }
})

test('face-assign rejects every inactive video both with a chosen cluster and when creating a new one', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  for (const videoId of [f.ids.old, f.ids.sibling, f.ids.missing, f.ids.gone, 'v_unknown']) {
    for (const clusterId of [undefined, 'mixed']) {
      await f.api('POST', `/api/videos/${videoId}/face-assign`, { clusterId, faces: [detectedFace(0.2)] }, 404)
      assert.deepEqual(f.diskState(), before, `rejected assignment for ${videoId} must not persist anything`)
    }
  }
})

test('face-assign rejects inactive-only and nonexistent clusters even for an active video', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  for (const clusterId of ['old-only', 'sibling-only', 'missing-only', 'gone-only', 'unknown']) {
    await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, {
      clusterId, faces: [detectedFace(6)],
    }, 404)
    assert.deepEqual(f.diskState(), before, `inactive cluster ${clusterId} must not gain a new member`)
  }
})

test('batch creates a new active cluster instead of joining an identical old-directory cluster', async t => {
  const f = await fixture(t)
  const before = f.readData()
  const { created } = await f.api('POST', '/api/faces/batch', {
    videoId: f.ids.incoming, faces: [detectedFace(6), detectedFace(6.1)],
  })
  assert.equal(created.length, 1, 'a newly created active cluster participates in the rest of this batch')
  assert.ok(!before.faceClusters[created[0].clusterId])
  const after = f.readData()
  assert.equal(after.faces[created[0].id].videoId, f.ids.incoming)
  assert.equal(after.faceProcessed[f.ids.incoming], true)
  for (const [id, cluster] of Object.entries(before.faceClusters)) assert.deepEqual(after.faceClusters[id], cluster)
  for (const [id, face] of Object.entries(before.faces)) assert.deepEqual(after.faces[id], face)
  assertMatch(await match(f, 6), { clusterId: created[0].clusterId, repFace: created[0].id, count: 1 })
  const catalog = await f.api('GET', '/api/faces')
  const newCluster = catalog.clusters.find(c => c.id === created[0].clusterId)
  assert.equal(newCluster.faceCount, 1)
  assert.deepEqual(newCluster.videoIds, [f.ids.incoming])
  assert.ok(catalog.processedVideoIds.includes(f.ids.incoming))
  const thumbnail = await f.request('GET', newCluster.repFaceUrl)
  assert.equal(thumbnail.status, 200)
  assert.deepEqual(thumbnail.body, thumbBytes)
})

test('batch joins a mixed cluster using its active centroid and recomputes the next active projection', async t => {
  const f = await fixture(t)
  const oldFace = f.readData().faces['old-mixed']
  const { created } = await f.api('POST', '/api/faces/batch', {
    videoId: f.ids.incoming, faces: [detectedFace(0.5), detectedFace(0.5)],
  })
  assert.equal(created.length, 1)
  assert.equal(created[0].clusterId, 'mixed')
  assertMatch(await match(f, 0.275), { count: 3 })
  assert.deepEqual(await match(f, 2.4, 9), [])
  const catalog = await f.api('GET', '/api/faces')
  assert.equal(catalog.clusters.length, 1)
  assert.equal(catalog.clusters[0].faceCount, 4)
  assertIds(catalog.clusters[0].videoIds, [f.ids.current, f.ids.nested, f.ids.incoming])
  const after = f.readData()
  assert.deepEqual(after.faces['old-mixed'], oldFace)
  assert.ok(after.faceClusters.mixed.faceIds.includes('old-mixed'))
  assert.equal(after.faceClusters.mixed.faceIds.length, 5)
  assert.equal(after.faceProcessed[f.ids.incoming], true)
  assert.deepEqual((await f.api('POST', '/api/faces/batch', {
    videoId: f.ids.incoming, faces: [detectedFace(0.5)],
  })).created, [])
})

test('batch must not join a mixed cluster solely because its inactive descriptors skew the stored centroid', async t => {
  const f = await fixture(t)
  const before = f.readData().faceClusters.mixed
  const { created } = await f.api('POST', '/api/faces/batch', {
    videoId: f.ids.incoming, faces: [detectedFace(2.4)],
  })
  assert.equal(created.length, 1)
  assert.notEqual(created[0].clusterId, 'mixed')
  assert.deepEqual(f.readData().faceClusters.mixed, before)
  assertMatch(await match(f, 0.2))
  assertMatch(await match(f, 2.4), { clusterId: created[0].clusterId, repFace: created[0].id, count: 1 })
})

test('face-assign accepts a shared active cluster without reviving its old members in the active view', async t => {
  const f = await fixture(t)
  const oldFace = f.readData().faces['old-mixed']
  const assigned = await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, {
    clusterId: 'mixed', faces: [detectedFace(0.6)],
  })
  assert.equal(assigned.clusterId, 'mixed')
  assert.equal(assigned.created, 1)
  assertMatch(await match(f, 0.3), { count: 3 })
  const catalog = await f.api('GET', '/api/faces')
  assert.equal(catalog.clusters.length, 1)
  assert.equal(catalog.clusters[0].faceCount, 4)
  assertIds(catalog.clusters[0].videoIds, [f.ids.current, f.ids.nested, f.ids.incoming])
  assertIds(catalog.processedVideoIds, [f.ids.current, f.ids.nested, f.ids.noFaces, f.ids.incoming])
  assert.deepEqual(f.readData().faces['old-mixed'], oldFace)
  assert.ok(f.readData().faceClusters.mixed.faceIds.includes('old-mixed'))
  assert.equal((await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, {
    clusterId: 'mixed', faces: [detectedFace(0.6)],
  })).created, 0)
})

test('active videos still support empty batch processing and assignment to a newly created identity', async t => {
  const f = await fixture(t)
  const before = f.readData()
  assert.deepEqual((await f.api('POST', '/api/faces/batch', { videoId: f.ids.incoming, faces: [] })).created, [])
  assert.equal(f.readData().faceProcessed[f.ids.incoming], true)
  assert.deepEqual(f.readData().faceClusters, before.faceClusters)
  const assigned = await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, { faces: [detectedFace(6)] })
  assert.equal(assigned.created, 1)
  assert.ok(!before.faceClusters[assigned.clusterId])
  const cluster = (await f.api('GET', '/api/faces')).clusters.find(c => c.id === assigned.clusterId)
  assert.equal(cluster.faceCount, 1)
  assert.deepEqual(cluster.videoIds, [f.ids.incoming])
  assert.deepEqual(f.readData().faceClusters['old-only'], before.faceClusters['old-only'])
})

// No earlier request may warm video membership in the restarted app.
for (const entryPoint of ['faces', 'match', 'batch', 'face-assign']) {
  test(`reloaded server handles ${entryPoint} as its first request without GET /api/videos`, async t => {
    const f = await fixture(t)
    await f.restart()
    if (entryPoint === 'faces') {
      assertActiveCatalog(await f.api('GET', '/api/faces'), f.ids)
    } else if (entryPoint === 'match') {
      assertMatch(await match(f, 0.2))
    } else if (entryPoint === 'batch') {
      const { created } = await f.api('POST', '/api/faces/batch', {
        videoId: f.ids.incoming, faces: [detectedFace(0.2)],
      })
      assert.equal(created.length, 1)
      assert.equal(created[0].clusterId, 'mixed')
    } else {
      const assigned = await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, {
        clusterId: 'mixed', faces: [detectedFace(0.2)],
      })
      assert.equal(assigned.clusterId, 'mixed')
      assert.equal(assigned.created, 1)
    }
  })
}

// `computing` is stripped: these tests target suggestion semantics, not the
// response envelope (a background chunked scan reports computing:true while
// it grinds; these fixtures are small enough to stay on the synchronous path).
const mergeSuggestions = async f => {
  const data = await f.api('GET', '/api/face-clusters/merge-suggestions')
  delete data.computing
  return data
}
const suggestionPairs = data => data.suggestions.map(s => [s.left.id, s.right.id, s.distance])
const suggestionSide = (id, faceIds, videoCount = 1, faceCount = faceIds.length) => ({
  id, name: `Fixture ${id}`, faceCount, videoCount,
  faceUrls: faceIds.map(faceId => `/api/face-thumbs/${faceId}`),
})

test('merge suggestions are empty with zero or one active cluster and never suggest self-merges', async t => {
  const f = await fixture(t, [])
  let before = f.diskState()
  assert.deepEqual(await mergeSuggestions(f), { suggestions: [], total: 0, offset: 0 })
  assert.deepEqual(f.diskState(), before)
  await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, { faces: [detectedFace(0)] })
  before = f.diskState()
  assert.deepEqual(await mergeSuggestions(f), { suggestions: [], total: 0, offset: 0 })
  assert.deepEqual(f.diskState(), before)
})

test('merge suggestions sort unique pairs by raw distance before rounding and enforce the inclusive .65 cutoff', async t => {
  const far = descriptor(0)
  far[127] = 50 // Distance must use all 128 dimensions, not just the first coordinate.
  const f = await fixture(t, [
    ['z', [['z-face', 'nested', 10.12349]]],
    ['c', [['c-face', 'incoming', 20.12341]]],
    ['edge-b', [['edge-b-face', 'nested', 0.65]]],
    ['over-b', [['over-b-face', 'nested', 30.65001]]],
    ['far', [['far-face', 'current', far]]],
    ['over-a', [['over-a-face', 'current', 30]]],
    ['edge-a', [['edge-a-face', 'current', 0]]],
    ['b', [['b-face', 'current', 20]]],
    ['a', [['a-face', 'current', 10]]],
  ])
  const before = f.diskState()
  const expected = {
    total: 3,
    offset: 0,
    suggestions: [
      { left: suggestionSide('b', ['b-face']), right: suggestionSide('c', ['c-face']), distance: 0.123 },
      { left: suggestionSide('a', ['a-face']), right: suggestionSide('z', ['z-face']), distance: 0.123 },
      { left: suggestionSide('edge-a', ['edge-a-face']), right: suggestionSide('edge-b', ['edge-b-face']), distance: 0.65 },
    ],
  }
  assert.deepEqual(await mergeSuggestions(f), expected,
    'rounding must neither reorder close scores nor admit a score just above .65')
  assert.deepEqual(await mergeSuggestions(f), expected)
  assert.deepEqual(f.diskState(), before)
})

test('merge suggestions use three center-first farthest representatives with ID ties and the worse directional mean', async t => {
  const f = await fixture(t, [
    ['wide', [
      ['wide-z-positive', 'incoming', 1],
      ['wide-middle', 'incoming', 0],
      ['wide-a-negative', 'incoming', -1],
    ]],
    ['selected', [
      ['e-near-negative', 'current', -0.75],
      ['f-near-positive', 'current', 0.75],
      ['d-positive', 'current', 0.875],
      ['b-center', 'current', 0.125],
      ['c-negative', 'nested', -0.875],
      ['a-center', 'current', -0.125],
    ]],
    ['center', [['center-face', 'current', 0]]],
  ])
  const before = f.diskState()
  const data = await mergeSuggestions(f)
  // Binary-exact values force ties; a shared centroid or one face must not mask the wide cluster's spread.
  assert.equal(data.total, 2)
  assert.deepEqual(suggestionPairs(data), [['selected', 'wide', 0.125], ['center', 'selected', 0.625]])
  const selected = suggestionSide('selected', ['a-center', 'd-positive', 'c-negative'], 2, 6)
  assert.deepEqual(data.suggestions[0].left, selected)
  assert.deepEqual(data.suggestions[1].right, selected)
  assert.deepEqual(data.suggestions[0].right,
    suggestionSide('wide', ['wide-middle', 'wide-a-negative', 'wide-z-positive']))
  assert.deepEqual(data.suggestions[1].left, suggestionSide('center', ['center-face']))
  assert.deepEqual(f.diskState(), before)
})

test('merge suggestions ignore old-first hidden faces on a cold restart, reflect missing files live, and are read-only', async t => {
  const f = await fixture(t)
  const assigned = await f.api('POST', `/api/videos/${f.ids.incoming}/face-assign`, {
    faces: [detectedFace(0.2)],
  })
  const seeded = f.readData()
  const peer = seeded.faceClusters[assigned.clusterId]
  // Each inactive-only cluster would be an exact match if folder/file scoping leaked.
  for (const id of ['old-only', 'sibling-only', 'missing-only', 'gone-only']) {
    const cluster = seeded.faceClusters[id]
    cluster.centroid = descriptor(0.2)
    for (const faceId of cluster.faceIds) seeded.faces[faceId].descriptor = descriptor(0.2)
  }
  fs.writeFileSync(f.dataFile, JSON.stringify(seeded, null, 2))
  const before = f.diskState()
  const persistedPaths = [f.dataFile, ...before.thumbnails.map(([name]) =>
    path.join(path.dirname(f.dataFile), 'faces', name))]
  // Detect even a rewrite of identical JSON/image bytes without relying on sleeps.
  const oldTime = new Date('2000-01-01T00:00:00Z')
  for (const file of persistedPaths) fs.utimesSync(file, oldTime, oldTime)
  const modifiedTimes = () => persistedPaths.map(file => fs.statSync(file).mtimeMs)
  const timesBefore = modifiedTimes()
  await f.restart()
  const data = await mergeSuggestions(f) // First request after restart, not GET /api/videos.
  assert.equal(data.total, 1)
  assert.equal(data.suggestions.length, 1)
  const pair = data.suggestions[0]
  assert.equal(pair.distance, 0.133)
  const sides = [pair.left, pair.right]
  assert.deepEqual(sides.find(side => side.id === 'mixed'),
    suggestionSide('mixed', ['current-second', 'current-first', 'nested-face'], 2))
  assert.deepEqual(sides.find(side => side.id === peer.id), {
    id: peer.id, name: peer.name, faceCount: 1, videoCount: 1,
    faceUrls: peer.faceIds.map(id => `/api/face-thumbs/${id}`),
  })
  for (const side of sides) {
    for (const url of side.faceUrls) {
      const thumb = await f.request('GET', url)
      assert.equal(thumb.status, 200)
      assert.deepEqual(thumb.body, thumbBytes)
    }
  }
  assert.deepEqual(await mergeSuggestions(f), data)
  assert.deepEqual(f.diskState(), before)
  assert.deepEqual(modifiedTimes(), timesBefore)

  fs.unlinkSync(f.files.nested)
  const withoutNested = await mergeSuggestions(f)
  assert.equal(withoutNested.total, 1)
  assert.equal(withoutNested.suggestions[0].distance, 0.1)
  assert.deepEqual([withoutNested.suggestions[0].left, withoutNested.suggestions[0].right]
    .find(side => side.id === 'mixed'), suggestionSide('mixed', ['current-first', 'current-second']))
  fs.unlinkSync(f.files.current)
  assert.deepEqual(await mergeSuggestions(f), { suggestions: [], total: 0, offset: 0 })
  assert.deepEqual(f.diskState(), before, 'missing videos must not delete historical face records or images')
  assert.deepEqual(modifiedTimes(), timesBefore)
})

test('merge suggestions cap at 20 but report all 21 pairs with stable ID ordering for tied scores', async t => {
  const ids = ['g', 'f', 'e', 'd', 'c', 'b', 'a']
  const f = await fixture(t, ids.map(id => [id, [[`${id}-face`, 'current', 0]]]))
  const before = f.diskState()
  const expected = []
  const sorted = [...ids].sort()
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) expected.push([sorted[i], sorted[j], 0])
  }
  const data = await mergeSuggestions(f)
  assert.equal(data.total, 21)
  assert.equal(data.suggestions.length, 20)
  assert.deepEqual(suggestionPairs(data), expected.slice(0, 20))
  assert.equal(new Set(data.suggestions.map(s => `${s.left.id}/${s.right.id}`)).size, 20)
  assert.ok(data.suggestions.every(s => s.left.id !== s.right.id))
  assert.deepEqual(await mergeSuggestions(f), data)
  assert.deepEqual(f.diskState(), before)
})

test('merge suggestions ignore malformed, nonnumeric and nonfinite descriptors, including invalid-first clusters', async t => {
  const withFirst = value => [value, ...descriptor(0).slice(1)]
  const invalid = [
    [], descriptor(0).slice(1), [...descriptor(0), 0],
    withFirst('0'), withFirst(null), withFirst(false),
    withFirst('__fixture_infinity__'), null, 'not-an-array', { 0: 0 },
  ]
  const f = await fixture(t, [
    ['mixed-invalid', [
      ...invalid.map((d, i) => [`bad-mixed-${i}`, 'nested', d]),
      ['valid-mixed', 'current', 0],
    ]],
    ['invalid-only', invalid.map((d, i) => [`bad-only-${i}`, 'nested', d])],
    ['valid-peer', [['valid-peer-face', 'incoming', 0.25]]],
  ])
  // JSON.stringify cannot carry Infinity, so the raw JSON overflow literal is
  // injected straight into the stored record, as legacy JSON data could.
  f.state.exec(`UPDATE faces SET data = REPLACE(data, '"__fixture_infinity__"', '1e400')`)
  f.state.reload()
  assert.equal(f.state.getState().faces['bad-mixed-6'].descriptor[0], Infinity)
  const before = f.diskState()
  const data = await mergeSuggestions(f)
  assert.equal(data.total, 1)
  assert.deepEqual(suggestionPairs(data), [['mixed-invalid', 'valid-peer', 0.25]])
  assert.deepEqual(data.suggestions[0].left.faceUrls, ['/api/face-thumbs/valid-mixed'])
  assert.deepEqual(data.suggestions[0].right, suggestionSide('valid-peer', ['valid-peer-face']))
  assert.deepEqual(f.diskState(), before, 'invalid historical data must be ignored, not repaired on disk')
})

test('the manual .65 suggestion cutoff does not widen automatic batch matching from .55', async t => {
  const f = await fixture(t, [['known', [['known-face', 'current', 0]]]])
  const { created } = await f.api('POST', '/api/faces/batch', {
    videoId: f.ids.incoming, faces: [detectedFace(0.6)],
  })
  assert.equal(created.length, 1)
  assert.notEqual(created[0].clusterId, 'known', '.6 requires human confirmation, not automatic matching')
  const data = await mergeSuggestions(f)
  assert.equal(data.total, 1)
  assert.equal(data.suggestions[0].distance, 0.6)
  assertIds([data.suggestions[0].left.id, data.suggestions[0].right.id], ['known', created[0].clusterId])
})

test('merge keeps target identity, all global historical faces, videos and images while projecting only active members', async t => {
  const f = await fixture(t, [
    ['source', [['source-old', 'old', 6], ['source-live', 'nested', 0.1]]],
    ['target', [['target-old', 'old', 9], ['target-live', 'current', 0]]],
    ['untouched', [['untouched-face', 'sibling', 12]]],
  ])
  const seeded = f.readData()
  seeded.videoTags[f.ids.old] = [seeded.tags[0].id]
  seeded.videoMeta[f.ids.old] = { rating: 4, country: 'Japan', scene: 'Travel', person: 'Original label' }
  f.state.setState(seeded)
  // Seed replaces persistent state, not scanner/facet caches from fixture setup.
  await f.restart()
  const before = f.diskState()
  const videosBefore = await f.api('GET', '/api/videos')
  const fileBytes = Object.values(f.files).filter(file => fs.existsSync(file))
    .map(file => [file, fs.readFileSync(file)])
  assert.deepEqual(suggestionPairs(await mergeSuggestions(f)), [['source', 'target', 0.1]])
  const preview = await f.api('POST', '/api/face-clusters/merge/preview', {
    sourceId: 'source', targetId: 'target',
  })
  const result = await f.api('POST', '/api/face-clusters/merge', {
    sourceId: 'source', targetId: 'target', previewToken: preview.token,
  })
  assert.equal(result.id, 'target')
  assert.equal(result.name, 'Fixture target')

  const expected = JSON.parse(before.json)
  expected.faceClusters.target.faceIds.push(...expected.faceClusters.source.faceIds)
  for (const id of expected.faceClusters.source.faceIds) expected.faces[id].clusterId = 'target'
  expected.faceClusters.target.centroid = descriptor(3.775) // (9 + 0 + 6 + .1) / 4, including history.
  // A manual merge vouches for the identity: the target becomes anchored.
  expected.faceClusters.target.anchored = true
  delete expected.faceClusters.source
  assert.deepEqual(f.readData(), expected, 'only cluster membership, the target centroid and anchoring may change')
  assert.deepEqual(f.diskState().thumbnails, before.thumbnails)
  for (const [file, bytes] of fileBytes) assert.deepEqual(fs.readFileSync(file), bytes)
  assert.deepEqual(await f.api('GET', '/api/videos'), videosBefore)
  const catalog = await f.api('GET', '/api/faces')
  assert.equal(catalog.clusters.length, 1)
  assert.equal(catalog.clusters[0].id, 'target')
  assert.equal(catalog.clusters[0].name, 'Fixture target')
  assert.equal(catalog.clusters[0].faceCount, 2)
  assertIds(catalog.clusters[0].videoIds, [f.ids.current, f.ids.nested])
  assert.equal(catalog.clusters[0].repFaceUrl, '/api/face-thumbs/target-live')
  for (const faceId of expected.faceClusters.target.faceIds) {
    const thumb = await f.request('GET', `/api/face-thumbs/${faceId}`)
    assert.equal(thumb.status, 200)
    assert.deepEqual(thumb.body, thumbBytes)
  }
  const afterMerge = f.diskState()
  assert.deepEqual(await mergeSuggestions(f), { suggestions: [], total: 0, offset: 0 })
  await f.restart()
  assert.deepEqual(await mergeSuggestions(f), { suggestions: [], total: 0, offset: 0 })
  assert.deepEqual(f.diskState(), afterMerge)
})

test('merge rejects missing, blank, non-string and self IDs with 400 without writing anything', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  for (const value of [undefined, null, '', ' \t ', 0, 1, false, true, [], ['unknown'], {}]) {
    for (const body of [{ sourceId: value, targetId: 'mixed' }, { sourceId: 'mixed', targetId: value }]) {
      await f.api('POST', '/api/face-clusters/merge', body, 400)
      assert.deepEqual(f.diskState(), before, `invalid merge ${JSON.stringify(body)} must not write`)
    }
  }
  await f.api('POST', '/api/face-clusters/merge', { sourceId: 'mixed', targetId: 'mixed' }, 400)
  assert.deepEqual(f.diskState(), before)
})

test('merge rejects unknown and every inactive source or target with 404 and retains all stored records', async t => {
  const f = await fixture(t)
  const before = f.diskState()
  for (const id of ['unknown', 'old-only', 'sibling-only', 'missing-only', 'gone-only']) {
    for (const body of [{ sourceId: id, targetId: 'mixed' }, { sourceId: 'mixed', targetId: id }]) {
      await f.api('POST', '/api/face-clusters/merge', body, 404)
      assert.deepEqual(f.diskState(), before, `inactive merge ${JSON.stringify(body)} must not write`)
    }
  }
})

test('removing a folder invalidates an already offered merge in either direction, including after restart', async t => {
  const f = await fixture(t, [
    ['nested-person', [['nested-person-face', 'nested', 0]]],
    ['parent-person', [['parent-person-face', 'current', 0.1]]],
  ])
  await f.api('POST', '/api/scan-paths', { path: f.dirs.nested })
  assert.deepEqual(suggestionPairs(await mergeSuggestions(f)), [['nested-person', 'parent-person', 0.1]])
  const before = f.readData()
  await f.api('DELETE', '/api/scan-paths', { path: f.dirs.current })
  assertRetainedData(before, f.readData())
  const afterRemoval = f.diskState()
  assert.deepEqual(await mergeSuggestions(f), { suggestions: [], total: 0, offset: 0 })
  await f.api('POST', '/api/face-clusters/merge', {
    sourceId: 'parent-person', targetId: 'nested-person',
  }, 404)
  assert.deepEqual(f.diskState(), afterRemoval)
  await f.restart()
  assert.deepEqual(await mergeSuggestions(f), { suggestions: [], total: 0, offset: 0 })
  await f.api('POST', '/api/face-clusters/merge', {
    sourceId: 'nested-person', targetId: 'parent-person',
  }, 404)
  assert.deepEqual(f.diskState(), afterRemoval)
  await f.api('POST', '/api/scan-paths', { path: f.dirs.current })
  assert.deepEqual(suggestionPairs(await mergeSuggestions(f)), [['nested-person', 'parent-person', 0.1]])
})

async function classificationFixture(t) {
  const f = await fixture(t)
  const data = f.readData()
  for (const [key, id] of Object.entries(f.ids)) {
    if (key === 'incoming') continue // Also exercise videos with no stored metadata.
    data.videoTags[id] = [data.tags[0].id]
    data.videoMeta[id] = {
      width: 1920, height: 1080, duration: 123.5, device: 'Fixture camera',
      cover: { version: 7, shotIndex: 2, shotVersion: 4 },
      resolution: '1080p', orientation: 'landscape', durationCategory: '1-5min',
      rating: 3, ratingSource: 'folder', country: 'Japan', scene: 'Travel', person: `Original ${key}`,
    }
  }
  f.state.setState(data)
  await f.restart()
  return f
}

// Mirrors the server's per-profile classification write so expected state
// stays exact: rating/favorite land in the default member's override rows,
// everything else merges into the shared base meta. Returns the effective
// view the API responds with.
function applyClassification(expected, id, tagIds, patch) {
  expected.videoTags[id] = tagIds
  const { rating, favorite, ...base } = patch
  expected.videoMeta[id] = {
    ...(expected.videoMeta[id] ?? { rating: 0, country: '', scene: '', person: '' }),
    ...base,
  }
  if (rating !== undefined || favorite !== undefined) {
    expected.profileVideoMeta = expected.profileVideoMeta ?? {}
    const key = `default:${id}`
    const override = { ...(expected.profileVideoMeta[key] ?? {}) }
    if (rating !== undefined) override.rating = rating
    if (favorite !== undefined) override.favorite = favorite
    expected.profileVideoMeta[key] = override
  }
  return effectiveOf(expected, id)
}

// Mirrors the server's effective view: the shared base with the requesting
// member's rating/favorite overlaid (a 0 override hides the folder default).
function effectiveOf(data, id) {
  const meta = { ...data.videoMeta[id] }
  delete meta.favorite
  const override = data.profileVideoMeta?.[`default:${id}`]
  if (override?.rating !== undefined) {
    meta.rating = override.rating
    if (override.rating > 0) meta.ratingSource = 'user'
    else delete meta.ratingSource
  }
  if (override?.favorite !== undefined) meta.favorite = override.favorite
  return meta
}

function assertClassificationSaved(f, before, id, tagIds, patch, writesBefore) {
  const expected = JSON.parse(before.json)
  applyClassification(expected, id, tagIds, patch)
  assert.deepEqual(f.readData(), expected, 'faces, clusters, lists and unrelated video records must be preserved')
  assert.deepEqual(f.diskState().thumbnails, before.thumbnails)
}

async function rejectClassification(f, body, { status = 400, id = f.ids.current, ...options } = {}) {
  const before = f.diskState()
  const writesBefore = f.dataWrites()
  const response = await f.request('PUT', `/api/videos/${encodeURIComponent(id)}/classification`, body, options)
  const label = `${id}: ${options.rawBody ?? JSON.stringify(body)} ${JSON.stringify(options.headers ?? {})}`
  assert.equal(response.status, status, label)
  // Express's JSON parser returns HTML for malformed JSON, before reaching the route.
  if (!Buffer.isBuffer(response.body)) assert.equal(response.body.success, false, label)
  assert.deepEqual(f.diskState(), before, `rejected classification must preserve all disk bytes: ${label}`)
  assert.deepEqual(f.dataWrites(), writesBefore, `rejected classification must not call persistence: ${label}`)
}

test('classification saves deduplicated tags and sparse metadata together and reloads them without changing history', async t => {
  const f = await classificationFixture(t)
  const before = f.diskState()
  const data = JSON.parse(before.json)
  const tagIds = [data.tags[2].id, data.tags[1].id]
  const patch = { resolution: '4K', rating: 5, scene: 'New custom scene' }
  const meta = applyClassification(JSON.parse(before.json), f.ids.current, tagIds, patch)
  const mediaBefore = Object.values(f.files).filter(file => fs.existsSync(file))
    .map(file => [file, fs.readFileSync(file)])
  const writesBefore = f.dataWrites().length
  // This is the first request after restart: membership must not need catalog warming.
  const result = await f.api('PUT', `/api/videos/${f.ids.current}/classification`, {
    tagIds: [tagIds[0], tagIds[1], tagIds[0]], meta: patch,
  })
  assert.deepEqual(result, { id: f.ids.current, tagIds, meta })
  assertClassificationSaved(f, before, f.ids.current, tagIds, patch, writesBefore)
  for (const [file, bytes] of mediaBefore) assert.deepEqual(fs.readFileSync(file), bytes)
  const saved = f.diskState()
  await f.restart()
  const { videos } = await f.api('GET', '/api/videos')
  const current = videos.find(video => video.id === f.ids.current)
  assert.deepEqual(current.tagIds, tagIds)
  assert.deepEqual(current.meta, meta)
  assert.deepEqual(videos.find(video => video.id === f.ids.nested).meta, data.videoMeta[f.ids.nested])
  assert.deepEqual(f.diskState(), saved)
  assert.deepEqual(f.dataWrites(), [], 'reloading and listing must not rewrite classification')
})

test('classification clears labels, rating and tags while retaining technical metadata and every face record', async t => {
  const f = await classificationFixture(t)
  const before = f.diskState()
  const patch = { country: '', scene: '', person: '', rating: 0 }
  const meta = applyClassification(JSON.parse(before.json), f.ids.current, [], patch)
  const writesBefore = f.dataWrites().length
  assert.deepEqual(await f.api('PUT', `/api/videos/${f.ids.current}/classification`, { tagIds: [], meta: patch }), {
    id: f.ids.current, tagIds: [], meta,
  })
  assertClassificationSaved(f, before, f.ids.current, [], patch, writesBefore)
  const saved = f.diskState()
  await f.restart()
  const { videos } = await f.api('GET', '/api/videos')
  assert.deepEqual(videos.find(video => video.id === f.ids.current).tagIds, [])
  assert.deepEqual(videos.find(video => video.id === f.ids.current).meta, meta)
  const afterState = f.diskState()
  if (afterState.json !== saved.json) {
    const a = afterState.json, b = saved.json
    let i = 0
    while (i < Math.min(a.length, b.length) && a[i] === b[i]) i++
    console.error('[DEBUG-DIVERGE]', JSON.stringify(a.slice(Math.max(0, i - 60), i + 80)), '|||', JSON.stringify(b.slice(Math.max(0, i - 60), i + 80)))
  }
  assert.deepEqual(f.diskState(), saved)
})

test('classification rejects invalid metadata before saving tags and rejects unknown tags before saving metadata', async t => {
  const f = await classificationFixture(t)
  const before = f.diskState()
  const data = JSON.parse(before.json)
  const tagIds = [data.tags[1].id]
  await rejectClassification(f, { tagIds, meta: { country: 'Must not persist', rating: 6 } })
  await rejectClassification(f, {
    tagIds: [...tagIds, 'missing-tag'], meta: { country: 'Must not persist', rating: 5 },
  })
  await rejectClassification(f, { tagIds: [''], meta: { scene: 'Must not persist' } })
  await f.restart()
  const { videos } = await f.api('GET', '/api/videos')
  const current = videos.find(video => video.id === f.ids.current)
  assert.deepEqual(current.tagIds, data.videoTags[f.ids.current])
  assert.deepEqual(current.meta, data.videoMeta[f.ids.current])
  assert.deepEqual(f.diskState(), before)
  // A later successful tag-only edit must not pick up metadata from a rejected request.
  const writesBefore = f.dataWrites().length
  await f.api('PUT', `/api/videos/${f.ids.current}/classification`, { tagIds, meta: {} })
  assertClassificationSaved(f, before, f.ids.current, tagIds, {}, writesBefore)
})

test('classification rejects malformed bodies, wrong field types, extra fields and prototype keys without writes', async t => {
  const f = await classificationFixture(t)
  const tagId = f.readData().tags[1].id
  const valid = { tagIds: [tagId], meta: {} }
  const bodies = [
    null, false, 1, 'text', [], [valid], {}, { tagIds: [] }, { meta: {} },
    { tags: [tagId], meta: {} }, { tagIds: [], metadata: {} },
    ...[null, false, 1, tagId, {}].map(tagIds => ({ tagIds, meta: {} })),
    ...[null, false, 1, '', [], ['rating']].map(meta => ({ tagIds: [tagId], meta })),
    ...[null, false, 1, {}, []].map(value => ({ tagIds: [tagId, value], meta: {} })),
    ...['unknown', 'path', 'name', 'size', 'extension', 'lastModified', 'faces', 'faceClusters', 'id']
      .map(key => ({ ...valid, [key]: 'not allowed' })),
    JSON.parse('{"tagIds":[],"meta":{},"__proto__":{"polluted":true}}'),
    JSON.parse('{"tagIds":[],"__proto__":{"meta":{}}}'),
  ]
  for (const body of bodies) await rejectClassification(f, body)
  for (const rawBody of ['{', '{"tagIds":[],"meta":{},}', '{"tagIds":[],"meta":{}} trailing']) {
    await rejectClassification(f, undefined, { rawBody })
  }
  for (const id of ['video1', 'v_', 'V_abc', 'v_UPPER', 'v_a-b', 'v_a_b', 'v_abcdefghijklmnopq', '__proto__', 'v_a/b']) {
    await rejectClassification(f, valid, { id })
  }
})

test('classification validates every metadata enum, rating and string type and forbids file and face properties', async t => {
  const f = await classificationFixture(t)
  const tagIds = [f.readData().tags[1].id]
  const invalidValues = {
    resolution: ['', '4k', '2k', '2160p', '8K'],
    orientation: ['', 'Landscape', 'diagonal'],
    durationCategory: ['', '1min', '1-5 min', '60min'],
    rating: [-1, 6, 2.5, '3', 'NaN', 'Infinity'],
    country: [], scene: [], person: [],
  }
  for (const [field, values] of Object.entries(invalidValues)) {
    for (const value of [...values, null, false, [], {}]) {
      await rejectClassification(f, { tagIds, meta: { [field]: value } })
    }
    if (field !== 'rating') await rejectClassification(f, { tagIds, meta: { [field]: 1 } })
  }
  const forbidden = {
    unknown: 'value', width: 3840, height: 2160, duration: 42, device: 'Replacement camera',
    cover: { version: 8, shotIndex: 0, shotVersion: 1 },
    path: f.files.old, name: 'renamed.mp4', size: 1, extension: 'mkv', lastModified: 1,
    tagIds, faces: [], faceIds: [], faceClusters: {}, clusterId: 'mixed', faceProcessed: true,
    constructor: {}, prototype: {}, toString: 'not a classification',
  }
  for (const [field, value] of Object.entries(forbidden)) {
    await rejectClassification(f, { tagIds, meta: { country: 'Must not persist', [field]: value } })
  }
  await rejectClassification(f, { tagIds, meta: JSON.parse('{"__proto__":{"polluted":true}}') })
  await rejectClassification(f, undefined, {
    rawBody: JSON.stringify({ tagIds, meta: { rating: '__overflow__' } }).replace('"__overflow__"', '1e400'),
  })
})

test('classification accepts every documented enum and integer rating plus custom labels and empty sparse metadata', async t => {
  const f = await classificationFixture(t)
  const resolutions = ['4K', '2K', '1080p', '720p', '480p', 'other']
  const orientations = ['landscape', 'portrait', 'square']
  const durations = ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min']
  for (let rating = 0; rating <= 5; rating++) {
    const before = f.diskState()
    const patch = {
      resolution: resolutions[rating], orientation: orientations[rating % 3],
      durationCategory: durations[rating], rating,
      country: 'Custom country', scene: 'Custom scene', person: 'Custom person',
    }
    const meta = applyClassification(JSON.parse(before.json), f.ids.current, [], patch)
    const writesBefore = f.dataWrites().length
    assert.deepEqual(await f.api('PUT', `/api/videos/${f.ids.current}/classification`, { tagIds: [], meta: patch }), {
      id: f.ids.current, tagIds: [], meta,
    })
    assertClassificationSaved(f, before, f.ids.current, [], patch, writesBefore)
  }
  const before = f.diskState()
  assert.equal(JSON.parse(before.json).videoMeta[f.ids.incoming], undefined)
  const writesBefore = f.dataWrites().length
  const meta = { rating: 0, country: '', scene: '', person: '' }
  assert.deepEqual(await f.api('PUT', `/api/videos/${f.ids.incoming}/classification`, { tagIds: [], meta: {} }), {
    id: f.ids.incoming, tagIds: [], meta,
  })
  assertClassificationSaved(f, before, f.ids.incoming, [], {}, writesBefore)
})

test('classification rejects unloaded, deleted, prefix-sibling and unknown videos while retaining historical records', async t => {
  const f = await classificationFixture(t)
  const body = { tagIds: [f.readData().tags[1].id], meta: { rating: 5, person: 'Must not persist' } }
  for (const id of [f.ids.old, f.ids.sibling, f.ids.missing, f.ids.gone, 'v_unknown']) {
    await rejectClassification(f, body, { id, status: 404 })
  }
  await f.api('GET', '/api/videos') // Previously visible videos must also be checked live at save time.
  fs.unlinkSync(f.files.current)
  await rejectClassification(f, body, { status: 404 })
  fs.writeFileSync(f.files.current, '')
  const beforeRemoval = f.readData()
  await f.api('DELETE', '/api/scan-paths', { path: f.dirs.current })
  assertRetainedData(beforeRemoval, f.readData())
  for (const id of [f.ids.current, f.ids.nested]) await rejectClassification(f, body, { id, status: 404 })
  await f.restart()
  await rejectClassification(f, body, { status: 404 })
  await f.api('POST', '/api/scan-paths', { path: f.dirs.current })
  const { videos } = await f.api('GET', '/api/videos')
  const current = videos.find(video => video.id === f.ids.current)
  assert.deepEqual(current.tagIds, beforeRemoval.videoTags[f.ids.current])
  assert.deepEqual(current.meta, beforeRemoval.videoMeta[f.ids.current])
  assert.deepEqual(f.readData(), beforeRemoval)
})

test('classification requires JSON and rejects foreign or malformed origins while accepting local origins', async t => {
  const f = await classificationFixture(t)
  const body = { tagIds: [f.readData().tags[1].id], meta: { rating: 5 } }
  for (const origin of [
    'https://example.com', 'http://localhost.example.com', 'http://127.0.0.1.example.com',
    'null', 'not-an-origin', 'file://localhost', 'http://localhost:5173/',
  ]) {
    await rejectClassification(f, body, { status: 403, headers: { Origin: origin } })
  }
  await rejectClassification(f, body, {
    status: 403, headers: { Origin: 'https://example.com', 'Content-Type': 'text/plain' },
  })
  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'text/json', 'application/octet-stream']) {
    await rejectClassification(f, body, { status: 415, headers: { 'Content-Type': contentType } })
  }
  await rejectClassification(f, undefined, { status: 415 })
  for (const origin of ['http://localhost:5173', 'https://127.0.0.1:8080', 'http://[::1]:5173']) {
    const before = f.diskState()
    const meta = applyClassification(JSON.parse(before.json), f.ids.current, body.tagIds, body.meta)
    const writesBefore = f.dataWrites().length
    const result = await f.request('PUT', `/api/videos/${f.ids.current}/classification`, body, {
      headers: { Origin: origin, 'Content-Type': 'application/json; charset=utf-8' },
    })
    assert.equal(result.status, 200, origin)
    assert.deepEqual(result.body, { success: true, data: { id: f.ids.current, tagIds: body.tagIds, meta } })
    assertClassificationSaved(f, before, f.ids.current, body.tagIds, body.meta, writesBefore)
  }
})

test('match reports which descriptor drove each recommendation', async t => {
  const f = await fixture(t)
  // A two-person frame: only the second face resembles the active cluster,
  // and the recommendation must say so instead of leaving the caller to bind
  // "the first face" and hit the wrong person.
  const recommendations = await match(f, 2.4, 0.2)
  assert.equal(recommendations.length, 1)
  assert.equal(recommendations[0].clusterId, 'mixed')
  assert.equal(recommendations[0].descriptorIndex, 1)
  assert.equal((await match(f, 0.2))[0].descriptorIndex, 0)
})

test('merge suggestions page their results and exclusions persist across restarts', async t => {
  const f = await fixture(t, [
    ['alpha', [['alpha-face', 'current', 0]]],
    ['beta', [['beta-face', 'nested', 0.2]]],
    ['gamma', [['gamma-face', 'current', 0.4]]],
    ['far', [['far-face', 'nested', 5]]],
  ])

  const pairs = data => data.suggestions.map(s => `${s.left.id}:${s.right.id}`)
  const first = await f.api('GET', '/api/face-clusters/merge-suggestions')
  assert.equal(first.total, 3, 'the far cluster stays beyond the suggestion threshold')
  assert.equal(first.suggestions.length, 3)
  assert.deepEqual(pairs(first), ['alpha:beta', 'beta:gamma', 'alpha:gamma'])
  assert.equal(first.offset, 0)

  const second = await f.api('GET', '/api/face-clusters/merge-suggestions?offset=1')
  assert.equal(second.total, 3)
  assert.equal(second.offset, 1)
  assert.deepEqual(pairs(second), ['beta:gamma', 'alpha:gamma'])

  const excluded = await f.api('POST', '/api/face-clusters/merge-suggestions/exclude', { leftId: 'alpha', rightId: 'beta' })
  assert.equal(excluded.pairKey, 'alpha|beta')
  await f.api('POST', '/api/face-clusters/merge-suggestions/exclude', { leftId: 'alpha', rightId: 'alpha' }, 400)
  await f.api('POST', '/api/face-clusters/merge-suggestions/exclude', { leftId: 'alpha', rightId: 'no-such-cluster' }, 404)

  const after = await f.api('GET', '/api/face-clusters/merge-suggestions')
  assert.equal(after.total, 2, 'an excluded pair leaves the list and the total')
  assert.deepEqual(pairs(after), ['beta:gamma', 'alpha:gamma'])

  // The dismissal must survive a restart, not just the current session.
  await f.restart()
  const reloaded = await f.api('GET', '/api/face-clusters/merge-suggestions')
  assert.equal(reloaded.total, 2)
  assert.deepEqual(pairs(reloaded), ['beta:gamma', 'alpha:gamma'])
})
