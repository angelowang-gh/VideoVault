'use strict'

// Orphan cleanup workflow + anchored-claim clustering. Everything runs against
// the real routes and data layer with 512-d unit vectors on the (e0, e1)
// plane, so every similarity is an exact cosine of a whole-degree angle:
// cos 60° = 0.5 (anchored claim bar 0.45 is between 63° and 64°), cos 66° ≈
// 0.407 (inside the plain auto-join band 0.4 but below the anchor bar), the
// suggestion floor 0.36 sits near 69°.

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
const compiledServer = require('./server-bundle.cjs')

const ENGINE = 'buffalo-l-arc512'

async function startServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess( {
    cwd: { value: () => tempRoot },
    env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => (id === 'express' ? wrappedExpress : projectRequire(id)),
    module,
    exports: module.exports,
    __filename: path.join(__dirname, 'index.ts'),
    __dirname,
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    console: { ...console, error: () => {} },
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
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
    request(method, route, body, headers = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = http.request({
          hostname: '127.0.0.1', port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }),
            ...headers,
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

// A 512-d unit vector at a whole-degree angle on the (e0, e1) plane.
function vectorAtAngle(degrees) {
  const rad = degrees * Math.PI / 180
  const v = new Array(512).fill(0)
  v[0] = Math.cos(rad)
  v[1] = Math.sin(rad)
  return v
}

function legacyDescriptor(value) {
  const d = new Array(128).fill(0)
  d[0] = value
  return d
}

function fakeThumb(seed) {
  return new Uint8Array(4 * 4).fill(seed % 255)
}

async function seedVideos(f, tempRoot, names) {
  const library = path.join(tempRoot, 'lib')
  fs.mkdirSync(library, { recursive: true })
  for (const name of names) fs.writeFileSync(path.join(library, name), 'not a video')
  // Register the scan path before asking the scanner: a cold server has no
  // folders loaded, so the id lookup only works after setState.
  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces: {}, faceClusters: {}, faceSuppressed: {},
    watchState: {}, collections: [],
  })
  const videos = (await f.request('GET', '/api/videos')).body.data.videos
  assert.equal(videos.length, names.length, 'scanner finds every fixture file')
  const byName = Object.fromEntries(videos.map(video => [video.name, video.id]))
  return { library, byName }
}

// The standing fixture behind the cleanup tests: one named two-face anchor
// near 0°, one anchored single-face fragment far away (still an anchor, never
// an orphan), one unnamed two-face group nobody matches, and four orphans in
// the three bands plus one unmatched.
async function cleanupFixture(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-orphan-cleanup-'))
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const names = ['scene.mp4', 'plain.mp4', 'Alice_Smith - bonus.mp4', 'other.mp4', 'noise.mp4', 'far.mp4']
  const { library, byName } = await seedVideos(f, tempRoot, names)

  const faces = {}
  const clusters = {}
  const addFace = (faceId, videoName, clusterId, descriptor, engine = ENGINE) => {
    faces[faceId] = { id: faceId, videoId: byName[videoName], clusterId, descriptor, createdAt: 1, engine }
  }
  const addCluster = (id, name, faceIds, centroid, extra = {}) => {
    clusters[id] = { id, name, centroid, faceIds, createdAt: 1, engine: ENGINE, ...extra }
  }

  addFace('alice-a', 'scene.mp4', 'alice', vectorAtAngle(0))
  addFace('alice-b', 'scene.mp4', 'alice', vectorAtAngle(4))
  addCluster('alice', 'Alice Smith', ['alice-a', 'alice-b'], vectorAtAngle(2))

  addFace('anchored-a', 'far.mp4', 'anchoredfrag', vectorAtAngle(200))
  addCluster('anchoredfrag', 'Person 9001', ['anchored-a'], vectorAtAngle(200), { anchored: true })

  // 180° is far from every orphan (the 90° fragment sits cos(90°) away), so
  // this anchor absorbs nothing and stays out of every band.
  addFace('multi-a', 'scene.mp4', 'multi', vectorAtAngle(180))
  addFace('multi-b', 'other.mp4', 'multi', vectorAtAngle(180))
  addCluster('multi', 'Person 9002', ['multi-a', 'multi-b'], vectorAtAngle(180))

  addFace('high-a', 'plain.mp4', 'high', vectorAtAngle(30))
  addCluster('high', 'Person 9003', ['high-a'], vectorAtAngle(30))
  // A historical member from a folder that is not loaded: the whole identity
  // must move with the orphan, not just its active face.
  faces['high-inactive'] = { id: 'high-inactive', videoId: 'v_not_loaded', clusterId: 'high', descriptor: vectorAtAngle(30), createdAt: 1, engine: ENGINE }
  clusters.high.faceIds.push('high-inactive')

  addFace('name-a', 'Alice_Smith - bonus.mp4', 'nameband', vectorAtAngle(66))
  addCluster('nameband', 'Person 9004', ['name-a'], vectorAtAngle(66))

  addFace('review-a', 'other.mp4', 'review', vectorAtAngle(66))
  addCluster('review', 'Person 9005', ['review-a'], vectorAtAngle(66))

  addFace('noise-a', 'noise.mp4', 'unmatched', vectorAtAngle(90))
  addCluster('unmatched', 'Person 9006', ['noise-a'], vectorAtAngle(90))

  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces, faceClusters: clusters,
    faceSuppressed: {}, watchState: {}, collections: [],
  })
  const api = async (method, route, body, status = 200) => {
    const response = await f.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  return {
    f, api, byName, tempRoot, library,
    async restart() {
      await f.stop()
      Object.assign(f, await startServer(tempRoot))
    },
  }
}

const json = value => JSON.parse(JSON.stringify(value))
const MERGE = '/api/face-clusters/merge'
const HISTORY = '/api/face-clusters/merge-history'
const ORPHAN_MERGE = '/api/faces/orphan-cleanup/merge'
const NAME_MERGE = '/api/face-clusters/high/apply-name'
const mergeBody = { sourceId: 'high', targetId: 'alice' }
const nameBody = { name: 'Alice Smith', expectedClusterName: 'Person 9003' }

// Deliberately opt-in: rejection tests send raw requests, never auto-preview.
async function commitPreview(api, method, route, body) {
  const preview = await api(method, `${route}/preview`, body)
  assert.equal(typeof preview.token, 'string')
  assert.ok(preview.token.length > 0)
  return api(method, route, { ...body, previewToken: preview.token })
}

// Irreversible face writes report their scope first and insist on the token.
async function deleteFace(api, faceId, { suppress = false } = {}) {
  const query = `suppress=${suppress ? 1 : 0}`
  const impact = await api('GET', `/api/faces/${faceId}/delete-impact?${query}`)
  return api('DELETE', `/api/faces/${faceId}?${query}&previewToken=${impact.previewToken}`)
}

async function deleteCluster(api, clusterId) {
  const impact = await api('GET', `/api/face-clusters/${clusterId}/delete-impact`)
  return api('DELETE', `/api/face-clusters/${clusterId}?previewToken=${impact.previewToken}`)
}

async function purgeOrphans(api, clusterIds) {
  const preview = await api('POST', '/api/faces/orphan-cleanup/purge/preview', { clusterIds })
  return api('POST', '/api/faces/orphan-cleanup/purge', { clusterIds, previewToken: preview.previewToken })
}

