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
  const isolatedProcess = Object.create(process, {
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
  return { f, api, byName }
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
  const outcome = await api('POST', '/api/faces/orphan-cleanup/merge', {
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
  const outcome = await api('POST', '/api/faces/orphan-cleanup/purge', {
    clusterIds: ['unmatched', 'review', 'alice', 'anchoredfrag'],
  })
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
  await api('POST', '/api/face-clusters/merge', { sourceId: 'high', targetId: 'alice' })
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
  await api('POST', '/api/face-clusters/merge', { sourceId: 'legacy-2', targetId: 'legacy-1' })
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
  const result = await api('PUT', '/api/face-clusters/split/apply-name', {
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
