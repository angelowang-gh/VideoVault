'use strict'

// Face engine pipeline + single-face management. Everything here runs against
// the server-engine data layer with a fake engine (and fake thumbnails), so
// no onnx runtime, ffmpeg job or model download is involved.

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
const express = projectRequire('express')
const compiledServer = require('./server-bundle.cjs')
const Database = projectRequire('better-sqlite3')

async function startServer(tempRoot, options = {}) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = Object.create(process, {
    cwd: { value: () => tempRoot },
    // The interval tick must stay a no-op in tests: no library scan bursts and
    // above all no accidental model download from the network.
    env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: path.join(__dirname, 'index.ts'),
    __dirname,
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    console: { ...console, error: options.quietLogs ? () => {} : console.error },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: path.join(__dirname, 'index.ts'), timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  const closeDatabase = module.exports.__closeDatabase
  const server = http.createServer(capturedApp)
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
            const bytes = Buffer.concat(chunks)
            try {
              resolve({
                status: res.statusCode,
                body: res.headers['content-type']?.includes('application/json')
                  ? JSON.parse(bytes.toString('utf8')) : bytes.toString('utf8'),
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

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vv-face-pipeline-'))
}

// A 512-d unit vector: a positive weight on basis vector i, optionally blended
// toward another basis vector to control cosine similarity precisely.
function descriptor(basis, blendBasis = null, blend = 0) {
  const raw = new Array(512).fill(0)
  raw[basis] = 1
  if (blendBasis !== null && blend > 0) raw[blendBasis] = blend
  const norm = Math.hypot(...raw)
  return raw.map(value => value / norm)
}

function similarity(a, b) {
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i]
  return dot
}

function fakeThumb(seed) {
  return new Uint8Array(4 * 4).fill(seed % 255)
}

// Video ids are path-derived hashes the scan generates itself, so the fixture
// seeds the files first and reads the real ids back through the API.
async function seedLibrary(f, tempRoot, videoCount = 2) {
  const library = path.join(tempRoot, 'lib')
  fs.mkdirSync(library, { recursive: true })
  for (let i = 0; i < videoCount; i++) {
    // Content is irrelevant here: the pipeline's data layer is driven directly
    // and the queue tick only needs scannable files.
    fs.writeFileSync(path.join(library, `video-${i}.mp4`), `not really a video ${i}`)
  }
  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces: {}, faceClusters: {}, faceSuppressed: {},
    watchState: {}, collections: [],
  })
  const videos = (await f.request('GET', '/api/videos')).body.data.videos
  return { library, videoIds: videos.map(video => video.id) }
}

test('analysis clusters by cosine similarity, dedupes within the video and replaces previous analysis', async t => {
  const tempRoot = makeTempRoot()
  const f = await startServer(tempRoot, { quietLogs: true })
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const { videoIds } = await seedLibrary(f, tempRoot)
  const videoId = videoIds[0]

  // Face A (basis 0) twice (near-duplicate) and face B (basis 100).
  const a1 = descriptor(0)
  const a2 = descriptor(0, 1, 0.1) // cosine vs a1 ≈ 0.995 — same head
  const b1 = descriptor(100)
  assert.ok(similarity(a1, a2) > 0.9)

  const first = f.state.faceTest.analyze(videoId, [
    { descriptor: a1, thumbRgba: fakeThumb(1), thumbSize: 2 },
    { descriptor: a2, thumbRgba: fakeThumb(2), thumbSize: 2 },
    { descriptor: b1, thumbRgba: fakeThumb(3), thumbSize: 2 },
  ])
  assert.equal(first.created, 2, 'the near-duplicate is deduped, two persons remain')

  const catalog = await f.request('GET', '/api/faces')
  assert.equal(catalog.status, 200)
  assert.equal(catalog.body.data.clusters.length, 2)
  assert.ok(catalog.body.data.processedVideoIds.includes(videoId))
  assert.equal(catalog.body.data.clusters.every(c => c.engine === 'buffalo-l-arc512'), true)

  // Re-analysis replaces the previous faces of the video instead of stacking.
  const second = f.state.faceTest.analyze(videoId, [
    { descriptor: a1, thumbRgba: fakeThumb(4), thumbSize: 2 },
  ])
  assert.equal(second.created, 1)
  const after = (await f.request('GET', '/api/faces')).body.data
  const totalFaces = after.clusters.reduce((sum, c) => sum + c.faceCount, 0)
  assert.equal(totalFaces, 1, 'the replaced analysis leaves exactly one face')
  assert.equal(after.clusters.length, 1, 'emptied clusters are gone')
})

test('a marked false positive is removed and never re-added by re-analysis', async t => {
  const tempRoot = makeTempRoot()
  const f = await startServer(tempRoot, { quietLogs: true })
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const { videoIds } = await seedLibrary(f, tempRoot)
  const videoId = videoIds[0]
  const wrong = descriptor(7)
  const right = descriptor(50)

  // First analysis sees only the wrong detection; the user marks it.
  f.state.faceTest.analyze(videoId, [{ descriptor: wrong, thumbRgba: fakeThumb(1), thumbSize: 2 }])
  let catalog = (await f.request('GET', '/api/videos/' + videoId + '/faces')).body.data
  assert.equal(catalog.faces.length, 1)
  const removed = await f.request('DELETE', `/api/faces/${catalog.faces[0].id}`)
  assert.equal(removed.status, 200)
  assert.equal(removed.body.data.suppressed, true)

  // Re-analysis finds the same wrong detection plus the real person: only the
  // real one survives.
  f.state.faceTest.analyze(videoId, [
    { descriptor: wrong, thumbRgba: fakeThumb(3), thumbSize: 2 },
    { descriptor: right, thumbRgba: fakeThumb(4), thumbSize: 2 },
  ])
  catalog = (await f.request('GET', '/api/videos/' + videoId + '/faces')).body.data
  assert.equal(catalog.faces.length, 1, 'the suppressed face is not re-added')

  const status = (await f.request('GET', '/api/faces/engine/status')).body.data
  assert.equal(status.suppressedCount, 1)
})

test('faces can be split out of a group into another or a new one, engine rules hold', async t => {
  const tempRoot = makeTempRoot()
  const f = await startServer(tempRoot, { quietLogs: true })
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const { videoIds } = await seedLibrary(f, tempRoot)
  const [videoA, videoB] = videoIds
  const a1 = descriptor(0)
  const a2 = descriptor(0, 1, 0.1) // near-duplicate of a1, but in another video
  const b1 = descriptor(100)
  f.state.faceTest.analyze(videoA, [
    { descriptor: a1, thumbRgba: fakeThumb(1), thumbSize: 2 },
    { descriptor: b1, thumbRgba: fakeThumb(2), thumbSize: 2 },
  ])
  // One face per person per video: the second face of the first person has to
  // come from another video to grow that group to two faces.
  f.state.faceTest.analyze(videoB, [
    { descriptor: a2, thumbRgba: fakeThumb(3), thumbSize: 2 },
  ])
  const catalog = (await f.request('GET', '/api/faces')).body.data
  const clusters = catalog.clusters
  assert.equal(clusters.length, 2)
  const mixed = clusters.find(c => c.faceCount === 1)
  const main = clusters.find(c => c.faceCount === 2)

  const clusterFaces = (await f.request('GET', `/api/face-clusters/${main.id}/faces`)).body.data
  assert.equal(clusterFaces.faces.length, 2)

  // Split one face into a brand-new group.
  const splitFace = clusterFaces.faces[0]
  const moved = await f.request('POST', '/api/faces/move', { faceIds: [splitFace.id], newClusterName: 'Split Person' })
  assert.equal(moved.status, 200)
  assert.equal(moved.body.data.name, 'Split Person')
  const afterSplit = (await f.request('GET', '/api/faces')).body.data
  assert.equal(afterSplit.clusters.length, 3)

  // Move it into the other existing group.
  const secondMove = await f.request('POST', '/api/faces/move', { faceIds: [splitFace.id], clusterId: mixed.id })
  assert.equal(secondMove.status, 200)
  const afterMove = (await f.request('GET', '/api/faces')).body.data
  assert.equal(afterMove.clusters.length, 2, 'the emptied split group is gone')

  // Cross-engine selections are refused instead of corrupting a centroid.
  const legacyDescriptor = new Array(128).fill(0.1)
  // Plant a legacy face directly through the seed path.
  const seeded = f.state.getState()
  const legacyClusterId = 'c_legacy'
  seeded.faceClusters[legacyClusterId] = { id: legacyClusterId, name: 'Legacy Person', centroid: legacyDescriptor, faceIds: ['f_legacy'], createdAt: 1, engine: 'faceapi' }
  seeded.faces['f_legacy'] = { id: 'f_legacy', videoId: videoA, clusterId: legacyClusterId, descriptor: legacyDescriptor, createdAt: 1, engine: 'faceapi' }
  f.state.setState(seeded)
  const arcFace = (await f.request('GET', `/api/face-clusters/${mixed.id}/faces`)).body.data.faces[0]
  const refused = await f.request('POST', '/api/faces/move', { faceIds: [arcFace.id, 'f_legacy'] })
  assert.equal(refused.status, 400)
})

test('deleting a group resets its videos so the pipeline re-detects them', async t => {
  const tempRoot = makeTempRoot()
  const f = await startServer(tempRoot, { quietLogs: true })
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const { videoIds } = await seedLibrary(f, tempRoot)
  const videoId = videoIds[0]
  f.state.faceTest.analyze(videoId, [{ descriptor: descriptor(3), thumbRgba: fakeThumb(1), thumbSize: 2 }])
  let catalog = (await f.request('GET', '/api/faces')).body.data
  assert.ok(catalog.processedVideoIds.includes(videoId))
  const clusterId = catalog.clusters[0].id

  const removed = await f.request('DELETE', `/api/face-clusters/${clusterId}`)
  assert.equal(removed.status, 200)
  catalog = (await f.request('GET', '/api/faces')).body.data
  assert.equal(catalog.clusters.length, 0)
  assert.equal(catalog.processedVideoIds.includes(videoId), false,
    'the member video must be pending re-analysis after its group is deleted')
})

test('engine pause persists and the reanalyze endpoint validates input', async t => {
  const tempRoot = makeTempRoot()
  const f = await startServer(tempRoot, { quietLogs: true })
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  await seedLibrary(f, tempRoot)

  const paused = await f.request('POST', '/api/faces/engine/pause', { paused: true })
  assert.equal(paused.status, 200)
  assert.equal(paused.body.data.paused, true)
  const status = (await f.request('GET', '/api/faces/engine/status')).body.data
  assert.equal(status.paused, true)

  const bad = await f.request('POST', '/api/faces/engine/reanalyze', { videoIds: ['nope'] })
  assert.equal(bad.status, 400)

  const queued = await f.request('POST', '/api/faces/engine/reanalyze', {})
  assert.equal(queued.status, 200)
  assert.equal(queued.body.data.queued, 2)
})

test('cluster name suggestions infer Latin name phrases from filenames', async t => {
  const tempRoot = makeTempRoot()
  const f = await startServer(tempRoot, { quietLogs: true })
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  const library = path.join(tempRoot, 'lib')
  fs.mkdirSync(library, { recursive: true })
  for (const name of ['Alice_Smith.1080p.mp4', 'Alice_Smith.Beach.mp4', 'AliceSmith.Intro.mp4', 'Bob_Jones.x264.mp4']) {
    fs.writeFileSync(path.join(library, name), 'video')
  }
  // Register the scan path first so the videos API can resolve the real ids.
  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces: {}, faceClusters: {}, faceSuppressed: {},
    watchState: {}, collections: [],
  })
  const videos = (await f.request('GET', '/api/videos')).body.data.videos
  const byName = Object.fromEntries(videos.map(video => [video.name, video.id]))
  assert.equal(videos.length, 4, 'the fixture library is scannable')

  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faceSuppressed: {}, watchState: {}, collections: [],
    faceClusters: {
      c1: {
        id: 'c1', name: 'Person 1', centroid: descriptor(0), faceIds: ['f1', 'f2'], createdAt: 1, engine: 'buffalo-l-arc512',
      },
      c2: {
        id: 'c2', name: 'Person 2', centroid: descriptor(1), faceIds: ['f3'], createdAt: 1, engine: 'buffalo-l-arc512',
      },
    },
    faces: {
      f1: { id: 'f1', videoId: byName['Alice_Smith.1080p.mp4'], clusterId: 'c1', descriptor: descriptor(0), createdAt: 1, engine: 'buffalo-l-arc512' },
      f2: { id: 'f2', videoId: byName['Alice_Smith.Beach.mp4'], clusterId: 'c1', descriptor: descriptor(0), createdAt: 1, engine: 'buffalo-l-arc512' },
      f3: { id: 'f3', videoId: byName['AliceSmith.Intro.mp4'], clusterId: 'c2', descriptor: descriptor(1), createdAt: 1, engine: 'buffalo-l-arc512' },
    },
  })

  const result = (await f.request('GET', '/api/face-clusters/name-suggestions')).body.data
  const person1 = result.suggestions.find(s => s.clusterId === 'c1')
  const person2 = result.suggestions.find(s => s.clusterId === 'c2')
  assert.ok(person1, 'Person 1 gets a suggestion')
  assert.equal(person1.candidates[0].name, 'Alice Smith')
  assert.equal(person1.candidates.some(c => /1080p|Beach/i.test(c.name)), false, 'release tags and single words are not candidates')
  assert.ok(person2, 'Person 2 gets a suggestion')
  assert.equal(person2.candidates[0].name, 'Alice Smith', 'the CamelCase compound is split into the same name')
  assert.equal(result.suggestions.some(s => /Bob Jones/.test(s.candidates.map(c => c.name).join(','))), false,
    'a name spread across unrelated clusters does not lead (Bob Jones appears in no suggested cluster here)')
})