function storedState(f) {
  const tables = f.state.select("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  return {
    memory: json(f.state.getState()),
    // Undo can change SQLite rowids without changing row values.
    rows: json(Object.fromEntries(tables.map(({ name }) => [name,
      f.state.select(`SELECT * FROM "${name}"`).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ]))),
    thumbnails: fs.readdirSync(path.join(f.state.DATA_DIR, 'faces')).sort().map(name => [
      name, fs.readFileSync(path.join(f.state.DATA_DIR, 'faces', name)).toString('base64'),
    ]),
  }
}

function writes(f) {
  return f.state.select('SELECT total_changes() AS count')[0].count
}

async function onlyHistory(api) {
  const history = await api('GET', HISTORY)
  assert.equal(history.records.length, 1)
  assert.equal(history.hasMore, false)
  return history.records[0]
}

async function assertUndoConflict(f, api, id) {
  const before = storedState(f)
  const count = writes(f)
  const record = (await api('GET', HISTORY)).records.find(record => record.id === id)
  assert.ok(record)
  assert.equal(record.canUndo, false)
  assert.equal(record.undoneAt, null)
  assert.equal(typeof record.conflict, 'string')
  assert.ok(record.conflict.length > 0)
  await api('POST', `${HISTORY}/${id}/undo`, {}, 409)
  assert.deepEqual(storedState(f), before, 'conflict must not modify memory, database or thumbnails')
  assert.equal(writes(f), count, 'conflict performs no SQL writes')
}

test('an anchored cluster claims a new detection over a more-similar unnamed cluster', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-anchor-claim-'))
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const { byName } = await seedVideos(f, tempRoot, ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'])

  // alice founded at 0°; a second, unnamed group founded at 70°.
  f.state.faceTest.analyze(byName['a.mp4'], [
    { descriptor: vectorAtAngle(0), thumbRgba: fakeThumb(1), thumbSize: 2 },
  ])
  let clusters = (await f.request('GET', '/api/faces')).body.data.clusters
  const aliceId = clusters[0].id
  assert.equal(clusters[0].anchored, false, 'a fresh auto-named cluster is not anchored')

  f.state.faceTest.analyze(byName['b.mp4'], [
    { descriptor: vectorAtAngle(70), thumbRgba: fakeThumb(2), thumbSize: 2 },
  ])

  // Naming vouches for the identity.
  const renamed = await f.request('PUT', `/api/face-clusters/${aliceId}`, { name: 'Alice' })
  assert.equal(renamed.status, 200)
  clusters = (await f.request('GET', '/api/faces')).body.data.clusters
  const alice = clusters.find(c => c.id === aliceId)
  assert.equal(alice.name, 'Alice')
  assert.equal(alice.anchored, true, 'renaming vouches for the identity')

  // The new detection is cos(10°) ≈ 0.985 similar to the unnamed group but
  // only cos(60°) = 0.5 to Alice — the anchored claim must win anyway.
  f.state.faceTest.analyze(byName['c.mp4'], [
    { descriptor: vectorAtAngle(60), thumbRgba: fakeThumb(3), thumbSize: 2 },
  ])
  clusters = (await f.request('GET', '/api/faces')).body.data.clusters
  assert.equal(clusters.length, 2)
  assert.equal(aliceById(clusters, aliceId).faceCount, 2, 'the anchored cluster absorbs the detection')
  const unnamed = clusters.find(c => c.id !== aliceId)
  assert.equal(unnamed.faceCount, 1, 'the unnamed group does not get it')

  // Below the anchor bar the generic auto-join still applies: a detection far
  // from every cluster (cos(180°) to Alice, cos(110°) to the unnamed group)
  // founds its own fragment instead.
  f.state.faceTest.analyze(byName['d.mp4'], [
    { descriptor: vectorAtAngle(180), thumbRgba: fakeThumb(4), thumbSize: 2 },
  ])
  clusters = (await f.request('GET', '/api/faces')).body.data.clusters
  assert.equal(clusters.length, 3, 'a detection matching nothing founds a new cluster')
})

function aliceById(clusters, id) {
  const cluster = clusters.find(c => c.id === id)
  assert.ok(cluster)
  return cluster
}

test('without anchoring the plain best match keeps claiming', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-anchor-control-'))
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const { byName } = await seedVideos(f, tempRoot, ['a.mp4', 'b.mp4', 'c.mp4'])

  f.state.faceTest.analyze(byName['a.mp4'], [
    { descriptor: vectorAtAngle(0), thumbRgba: fakeThumb(1), thumbSize: 2 },
  ])
  f.state.faceTest.analyze(byName['b.mp4'], [
    { descriptor: vectorAtAngle(70), thumbRgba: fakeThumb(2), thumbSize: 2 },
  ])
  // No rename: the cos(10°) best match claims the cos(60°) detection.
  f.state.faceTest.analyze(byName['c.mp4'], [
    { descriptor: vectorAtAngle(60), thumbRgba: fakeThumb(3), thumbSize: 2 },
  ])
  const clusters = (await f.request('GET', '/api/faces')).body.data.clusters
  assert.equal(clusters.length, 2)
  const sizes = clusters.map(c => c.faceCount).sort()
  assert.deepEqual(sizes, [1, 2], 'the unnamed best match absorbs the detection')
})

test('the orphan report sorts every fragment into its band with name evidence', async t => {
  const { f, api } = await cleanupFixture(t)
  const before = JSON.parse(JSON.stringify(f.state.getState()))
  const report = await api('GET', '/api/faces/orphan-cleanup')
  assert.deepEqual(report.totals, { orphans: 4, mergeHigh: 1, mergeName: 1, review: 1, unmatched: 1 })
  assert.deepEqual(report.merges.map(c => [c.orphanId, c.targetId, c.band]), [
    ['high', 'alice', 'high'],
    ['nameband', 'alice', 'name'],
  ])
  assert.equal(report.merges[0].similarity, 0.882)
  const nameCandidate = report.merges[1]
  assert.equal(nameCandidate.videoName, 'Alice_Smith - bonus.mp4')
  assert.equal(nameCandidate.similarity, 0.438)
  assert.deepEqual(report.review.map(c => [c.orphanId, c.targetId, c.band]), [
    ['review', 'alice', 'review'],
  ])
  assert.deepEqual(report.unmatchedIds, ['unmatched'])
  // getState() returns VM-context objects whose prototypes differ from the
  // host-side snapshot; normalize through JSON before comparing.
  assert.deepEqual(JSON.parse(JSON.stringify(f.state.getState())), before, 'the report is read-only')
})

test('a dismissed pair moves its orphan to unmatched and blocks the bulk merge', async t => {
  const { api } = await cleanupFixture(t)
  await api('POST', '/api/face-clusters/merge-suggestions/exclude', { leftId: 'high', rightId: 'alice' })
  const report = await api('GET', '/api/faces/orphan-cleanup')
  assert.deepEqual(report.totals, { orphans: 4, mergeHigh: 0, mergeName: 1, review: 1, unmatched: 2 })
  assert.deepEqual(report.unmatchedIds.sort(), ['high', 'unmatched'])

  const outcome = await api('POST', '/api/faces/orphan-cleanup/merge', {
    pairs: [{ orphanId: 'high', targetId: 'alice' }],
  })
  assert.deepEqual(outcome, { merged: 0, skipped: [{ orphanId: 'high', reason: 'excluded' }] })
})

