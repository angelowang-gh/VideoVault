'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const ts = projectRequire('typescript')
const express = projectRequire('express')
const sourcePath = path.join(projectRoot, 'server', 'index.ts')
// Compile the real entry point in memory; never import its production listener.
const compiledServer = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  fileName: sourcePath,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText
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
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined, 'the entry point should create one app')
    capturedApp = express(...args)
    // Do not call through, even if the entry point requests production port 3001.
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = Object.create(process, { cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => id === 'express' ? wrappedExpress : projectRequire(id),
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
    async stop() {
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
          hostname: '127.0.0.1',
          port,
          path: route,
          method,
          agent: false,
          headers: payload === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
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

async function fixture(t) {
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
  const readData = () => JSON.parse(fs.readFileSync(dataFile, 'utf8'))
  const data = readData()
  data.faces = {}
  data.faceClusters = {}
  function addCluster(id, members) {
    const faceIds = members.map(([faceId, videoKey, value]) => {
      data.faces[faceId] = {
        id: faceId, videoId: ids[videoKey], clusterId: id,
        descriptor: descriptor(value), createdAt: 1,
      }
      fs.writeFileSync(path.join(facesDir, `${faceId}.jpg`), thumbBytes)
      return faceId
    })
    data.faceClusters[id] = {
      id, name: `Fixture ${id}`, faceIds, createdAt: 1,
      centroid: descriptor(members.reduce((sum, member) => sum + member[2], 0) / members.length),
    }
  }
  // Old-first ordering and duplicate video IDs distinguish scoped avatars, centroids and counts.
  addCluster('mixed', [
    ['old-mixed', 'old', 9],
    ['current-first', 'current', 0],
    ['current-second', 'current', 0.2],
    ['nested-face', 'nested', 0.4],
  ])
  addCluster('old-only', [['old-face', 'old', 6]])
  addCluster('sibling-only', [['sibling-face', 'sibling', 12]])
  addCluster('missing-only', [['missing-face', 'missing', 15]])
  addCluster('gone-only', [['gone-face', 'gone', 18]])
  data.faceProcessed = Object.fromEntries(
    Object.entries(ids).filter(([key]) => key !== 'incoming').map(([, id]) => [id, true]),
  )
  data.faceProcessed.v_never_scanned = true
  fs.writeFileSync(dataFile, JSON.stringify(data, null, 2))
  for (const key of ['old', 'sibling', 'gone']) {
    await api('DELETE', '/api/scan-paths', { path: dirs[key] })
  }
  fs.unlinkSync(files.missing)
  fs.rmSync(dirs.gone, { recursive: true })

  return {
    api, dirs, files, ids, readData,
    request: (...args) => server.request(...args),
    diskState: () => ({
      json: fs.readFileSync(dataFile, 'utf8'),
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