test('legacy face_processed rows migrate to the engine-keyed table and never block the server engine', async t => {
  const tempRoot = makeTempRoot()
  // Plant a database in the pre-engine shape: face_processed keyed by video
  // alone, marked initialized so the server does not reseed it.
  fs.mkdirSync(path.join(tempRoot, 'data'), { recursive: true })
  const db = new Database(path.join(tempRoot, 'data', 'videovault.db'))
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE face_processed (video_id TEXT PRIMARY KEY);
    INSERT INTO settings (key, value) VALUES ('initialized', '1');
    INSERT INTO face_processed (video_id) VALUES ('v_legacy');
  `)
  db.close()

  const f = await startServer(tempRoot, { quietLogs: true })
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const library = path.join(tempRoot, 'lib')
  fs.mkdirSync(library, { recursive: true })
  fs.writeFileSync(path.join(library, 'legacy.mp4'), 'video')

  // The engine-keyed verdict for a different engine does not leak into the
  // server engine's processed set.
  let catalog = (await f.request('GET', '/api/faces')).body.data
  assert.equal(catalog.processedVideoIds.includes('v_legacy'), false)

  // The migrated row survives on disk under its own engine key.
  const check = new Database(path.join(tempRoot, 'data', 'videovault.db'))
  const rows = check.prepare('SELECT video_id, engine FROM face_processed').all()
  check.close()
  assert.deepEqual(rows, [{ video_id: 'v_legacy', engine: 'faceapi' }])
})