test('bulk merge re-verifies, moves whole identities, anchors the target and recomputes a 512-d centroid', async t => {
  const { f, api } = await cleanupFixture(t)
  const outcome = await commitPreview(api, 'POST', '/api/faces/orphan-cleanup/merge', {
    pairs: [
      { orphanId: 'high', targetId: 'alice' },
      { orphanId: 'nameband', targetId: 'alice' },
    ],
  })
  assert.deepEqual(outcome, { merged: 2, skipped: [] })

  const data = f.state.getState()
  assert.equal(data.faceClusters.high, undefined, 'the orphan cluster is gone')
  assert.equal(data.faceClusters.nameband, undefined)
  const alice = data.faceClusters.alice
  assert.ok(alice)
  assert.equal(alice.anchored, true, 'an absorbed fragment vouches for the identity')
  assert.equal(alice.faceIds.length, 5, 'two active orphans plus the historical inactive member land here')
  assert.equal(data.faces['high-inactive'].clusterId, 'alice', 'the whole identity moves, not just active faces')
  assert.equal(alice.centroid.length, 512)
  assert.ok(alice.centroid.every(Number.isFinite))

  // Replaying an applied pair must be refused: the orphan no longer exists.
  const replay = await api('POST', '/api/faces/orphan-cleanup/merge', {
    pairs: [{ orphanId: 'high', targetId: 'alice' }],
  })
  assert.deepEqual(replay, { merged: 0, skipped: [{ orphanId: 'high', reason: 'not-an-orphan' }] })
})

test('bulk merge re-verifies similarity and target eligibility against the live library', async t => {
  const { api } = await cleanupFixture(t)
  // The review band never qualifies without name evidence, a fragment is not
  // an eligible target, and an established group is not an orphan.
  const outcome = await api('POST', '/api/faces/orphan-cleanup/merge', {
    pairs: [
      { orphanId: 'review', targetId: 'alice' },
      { orphanId: 'high', targetId: 'unmatched' },
      { orphanId: 'multi', targetId: 'alice' },
    ],
  })
  assert.deepEqual(outcome, {
    merged: 0,
    skipped: [
      { orphanId: 'review', reason: 'below-threshold' },
      { orphanId: 'high', reason: 'not-an-orphan' },
      { orphanId: 'multi', reason: 'not-an-orphan' },
    ],
  })
})

test('purge deletes only single-face auto-named fragments and never reschedules their videos', async t => {
  const { f, api } = await cleanupFixture(t)
  const outcome = await purgeOrphans(api, ['unmatched', 'review', 'alice', 'anchoredfrag'])
  assert.deepEqual(outcome, {
    purged: 2,
    skipped: [
      { clusterId: 'alice', reason: 'not-an-orphan' },
      { clusterId: 'anchoredfrag', reason: 'not-an-orphan' },
    ],
  })
  const data = f.state.getState()
  assert.equal(data.faceClusters.unmatched, undefined)
  assert.equal(data.faceClusters.review, undefined)
  assert.equal(data.faces['noise-a'], undefined)
  assert.equal(data.faces['review-a'], undefined)
  assert.ok(data.faceClusters.alice)
  assert.ok(data.faceClusters.anchoredfrag)
  assert.equal(Object.keys(data.faceProcessed).length, 0, 'purge must not mark or unmark any video for re-analysis')
})

test('a purge whose thumbnail cannot be removed still commits the database and answers 200', async t => {
  const { f, api } = await cleanupFixture(t)
  const thumb = path.join(f.state.DATA_DIR, 'faces', 'noise-a.jpg')
  // A directory at the thumbnail path makes the removal fail — the same shape
  // as Windows' EPERM when an antivirus/indexer still holds the file open.
  // The old loop deleted faces from memory and unlinked as it walked, so this
  // failure answered 500 with the first clusters already gone from memory but
  // still present on disk.
  fs.rmSync(thumb, { force: true })
  fs.mkdirSync(thumb)

  const outcome = await purgeOrphans(api, ['unmatched'])
  assert.equal(outcome.purged, 1, 'the purge is committed before any file is removed')
  const data = f.state.getState()
  assert.equal(data.faces['noise-a'], undefined, 'the face is gone from memory')
  assert.equal(data.faceClusters.unmatched, undefined)
  assert.equal(f.state.select("SELECT COUNT(*) AS n FROM faces WHERE id = 'noise-a'")[0].n, 0,
    'the face row is gone from the database')
})

test('purge validates its payload', async t => {
  const { api } = await cleanupFixture(t)
  await api('POST', '/api/faces/orphan-cleanup/purge', { clusterIds: [] }, 400)
  await api('POST', '/api/faces/orphan-cleanup/purge', { clusterIds: 'unmatched' }, 400)
  await api('POST', '/api/faces/orphan-cleanup/merge', { pairs: [{ orphanId: 'high' }] }, 400)
  await api('POST', '/api/faces/orphan-cleanup/merge', { pairs: [] }, 400)
})

test('similar clusters list the closest same-engine groups and respect exclusions', async t => {
  const { api } = await cleanupFixture(t)
  const data = await api('GET', '/api/face-clusters/alice/similar')
  assert.deepEqual(data.clusters.map(c => [c.id, c.similarity]), [
    ['high', 0.882],
    ['nameband', 0.438],
    ['review', 0.438],
  ])
  assert.equal(data.clusters.every(c => c.anchored === false), true)

  await api('POST', '/api/face-clusters/merge-suggestions/exclude', { leftId: 'alice', rightId: 'high' })
  const after = await api('GET', '/api/face-clusters/alice/similar')
  assert.deepEqual(after.clusters.map(c => c.id), ['nameband', 'review'])

  assert.equal((await api('GET', '/api/face-clusters/no-such-cluster/similar', undefined, 404)), undefined)
})

test('similar clusters stay empty for legacy-engine groups', async t => {
  const { f, api, byName } = await cleanupFixture(t)
  const data = JSON.parse(JSON.stringify(f.state.getState()))
  data.faces['legacy-a'] = { id: 'legacy-a', videoId: byName['scene.mp4'], clusterId: 'legacy', descriptor: legacyDescriptor(1), createdAt: 1, engine: 'faceapi' }
  data.faceClusters.legacy = { id: 'legacy', name: 'Person 9007', centroid: legacyDescriptor(1), faceIds: ['legacy-a'], createdAt: 1, engine: 'faceapi' }
  f.state.setState(data)
  const result = await api('GET', '/api/face-clusters/legacy/similar')
  assert.deepEqual(result, { clusters: [] })
})

test('merging two server-engine clusters keeps a 512-d centroid (regression)', async t => {
  const { f, api } = await cleanupFixture(t)
  await commitPreview(api, 'POST', '/api/face-clusters/merge', { sourceId: 'high', targetId: 'alice' })
  const alice = f.state.getState().faceClusters.alice
  assert.equal(alice.centroid.length, 512, 'the merge must not empty the centroid')
  assert.equal(alice.anchored, true)
  assert.ok(alice.faceIds.includes('high-a'))

  // Legacy clusters keep their 128-d space.
  const data = JSON.parse(JSON.stringify(f.state.getState()))
  data.faces['legacy-a'] = { id: 'legacy-a', videoId: data.faces['alice-a'].videoId, clusterId: 'legacy-1', descriptor: legacyDescriptor(1), createdAt: 1, engine: 'faceapi' }
  data.faces['legacy-b'] = { id: 'legacy-b', videoId: data.faces['alice-a'].videoId, clusterId: 'legacy-2', descriptor: legacyDescriptor(2), createdAt: 1, engine: 'faceapi' }
  data.faceClusters['legacy-1'] = { id: 'legacy-1', name: 'Person 9008', centroid: legacyDescriptor(1), faceIds: ['legacy-a'], createdAt: 1, engine: 'faceapi' }
  data.faceClusters['legacy-2'] = { id: 'legacy-2', name: 'Person 9009', centroid: legacyDescriptor(2), faceIds: ['legacy-b'], createdAt: 1, engine: 'faceapi' }
  f.state.setState(data)
  await commitPreview(api, 'POST', '/api/face-clusters/merge', { sourceId: 'legacy-2', targetId: 'legacy-1' })
  const merged = f.state.getState().faceClusters['legacy-1']
  assert.equal(merged.centroid.length, 128)
  assert.equal(merged.centroid[0], 1.5)
})

// --- Name evidence as a merge signal: applying a confirmed name that matches
// an identified person folds the whole identity into that person ---

test('applying a name that matches an identified person merges the whole identity into it', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-apply-name-merge-'))
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const names = ['Alice_Smith.1080p.mp4', 'Alice_Smith.Beach.mp4', 'scene.mp4']
  const { library, byName } = await seedVideos(f, tempRoot, names)

  const faces = {}
  const clusters = {}
  faces['alice-a'] = { id: 'alice-a', videoId: byName['scene.mp4'], clusterId: 'alice', descriptor: vectorAtAngle(0), createdAt: 1, engine: ENGINE }
  faces['alice-b'] = { id: 'alice-b', videoId: byName['scene.mp4'], clusterId: 'alice', descriptor: vectorAtAngle(4), createdAt: 1, engine: ENGINE }
  clusters.alice = { id: 'alice', name: 'Alice Smith', centroid: vectorAtAngle(2), faceIds: ['alice-a', 'alice-b'], createdAt: 1, engine: ENGINE }

  // The split half sits far below every similarity band (cos(118°) to Alice):
  // only the confirmed name can bridge the two.
  faces['split-a'] = { id: 'split-a', videoId: byName['Alice_Smith.1080p.mp4'], clusterId: 'split', descriptor: vectorAtAngle(120), createdAt: 1, engine: ENGINE }
  faces['split-b'] = { id: 'split-b', videoId: byName['Alice_Smith.Beach.mp4'], clusterId: 'split', descriptor: vectorAtAngle(120), createdAt: 1, engine: ENGINE }
  faces['split-inactive'] = { id: 'split-inactive', videoId: 'v_not_loaded', clusterId: 'split', descriptor: vectorAtAngle(120), createdAt: 1, engine: ENGINE }
  clusters.split = { id: 'split', name: 'Person 42', centroid: vectorAtAngle(120), faceIds: ['split-a', 'split-b', 'split-inactive'], createdAt: 5, engine: ENGINE }

  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: ['Alice Smith'],
    scanPaths: [library], faceProcessed: {}, faces, faceClusters: clusters,
    faceSuppressed: {}, watchState: {}, collections: [],
  })

  // The suggestion engine leads with the established name for the split half.
  const suggestions = (await f.request('GET', '/api/face-clusters/name-suggestions')).body.data
  const splitSuggestion = suggestions.suggestions.find(s => s.clusterId === 'split')
  assert.ok(splitSuggestion, 'the split half gets a name suggestion')
  assert.equal(splitSuggestion.candidates[0].name, 'Alice Smith')

  const api = async (method, route, body) => {
    const response = await f.request(method, route, body)
    assert.equal(response.status, 200, `${method} ${route}: ${JSON.stringify(response.body)}`)
    return response.body.data
  }
  const result = await commitPreview(api, 'PUT', '/api/face-clusters/split/apply-name', {
    name: 'Alice Smith', expectedClusterName: 'Person 42',
  })
  assert.equal(result.merged, true)
  assert.equal(result.cluster.id, 'alice')
  assert.equal(result.cluster.name, 'Alice Smith')
  assert.equal(result.videos, 2)

  const data = JSON.parse(JSON.stringify(f.state.getState()))
  assert.equal(data.faceClusters.split, undefined, 'the split half is gone')
  const alice = data.faceClusters.alice
  assert.deepEqual([...alice.faceIds].sort(), ['alice-a', 'alice-b', 'split-a', 'split-b', 'split-inactive'])
  assert.equal(alice.anchored, true, 'the vouched identity is anchored')
  assert.equal(data.faces['split-inactive'].clusterId, 'alice', 'the whole identity moves, including unloaded history')
  assert.equal(alice.centroid.length, 512)
  assert.ok(alice.centroid.every(Number.isFinite))
  assert.equal(data.videoMeta[byName['Alice_Smith.1080p.mp4']].person, 'Alice Smith')
  assert.equal(data.videoMeta[byName['Alice_Smith.Beach.mp4']].person, 'Alice Smith')

  // Replay is refused: the split cluster no longer exists.
  const replay = await f.request('PUT', '/api/face-clusters/split/apply-name', {
    name: 'Alice Smith', expectedClusterName: 'Person 42',
  })
  assert.equal(replay.status, 404)
})

test('applying a fresh name renames without merging, and a legacy-engine namesake never absorbs', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-apply-name-control-'))
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  const names = ['Alice_Smith.1080p.mp4', 'Alice_Smith.Beach.mp4']
  const { library, byName } = await seedVideos(f, tempRoot, names)

  const faces = {}
  const clusters = {}
  // A frozen legacy cluster happens to carry the same name; mixing its 128-d
  // space with the server engine is meaningless, so it must never absorb.
  faces['legacy-a'] = { id: 'legacy-a', videoId: byName['Alice_Smith.1080p.mp4'], clusterId: 'legacy', descriptor: legacyDescriptor(1), createdAt: 1, engine: 'faceapi' }
  clusters.legacy = { id: 'legacy', name: 'Alice Smith', centroid: legacyDescriptor(1), faceIds: ['legacy-a'], createdAt: 1, engine: 'faceapi' }

  faces['frag-a'] = { id: 'frag-a', videoId: byName['Alice_Smith.1080p.mp4'], clusterId: 'frag', descriptor: vectorAtAngle(120), createdAt: 1, engine: ENGINE }
  clusters.frag = { id: 'frag', name: 'Person 7', centroid: vectorAtAngle(120), faceIds: ['frag-a'], createdAt: 5, engine: ENGINE }

  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces, faceClusters: clusters,
    faceSuppressed: {}, watchState: {}, collections: [],
  })

  const applied = (await f.request('PUT', '/api/face-clusters/frag/apply-name', {
    name: 'Alice Smith', expectedClusterName: 'Person 7',
  })).body.data
  assert.equal(applied.merged, false, 'an engine-mismatched namesake is not a merge signal')
  assert.equal(applied.cluster.id, 'frag')

  let data = JSON.parse(JSON.stringify(f.state.getState()))
  assert.equal(data.faceClusters.frag.name, 'Alice Smith')
  assert.equal(data.faceClusters.frag.anchored, true)
  assert.equal(data.faceClusters.legacy.faceIds.length, 1, 'the legacy cluster is untouched')
  assert.equal(data.faces['frag-a'].clusterId, 'frag')

  // A name nobody carries yet is a plain rename.
  const renamed = (await f.request('PUT', '/api/face-clusters/frag/apply-name', {
    name: 'Bob Jones', expectedClusterName: 'Alice Smith',
  })).body.data
  assert.equal(renamed.merged, false)
  assert.equal(renamed.cluster.name, 'Bob Jones')
  data = JSON.parse(JSON.stringify(f.state.getState()))
  assert.equal(data.faceClusters.frag.name, 'Bob Jones')
  assert.equal(data.persons.includes('Bob Jones'), true)
  assert.equal(data.videoMeta[byName['Alice_Smith.1080p.mp4']].person, 'Bob Jones')
})

// --- Confirmed merge previews and durable, conflict-aware undo ---

test('merge previews are read-only and count global faces, unique videos and loaded members separately', async t => {
  const { f, api } = await cleanupFixture(t)
  const before = storedState(f)
  const count = writes(f)
  const preview = await api('POST', `${MERGE}/preview`, mergeBody)
  assert.equal(typeof preview.token, 'string')
  assert.ok(preview.token.length > 0)
  assert.equal(preview.personUpdates, 0)
  assert.deepEqual(preview.merges, [{
    source: {
      id: 'high', name: 'Person 9003', faceUrl: '/api/face-thumbs/high-a',
      faceCount: 2, videoCount: 2, loadedFaceCount: 1, loadedVideoCount: 1,
    },
    target: {
      id: 'alice', name: 'Alice Smith', faceUrl: '/api/face-thumbs/alice-a',
      faceCount: 2, videoCount: 1, loadedFaceCount: 2, loadedVideoCount: 1,
    },
    combinedFaceCount: 4, combinedVideoCount: 3,
  }])
  // Both clusters include scene.mp4; combined counts must use a union.
  const overlap = await api('POST', `${MERGE}/preview`, { sourceId: 'multi', targetId: 'alice' })
  assert.equal(overlap.merges[0].combinedFaceCount, 4)
  assert.equal(overlap.merges[0].combinedVideoCount, 2)
  const named = await api('PUT', `${NAME_MERGE}/preview`, nameBody)
  assert.equal(named.personUpdates, 1, 'only the loaded source video receives a person label')
  assert.deepEqual(named.merges, preview.merges)
  const bulk = await api('POST', `${ORPHAN_MERGE}/preview`, {
    pairs: [{ orphanId: 'high', targetId: 'alice' }],
  })
  assert.deepEqual(bulk.merges, preview.merges)
  assert.deepEqual(await api('GET', HISTORY), { records: [], hasMore: false })
  assert.deepEqual(storedState(f), before)
  assert.equal(writes(f), count, 'all previews and history reads perform zero SQL writes')
})

test('preview route variants remain read-only, including rename-only previews', async t => {
  const { f, api } = await cleanupFixture(t)
  const before = storedState(f)
  const count = writes(f)
  for (const suffix of ['/preview', '/preview/', '/PREVIEW']) {
    for (const [method, route, body] of [
      ['POST', MERGE, mergeBody],
      ['POST', ORPHAN_MERGE, { pairs: [{ orphanId: 'high', targetId: 'alice' }] }],
      ['PUT', NAME_MERGE, { ...nameBody, name: 'Fresh Name' }],
    ]) {
      const preview = await api(method, `${route}${suffix}`, body)
      assert.equal(typeof preview.token, 'string')
      assert.deepEqual(storedState(f), before)
    }
  }
  assert.equal(writes(f), count)
})

test('every merging route requires an explicit valid preview token without changing anything', async t => {
  const { f, api } = await cleanupFixture(t)
  const before = storedState(f)
  const count = writes(f)
  for (const [method, route, body] of [
    ['POST', MERGE, mergeBody],
    ['POST', ORPHAN_MERGE, { pairs: [{ orphanId: 'high', targetId: 'alice' }] }],
    ['PUT', NAME_MERGE, nameBody],
  ]) {
    for (const token of [undefined, null, '', 'not-a-preview-token', 123, {}]) {
      await api(method, route, { ...body, ...(token === undefined ? {} : { previewToken: token }) }, 409)
      assert.deepEqual(storedState(f), before)
    }
  }
  assert.equal(writes(f), count)
})

test('preview tokens bind merge direction, source, target and live cluster names', async t => {
  const { f, api } = await cleanupFixture(t)
  const { token } = await api('POST', `${MERGE}/preview`, mergeBody)
  const before = storedState(f)
  const count = writes(f)
  for (const body of [
    { sourceId: 'alice', targetId: 'high' },
    { sourceId: 'nameband', targetId: 'alice' },
    { sourceId: 'high', targetId: 'multi' },
  ]) {
    await api('POST', MERGE, { ...body, previewToken: token }, 409)
    assert.deepEqual(storedState(f), before)
  }
  assert.equal(writes(f), count)
  await api('PUT', '/api/face-clusters/alice', { name: 'Alice Renamed' })
  const renamed = storedState(f)
  await api('POST', MERGE, { ...mergeBody, previewToken: token }, 409)
  assert.deepEqual(storedState(f), renamed)
  await commitPreview(api, 'POST', MERGE, mergeBody)
  assert.equal((await onlyHistory(api)).merges[0].target.name, 'Alice Renamed')
})

test('preview tokens become stale when folder scope changes even if both identities remain loaded', async t => {
  const { f, api, tempRoot } = await cleanupFixture(t)
  const { token } = await api('POST', `${MERGE}/preview`, mergeBody)
  const extra = path.join(tempRoot, 'another-loaded-folder')
  fs.mkdirSync(extra)
  await api('POST', '/api/scan-paths', { path: extra })
  // Warm scanner bookkeeping for the new folder before checking merge writes.
  await api('GET', '/api/videos')
  const before = storedState(f)
  const count = writes(f)
  await api('POST', MERGE, { ...mergeBody, previewToken: token }, 409)
  assert.deepEqual(storedState(f), before)
  assert.equal(writes(f), count)
  await commitPreview(api, 'POST', MERGE, mergeBody)
})

test('bulk and name tokens reject changed plans and changed person metadata', async t => {
  const { f, api, byName } = await cleanupFixture(t)
  const pairs = [{ orphanId: 'high', targetId: 'alice' }, { orphanId: 'nameband', targetId: 'alice' }]
  const bulk = await api('POST', `${ORPHAN_MERGE}/preview`, { pairs })
  const named = await api('PUT', `${NAME_MERGE}/preview`, nameBody)
  const before = storedState(f)
  await api('POST', ORPHAN_MERGE, { pairs: pairs.slice(0, 1), previewToken: bulk.token }, 409)
  await api('PUT', NAME_MERGE, { ...nameBody, name: 'Bob Jones', previewToken: named.token }, 409)
  assert.deepEqual(storedState(f), before)
  await api('PUT', `/api/videos/${byName['plain.mp4']}/meta`, { person: 'Someone Else' })
  const changed = storedState(f)
  await api('PUT', NAME_MERGE, { ...nameBody, previewToken: named.token }, 409)
  assert.deepEqual(storedState(f), changed)
})

test('explicit merge history restores exact global ownership and cluster records, never images or analysis markers', async t => {
  const { f, api, byName } = await cleanupFixture(t)
  const seed = json(f.state.getState())
  seed.faceProcessed = { [byName['plain.mp4']]: ENGINE, [byName['scene.mp4']]: ENGINE, v_not_loaded: ENGINE }
  f.state.setState(seed)
  for (const id of Object.keys(seed.faces)) {
    fs.writeFileSync(path.join(f.state.DATA_DIR, 'faces', `${id}.jpg`), Buffer.from(`thumbnail:${id}`))
  }
  const before = storedState(f)
  const preview = await api('POST', `${MERGE}/preview`, mergeBody)
  const result = await api('POST', MERGE, { ...mergeBody, previewToken: preview.token })
  assert.equal(result.id, 'alice', 'original commit response shape is retained')
  assert.equal(f.state.getState().faces['high-inactive'].clusterId, 'alice')
  const record = await onlyHistory(api)
  assert.equal(typeof record.id, 'string')
  assert.ok(record.id.length > 0)
  assert.equal(typeof record.createdAt, 'number')
  assert.ok(record.createdAt > 0)
  assert.equal(record.undoneAt, null)
  assert.equal(record.canUndo, true)
  assert.equal(record.conflict, null)
  assert.equal(record.personUpdates, 0)
  assert.deepEqual(record.merges, preview.merges)
  assert.deepEqual(Object.keys(record).sort(), [
    'id', 'createdAt', 'undoneAt', 'merges', 'personUpdates', 'canUndo', 'conflict',
  ].sort(), 'the API does not expose internal face descriptors or undo snapshots')
  assert.deepEqual(await api('POST', `${HISTORY}/${record.id}/undo`, {}), { id: record.id })
  assert.deepEqual(json(f.state.getState()), before.memory)
  const after = storedState(f)
  const { face_merge_history: _historyBefore, ...rowsBefore } = before.rows
  const { face_merge_history: _historyAfter, ...rowsAfter } = after.rows
  assert.deepEqual(rowsAfter, rowsBefore, 'all library rows are restored; only audit history changes')
  assert.deepEqual(after.thumbnails, before.thumbnails)
  const undone = await onlyHistory(api)
  assert.equal(undone.canUndo, false)
  assert.equal(typeof undone.undoneAt, 'number')
  assert.ok(undone.undoneAt >= record.createdAt)
  const count = writes(f)
  await api('POST', `${HISTORY}/${record.id}/undo`, {}, 409)
  assert.deepEqual(storedState(f), after)
  assert.equal(writes(f), count, 'double undo writes nothing')
})

test('history and undo survive restart without any loaded folders', async t => {
  const { f, api, library, restart } = await cleanupFixture(t)
  const before = json(f.state.getState())
  await commitPreview(api, 'POST', MERGE, mergeBody)
  const record = await onlyHistory(api)
  await api('DELETE', '/api/scan-paths', { path: library })
  await restart()
  assert.deepEqual(json(f.state.getState().scanPaths), [])
  assert.deepEqual((await api('GET', '/api/faces')).clusters, [])
  assert.deepEqual(await onlyHistory(api), record)
  await api('POST', `${HISTORY}/${record.id}/undo`, {})
  const restored = json(f.state.getState())
  for (const key of ['faces', 'faceClusters', 'videoMeta', 'persons', 'faceProcessed']) {
    assert.deepEqual(restored[key], before[key], `${key} restores even for unloaded videos`)
  }
  await restart()
  assert.deepEqual(json(f.state.getState()), restored)
  assert.equal((await onlyHistory(api)).canUndo, false)
  assert.equal(typeof (await onlyHistory(api)).undoneAt, 'number')
})

test('an orphan batch is one history operation and undo restores every source including inactive members', async t => {
  const { f, api } = await cleanupFixture(t)
  const before = json(f.state.getState())
  const pairs = [
    { orphanId: 'high', targetId: 'alice' },
    { orphanId: 'nameband', targetId: 'alice' },
    { orphanId: 'review', targetId: 'alice' },
  ]
  const preview = await api('POST', `${ORPHAN_MERGE}/preview`, { pairs })
  assert.deepEqual(preview.merges.map(merge => [merge.source.id, merge.target.id]), [
    ['high', 'alice'], ['nameband', 'alice'],
  ])
  assert.deepEqual(await api('POST', ORPHAN_MERGE, { pairs, previewToken: preview.token }), {
    merged: 2, skipped: [{ orphanId: 'review', reason: 'below-threshold' }],
  })
  const record = await onlyHistory(api)
  assert.deepEqual(record.merges, preview.merges)
  assert.equal(f.state.getState().faces['high-inactive'].clusterId, 'alice')
  await api('POST', `${HISTORY}/${record.id}/undo`, {})
  assert.deepEqual(json(f.state.getState()), before)
  f.state.reload()
  assert.deepEqual(json(f.state.getState()), before, 'the entire batch is restored on disk as well')
})

test('name-merge undo restores prior person labels and registry while retaining later ratings, probes and unrelated labels', async t => {
  const { f, api, byName } = await cleanupFixture(t)
  const videoId = byName['plain.mp4']
  const otherId = byName['noise.mp4']
  const seed = json(f.state.getState())
  seed.videoMeta[videoId] = { rating: 2, ratingSource: 'folder', country: 'Japan', scene: 'Travel', person: 'Original Person', width: 640 }
  seed.videoMeta.v_not_loaded = { rating: 1, country: '', scene: '', person: 'Historical Person' }
  seed.persons = ['Original Person']
  f.state.setState(seed)
  const before = json(f.state.getState())
  const preview = await api('PUT', `${NAME_MERGE}/preview`, nameBody)
  assert.equal(preview.personUpdates, 1)
  assert.deepEqual(await api('PUT', NAME_MERGE, { ...nameBody, previewToken: preview.token }), {
    cluster: { id: 'alice', name: 'Alice Smith' }, videos: 1, merged: true,
  })
  const record = await onlyHistory(api)
  assert.equal(record.personUpdates, 1)
  assert.deepEqual(json(f.state.getState().persons), ['Original Person', 'Alice Smith'])
  await api('PUT', `/api/videos/${videoId}/meta`, { rating: 5 })
  await api('PUT', `/api/videos/${otherId}/meta`, { person: 'Unrelated Person' })
  // Simulate probe persistence without an import/seed, which clears history.
  Object.assign(f.state.getState().videoMeta[videoId], { width: 1920, height: 1080, duration: 90 })
  f.state.exec('UPDATE video_meta SET meta = ? WHERE video_id = ?',
    JSON.stringify(f.state.getState().videoMeta[videoId]), videoId)
  const expected = json(f.state.getState())
  expected.faces = before.faces
  expected.faceClusters = before.faceClusters
  expected.persons = before.persons
  expected.videoMeta[videoId].person = 'Original Person'
  assert.equal((await onlyHistory(api)).canUndo, true)
  await api('POST', `${HISTORY}/${record.id}/undo`, {})
  assert.deepEqual(json(f.state.getState()), expected)
  // The later hand-set rating lives in the member's override row and survives
  // the undo untouched; the folder-marked base rating it overlays never moves.
  assert.equal(expected.profileVideoMeta[`default:${videoId}`]?.rating, 5)
  assert.equal(expected.videoMeta[videoId].rating, 2)
  assert.equal(expected.videoMeta[videoId].ratingSource, 'folder')
  assert.equal(expected.videoMeta[videoId].width, 1920)
  assert.equal(expected.videoMeta[otherId].person, 'Unrelated Person')
  assert.equal(expected.videoMeta.v_not_loaded.person, 'Historical Person')
  f.state.reload()
  assert.deepEqual(json(f.state.getState()), expected)
})

for (const laterRating of [false, true]) {
  test(`name-merge undo restores absent metadata (later rating: ${laterRating})`, async t => {
    const { f, api, byName } = await cleanupFixture(t)
    const id = byName['plain.mp4']
    assert.equal(f.state.getState().videoMeta[id], undefined)
    await commitPreview(api, 'PUT', NAME_MERGE, nameBody)
    const record = await onlyHistory(api)
    if (laterRating) await api('PUT', `/api/videos/${id}/meta`, { rating: 4 })
    await api('POST', `${HISTORY}/${record.id}/undo`, {})
    if (laterRating) {
      // The rating write goes to the member's override row; the shared base
      // stays absent exactly as the undo left it.
      assert.equal(f.state.getState().videoMeta[id], undefined)
      assert.deepEqual(json(f.state.getState().profileVideoMeta[`default:${id}`]), { rating: 4 })
    } else {
      assert.equal(f.state.getState().videoMeta[id], undefined)
      assert.deepEqual(json(f.state.select('SELECT * FROM video_meta WHERE video_id = ?', id)), [])
    }
    assert.deepEqual(json(f.state.getState().persons), [])
  })
}

for (const [label, mutate] of [
  ['target rename', ({ api }) => api('PUT', '/api/face-clusters/alice', { name: 'Renamed Person' })],
  ['face move', ({ api }) => api('POST', '/api/faces/move', { faceIds: ['high-a'], clusterId: 'multi' })],
  ['face delete', ({ api }) => deleteFace(api, 'high-a')],
  ['target delete', ({ api }) => deleteCluster(api, 'alice')],
  ['new target face from the pipeline', ({ f, byName }) => {
    const before = new Set(Object.keys(f.state.getState().faces))
    f.state.faceTest.analyze(byName['noise.mp4'], [
      { descriptor: vectorAtAngle(0), thumbRgba: fakeThumb(87), thumbSize: 2 },
    ])
    const added = Object.values(f.state.getState().faces).filter(face => !before.has(face.id))
    assert.ok(added.some(face => face.clusterId === 'alice'), 'the pipeline adds a new member to the merged target')
  }],
  ['unlisted newly owned target face', ({ f, byName }) => {
    const face = { id: 'new-unlisted', videoId: byName['noise.mp4'], clusterId: 'alice', descriptor: vectorAtAngle(0), createdAt: 9, engine: ENGINE }
    f.state.getState().faces[face.id] = face
    f.state.exec('INSERT INTO faces (id, video_id, cluster_id, data) VALUES (?, ?, ?, ?)',
      face.id, face.videoId, face.clusterId, JSON.stringify(face))
    assert.equal(f.state.getState().faceClusters.alice.faceIds.includes(face.id), false)
  }],
  ['changed face descriptor', ({ f }) => {
    const face = f.state.getState().faces['high-a']
    face.descriptor = vectorAtAngle(1)
    f.state.exec('UPDATE faces SET data = ? WHERE id = ?', JSON.stringify(face), face.id)
  }],
  ['changed cluster fields', ({ f }) => {
    const cluster = f.state.getState().faceClusters.alice
    cluster.createdAt += 10
    f.state.exec('UPDATE face_clusters SET data = ? WHERE id = ?', JSON.stringify(cluster), cluster.id)
  }],
]) {
  test(`undo conflicts after ${label} and makes zero writes`, async t => {
    const fixture = await cleanupFixture(t)
    const { f, api } = fixture
    await commitPreview(api, 'POST', MERGE, mergeBody)
    const record = await onlyHistory(api)
    await mutate(fixture)
    await assertUndoConflict(f, api, record.id)
  })
}

for (const [label, mutate] of [
  ['affected person label', ({ api, byName }) => api('PUT', `/api/videos/${byName['plain.mp4']}/meta`, { person: 'Changed Person' })],
  ['changed persons registry', ({ api }) => api('PUT', '/api/persons', { persons: ['Alice Smith', 'Another Person'] })],
]) {
  test(`name-merge undo conservatively conflicts on ${label}`, async t => {
    const fixture = await cleanupFixture(t)
    const { f, api } = fixture
    await commitPreview(api, 'PUT', NAME_MERGE, nameBody)
    const record = await onlyHistory(api)
    await mutate(fixture)
    await assertUndoConflict(f, api, record.id)
  })
}

test('unrelated cluster, face, person and registry edits do not block an explicit merge undo', async t => {
  const { f, api, byName } = await cleanupFixture(t)
  const before = json(f.state.getState())
  await commitPreview(api, 'POST', MERGE, mergeBody)
  const record = await onlyHistory(api)
  await api('PUT', '/api/face-clusters/multi', { name: 'Unrelated Identity' })
  await deleteFace(api, 'review-a')
  await api('PUT', `/api/videos/${byName['plain.mp4']}/meta`, { person: 'New Manual Label', rating: 3 })
  await api('PUT', '/api/persons', { persons: ['New Manual Label'] })
  const expected = json(f.state.getState())
  for (const id of ['alice', 'high']) expected.faceClusters[id] = before.faceClusters[id]
  for (const id of ['high-a', 'high-inactive']) expected.faces[id] = before.faces[id]
  assert.equal((await onlyHistory(api)).canUndo, true)
  await api('POST', `${HISTORY}/${record.id}/undo`, {})
  assert.deepEqual(json(f.state.getState()), expected)
  f.state.reload()
  assert.deepEqual(json(f.state.getState()), expected)
})

test('undoing a later overlapping merge unlocks the earlier operation again', async t => {
  const { f, api } = await cleanupFixture(t)
  const before = json(f.state.getState())
  await commitPreview(api, 'POST', MERGE, mergeBody)
  const first = await onlyHistory(api)
  const afterFirst = json(f.state.getState())
  await commitPreview(api, 'POST', MERGE, { sourceId: 'alice', targetId: 'multi' })
  const records = (await api('GET', HISTORY)).records
  assert.equal(records.length, 2)
  const second = records.find(record => record.id !== first.id)
  assert.equal(second.canUndo, true)
  await assertUndoConflict(f, api, first.id)
  await api('POST', `${HISTORY}/${second.id}/undo`, {})
  assert.deepEqual(json(f.state.getState()), afterFirst)
  assert.equal((await api('GET', HISTORY)).records.find(record => record.id === first.id).canUndo, true)
  await api('POST', `${HISTORY}/${first.id}/undo`, {})
  assert.deepEqual(json(f.state.getState()), before)
})

for (const [label, method, route, body] of [
  ['explicit', 'POST', MERGE, mergeBody],
  ['orphan batch', 'POST', ORPHAN_MERGE, { pairs: [{ orphanId: 'high', targetId: 'alice' }, { orphanId: 'nameband', targetId: 'alice' }] }],
  ['name', 'PUT', NAME_MERGE, nameBody],
]) {
  test(`${label} merge rolls back database and memory when history INSERT fails`, async t => {
    const { f, api } = await cleanupFixture(t)
    const preview = await api(method, `${route}/preview`, body)
    f.state.exec("CREATE TRIGGER fail_merge_history_insert BEFORE INSERT ON face_merge_history BEGIN SELECT RAISE(ABORT, 'fixture history insert failure'); END")
    const before = storedState(f)
    // Unhandled SQLite failures use Express's 500 response, not the API envelope.
    const failed = await f.request(method, route, { ...body, previewToken: preview.token })
    assert.equal(failed.status, 500)
    assert.deepEqual(storedState(f), before, 'faces, clusters, metadata, registry and history all roll back')
    f.state.exec('DROP TRIGGER fail_merge_history_insert')
    // A failed transaction cannot consume confirmation or contaminate memory.
    await api(method, route, { ...body, previewToken: preview.token })
    assert.equal((await onlyHistory(api)).canUndo, true)
  })
}

test('undo rolls back every write when updating the history row fails', async t => {
  const { f, api } = await cleanupFixture(t)
  const original = json(f.state.getState())
  await commitPreview(api, 'PUT', NAME_MERGE, nameBody)
  const record = await onlyHistory(api)
  f.state.exec("CREATE TRIGGER fail_merge_history_undo BEFORE UPDATE ON face_merge_history BEGIN SELECT RAISE(ABORT, 'fixture history undo failure'); END")
  const before = storedState(f)
  const failed = await f.request('POST', `${HISTORY}/${record.id}/undo`, {})
  assert.equal(failed.status, 500)
  assert.deepEqual(storedState(f), before)
  assert.equal((await onlyHistory(api)).canUndo, true)
  f.state.exec('DROP TRIGGER fail_merge_history_undo')
  await api('POST', `${HISTORY}/${record.id}/undo`, {})
  assert.deepEqual(json(f.state.getState()), original)
  f.state.reload()
  assert.deepEqual(json(f.state.getState()), original)
})

test('history validates offsets and unknown IDs without writes', async t => {
  const { f, api } = await cleanupFixture(t)
  const before = storedState(f)
  const count = writes(f)
  for (const offset of ['-1', '1.5', 'NaN', 'Infinity', 'nope', '9007199254740992']) {
    await api('GET', `${HISTORY}?offset=${offset}`, undefined, 400)
  }
  for (const id of ['no-such-history', '00000000-0000-0000-0000-000000000000', "quote'--"]) {
    await api('POST', `${HISTORY}/${encodeURIComponent(id)}/undo`, {}, 404)
  }
  assert.deepEqual(await api('GET', `${HISTORY}?offset=0`), { records: [], hasMore: false })
  assert.deepEqual(await api('GET', `${HISTORY}?offset=100`), { records: [], hasMore: false })
  assert.deepEqual(storedState(f), before)
  assert.equal(writes(f), count)
})

test('history pages newest-first in groups of twenty, including tied timestamps and undone operations', async t => {
  const { f, api } = await cleanupFixture(t)
  const ids = []
  for (let i = 0; i < 21; i++) {
    await commitPreview(api, 'POST', MERGE, mergeBody)
    const record = (await api('GET', HISTORY)).records[0]
    assert.equal(record.canUndo, true)
    ids.push(record.id)
    await api('POST', `${HISTORY}/${record.id}/undo`, {})
  }
  assert.equal(new Set(ids).size, 21)
  // Deterministically exercise the tie breaker, without sleeps or wall-clock assumptions.
  f.state.exec('UPDATE face_merge_history SET created_at = ?', 1000)
  const before = storedState(f)
  const count = writes(f)
  const page1 = await api('GET', `${HISTORY}?offset=0`)
  const page2 = await api('GET', `${HISTORY}?offset=20`)
  assert.equal(page1.records.length, 20)
  assert.equal(page1.hasMore, true)
  assert.equal(page2.records.length, 1)
  assert.equal(page2.hasMore, false)
  assert.deepEqual([...page1.records, ...page2.records].map(record => record.id), [...ids].reverse())
  assert.ok([...page1.records, ...page2.records].every(record => !record.canUndo && record.undoneAt !== null))
  assert.deepEqual(await api('GET', `${HISTORY}?offset=21`), { records: [], hasMore: false })
  assert.deepEqual(storedState(f), before)
  assert.equal(writes(f), count)
})

test('permanent cleanup removes affected merge snapshots from the database and backups', async t => {
  const { f, api, byName, library } = await cleanupFixture(t)
  await commitPreview(api, 'POST', MERGE, mergeBody)
  const removed = await onlyHistory(api)
  await commitPreview(api, 'POST', MERGE, { sourceId: 'anchoredfrag', targetId: 'unmatched' })
  const kept = (await api('GET', HISTORY)).records.find(record => record.id !== removed.id)
  await deleteFace(api, 'high-a')
  f.state.backupDatabaseFile()
  const backups = f.state.listDbBackups()
  assert.ok(backups.length > 0)
  fs.unlinkSync(path.join(library, 'plain.mp4'))
  const preview = await api('POST', '/api/library/orphans/cleanup/preview', { ids: [byName['plain.mp4']] })
  const result = await api('POST', '/api/library/orphans/cleanup',
    { ids: [byName['plain.mp4']], previewToken: preview.previewToken })
  assert.equal(result.cleaned, 1)
  assert.equal(result.backupsScrubbed, backups.length)
  assert.deepEqual((await api('GET', HISTORY)).records.map(record => record.id), [kept.id])
  await api('POST', `${HISTORY}/${removed.id}/undo`, {}, 404)
  const Database = projectRequire('better-sqlite3')
  for (const name of backups) {
    const backup = new Database(path.join(f.state.DATA_DIR, name), { readonly: true })
    try {
      assert.deepEqual(backup.prepare('SELECT id FROM face_merge_history WHERE id = ?').all(removed.id), [])
    } finally { backup.close() }
  }
})

test('an import-style seed keeps merge history; a conflicting seed blocks undo', async t => {
  const { f, api, restart } = await cleanupFixture(t)
  await commitPreview(api, 'POST', MERGE, mergeBody)
  const record = await onlyHistory(api)

  // A payload without a `datasets` section predates merge history, so the
  // import must leave that table alone instead of deleting records it never
  // carried — the old behavior is what made export → import destroy undo.
  f.state.setState(json(f.state.getState()))
  const kept = await onlyHistory(api)
  assert.equal(kept.id, record.id, 'the undo record survives an older-style import')
  assert.equal(kept.conflict, null)
  await restart()
  assert.equal((await api('GET', HISTORY)).records.length, 1,
    'the undo history survives the import and a restart')

  // A seed that changed the merged identities makes the record stale: the
  // conflict guard refuses the undo instead of resurrecting pre-import labels.
  const tampered = json(f.state.getState())
  tampered.faceClusters.alice.name = 'Renamed after import'
  f.state.setState(tampered)
  const stale = await onlyHistory(api)
  assert.ok(stale.conflict, 'a changed cluster must flag the record as conflicting')
  const before = storedState(f)
  await api('POST', `${HISTORY}/${record.id}/undo`, {}, 409)
  assert.deepEqual(storedState(f), before)
})

test('cross-origin requests cannot preview, commit or undo merges', async t => {
  const { f, api } = await cleanupFixture(t)
  const preview = await api('POST', `${MERGE}/preview`, mergeBody)
  const headers = { Origin: 'https://untrusted.example' }
  const before = storedState(f)
  const count = writes(f)
  for (const [method, route, body] of [
    ['POST', `${MERGE}/preview`, mergeBody],
    ['POST', MERGE, { ...mergeBody, previewToken: preview.token }],
    ['POST', `${ORPHAN_MERGE}/preview`, { pairs: [{ orphanId: 'high', targetId: 'alice' }] }],
    ['PUT', `${NAME_MERGE}/preview`, nameBody],
  ]) {
    const response = await f.request(method, route, body, headers)
    assert.equal(response.status, 403)
    assert.equal(response.body.success, false)
  }
  assert.deepEqual(storedState(f), before)
  assert.equal(writes(f), count)
  await api('POST', MERGE, { ...mergeBody, previewToken: preview.token })
  const record = await onlyHistory(api)
  const merged = storedState(f)
  const response = await f.request('POST', `${HISTORY}/${record.id}/undo`, {}, headers)
  assert.equal(response.status, 403)
  assert.deepEqual(storedState(f), merged)
})
