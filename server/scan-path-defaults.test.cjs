'use strict'

// Scan-path default metadata templates: storage, validation, seeding of new
// videos, and the explicit fill-blanks application onto existing ones. Also
// covers the title/year meta keys the editor and smart-recognition dialog
// write, which the writable-key whitelist has to accept.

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

function makeTempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function seedFolder(f, library, names) {
  for (const name of names) fs.writeFileSync(path.join(library, name), 'not a video')
  const videos = (await f.request('GET', '/api/videos')).body.data.videos
  return Object.fromEntries(videos.map(video => [video.name, video]))
}

async function withLibrary(t, prefix, fileNames) {
  const tempRoot = makeTempRoot(prefix)
  const library = path.join(tempRoot, 'lib')
  fs.mkdirSync(library, { recursive: true })
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces: {}, faceClusters: {}, faceSuppressed: {},
    watchState: {}, collections: [],
  })
  const byName = await seedFolder(f, library, fileNames)
  return { f, library, tempRoot, byName }
}

async function api(f, method, route, body) {
  const response = await f.request(method, route, body)
  assert.ok(response.status < 400, `${method} ${route} failed: ${JSON.stringify(response.body)}`)
  return response.body.data
}

// --- title / year are writable metadata again (the editor and smart
// recognition write them through both the single and batch endpoints) ---

test('title and year round-trip through the single and batch meta endpoints', async t => {
  const { f, byName } = await withLibrary(t, 'vv-meta-titleyear-', ['movie.mp4'])
  const id = byName['movie.mp4'].id

  const saved = await api(f, 'PUT', `/api/videos/${id}/meta`, { title: 'Nice Movie', year: 2024 })
  assert.equal(saved.title, 'Nice Movie')
  assert.equal(saved.year, 2024)

  // The videos list projects the same values back out.
  let videos = (await f.request('GET', '/api/videos')).body.data.videos
  assert.equal(videos.find(v => v.id === id).meta.year, 2024)

  // null clears both fields (the editor sends null for "cleared").
  const cleared = await api(f, 'PUT', `/api/videos/${id}/meta`, { title: null, year: null })
  assert.equal(cleared.title, null)
  assert.equal(cleared.year, null)

  // The smart-recognition batch path writes the same keys.
  await api(f, 'POST', '/api/videos/batch-meta', { updates: { [id]: { title: 'Parsed Title', year: 1999 } } })
  videos = (await f.request('GET', '/api/videos')).body.data.videos
  const meta = videos.find(v => v.id === id).meta
  assert.equal(meta.title, 'Parsed Title')
  assert.equal(meta.year, 1999)

  // Out-of-range years and unknown keys stay rejected.
  assert.equal((await f.request('PUT', `/api/videos/${id}/meta`, { year: 1899 })).status, 400)
  assert.equal((await f.request('PUT', `/api/videos/${id}/meta`, { nonsense: 1 })).status, 400)
})

// --- Template storage and validation ---

test('scan-path defaults save, reload and clear, with validation', async t => {
  const tempRoot = makeTempRoot('vv-scan-defaults-')
  const library = path.join(tempRoot, 'lib')
  fs.mkdirSync(library, { recursive: true })
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces: {}, faceClusters: {}, faceSuppressed: {},
    watchState: {}, collections: [],
  })
  await api(f, 'GET', '/api/videos')

  await api(f, 'PUT', '/api/scan-paths/defaults', {
    path: library, defaults: { country: 'Japan', scene: 'Beach', year: 2020, rating: 3 },
  })
  let map = await api(f, 'GET', '/api/scan-paths/defaults')
  assert.deepEqual(map[library], { country: 'Japan', scene: 'Beach', year: 2020, rating: 3 })

  // The template survives a server restart.
  await f.stop()
  const f2 = await startServer(tempRoot)
  map = await api(f2, 'GET', '/api/scan-paths/defaults')
  assert.deepEqual(map[library], { country: 'Japan', scene: 'Beach', year: 2020, rating: 3 })

  // Unknown paths and unknown fields are rejected; null clears.
  assert.equal((await f2.request('PUT', '/api/scan-paths/defaults', {
    path: path.join(tempRoot, 'nope'), defaults: { country: 'Japan' },
  })).status, 404)
  assert.equal((await f2.request('PUT', '/api/scan-paths/defaults', {
    path: library, defaults: { person: 'Someone' },
  })).status, 400)
  await api(f2, 'PUT', '/api/scan-paths/defaults', { path: library, defaults: null })
  map = await api(f2, 'GET', '/api/scan-paths/defaults')
  assert.equal(map[library], undefined)
  await f2.stop()
})

// --- New videos pick the template up at scan time ---

test('new videos inherit the folder template; filename years win over the template year', async t => {
  const { f, library } = await withLibrary(t, 'vv-scan-seed-', ['plain.mp4'])

  await api(f, 'PUT', '/api/scan-paths/defaults', {
    path: library, defaults: { country: 'Japan', scene: 'Beach', year: 2020, rating: 3 },
  })

  // A file dropped after the template was configured picks everything up; the
  // filename year (2024) outranks the template year (2020).
  fs.writeFileSync(path.join(library, 'premiere.2024.x264.mp4'), 'not a video')
  const videos = (await f.request('GET', '/api/videos')).body.data.videos
  const seeded = videos.find(v => v.name === 'premiere.2024.x264.mp4').meta
  assert.equal(seeded.country, 'Japan')
  assert.equal(seeded.scene, 'Beach')
  assert.equal(seeded.rating, 3)
  assert.equal(seeded.ratingSource, 'folder', 'a template-filled rating is marked as folder-sourced')
  assert.equal(seeded.year, 2024, 'the filename year beats the template year')

  // Videos that already have a metadata row (edited or probed) are never
  // touched by seeding: their values are curated, and the explicit apply
  // endpoint owns backfilling.
  const plainId = videos.find(v => v.name === 'plain.mp4').id
  await api(f, 'PUT', `/api/videos/${plainId}/meta`, { country: 'Italy' })
  await api(f, 'PUT', '/api/scan-paths/defaults', {
    path: library, defaults: { country: 'Japan', scene: 'Beach', year: 2020, rating: 3 },
  })
  const data = JSON.parse(JSON.stringify(f.state.getState()))
  assert.equal(data.videoMeta[plainId].country, 'Italy')
})

test('without any template, a filename year still seeds; nothing is written for year-less files', async t => {
  const { f } = await withLibrary(t, 'vv-scan-year-', ['clip-noyear.mp4'])

  // The year-less fixture produced no metadata row at all.
  let data = JSON.parse(JSON.stringify(f.state.getState()))
  assert.deepEqual(Object.keys(data.videoMeta), [])

  fs.writeFileSync(path.join(path.join(data.scanPaths[0], 'summer-2019-cut.mp4')), 'not a video')
  await f.request('GET', '/api/videos')
  data = JSON.parse(JSON.stringify(f.state.getState()))
  const ids = Object.keys(data.videoMeta)
  assert.equal(ids.length, 1, 'only the year-bearing file got a row')
  assert.equal(data.videoMeta[ids[0]].year, 2019)
})

// --- The explicit apply: fill blanks across the whole folder ---

test('apply-defaults fills blanks only and never overwrites set values', async t => {
  const { f, library, byName } = await withLibrary(t, 'vv-scan-apply-', [
    'blank.mp4', 'filled.mp4', 'rated.mp4', 'release.2018.mp4',
  ])

  await api(f, 'PUT', `/api/videos/${byName['filled.mp4'].id}/meta`, { country: 'Italy', year: 2001 })
  await api(f, 'PUT', `/api/videos/${byName['rated.mp4'].id}/meta`, { rating: 5 })

  await api(f, 'PUT', '/api/scan-paths/defaults', {
    path: library, defaults: { country: 'Japan', scene: 'Beach', year: 2020, rating: 3 },
  })
  const result = await api(f, 'POST', '/api/scan-paths/apply-defaults', { path: library })

  // blank.mp4 gets everything; release.2018.mp4 was already seeded with its
  // filename year by the videos list (seeding runs first), so it only gains
  // country/scene/rating here; filled keeps country+year but gains scene+rating;
  // rated keeps its 5 stars but gains country/scene/year. Rating counts 4
  // fills, not 3: rated.mp4's hand-set stars live in the profile layer now, so
  // the shared base rating is blank and the template fills it (the effective
  // rating below still shows the member's 5).
  assert.equal(result.updated, 4)
  assert.equal(result.fields.country, 3)
  assert.equal(result.fields.scene, 4)
  assert.equal(result.fields.year, 2)
  assert.equal(result.fields.rating, 4)

  const videos = (await f.request('GET', '/api/videos')).body.data.videos
  const meta = Object.fromEntries(videos.map(v => [v.name, v.meta]))
  assert.deepEqual(
    [meta['blank.mp4'].country, meta['blank.mp4'].scene, meta['blank.mp4'].year, meta['blank.mp4'].rating],
    ['Japan', 'Beach', 2020, 3])
  assert.equal(meta['release.2018.mp4'].year, 2018, 'filename year wins over the template')
  assert.equal(meta['filled.mp4'].country, 'Italy')
  assert.equal(meta['filled.mp4'].year, 2001)
  assert.equal(meta['filled.mp4'].scene, 'Beach')
  assert.equal(meta['filled.mp4'].rating, 3)
  assert.equal(meta['filled.mp4'].ratingSource, 'folder', 'the applied template rating is folder-sourced')
  assert.equal(meta['rated.mp4'].rating, 5)
  assert.equal(meta['rated.mp4'].ratingSource, 'user', 'a hand-set rating keeps its user source through the apply')
  assert.equal(meta['rated.mp4'].country, 'Japan')

  // Applying again is a no-op: every blank is filled now.
  const again = await api(f, 'POST', '/api/scan-paths/apply-defaults', { path: library })
  assert.equal(again.updated, 0)

  assert.equal((await f.request('POST', '/api/scan-paths/apply-defaults', {
    path: path.join(library, 'missing'),
  })).status, 404)
})

test('apply-defaults without a template is a pure filename-year backfill', async t => {
  // The year-less file alone: old-1999.mp4 would already be seeded with 1999
  // by the videos list, so a fresh no-scan start keeps the apply endpoint as
  // the only thing that touches it.
  const { f, library } = await withLibrary(t, 'vv-scan-yearfill-', ['noplue.mp4'])
  fs.writeFileSync(path.join(library, 'old-1999.mp4'), 'not a video')

  const result = await api(f, 'POST', '/api/scan-paths/apply-defaults', { path: library })
  assert.equal(result.updated, 1)
  assert.equal(result.fields.year, 1)

  const videos = (await f.request('GET', '/api/videos')).body.data.videos
  assert.equal(videos.find(v => v.name === 'old-1999.mp4').meta.year, 1999)
  assert.equal(videos.find(v => v.name === 'noplue.mp4').meta.year, undefined)
})

// --- Rating provenance: user ratings, folder defaults and the legacy split ---

test('every rating write path stamps its source; clearing removes the mark', async t => {
  const { f, byName } = await withLibrary(t, 'vv-rating-source-', ['one.mp4', 'two.mp4', 'three.mp4'])

  // Single meta write.
  const saved = await api(f, 'PUT', `/api/videos/${byName['one.mp4'].id}/meta`, { rating: 4 })
  assert.equal(saved.ratingSource, 'user')

  // Classification write (the card details dialog).
  await api(f, 'PUT', `/api/videos/${byName['two.mp4'].id}/classification`, {
    tagIds: [], meta: { rating: 2 },
  })

  // Batch write (the batch bar / apply-to-folder).
  await api(f, 'POST', '/api/videos/batch-meta', {
    updates: { [byName['three.mp4'].id]: { rating: 5 } },
  })

  // Ratings are per profile: all three writes land in the requesting member's
  // override rows (the default member here), not in the shared base meta.
  const data = JSON.parse(JSON.stringify(f.state.getState()))
  const overrideRating = (videoId) => data.profileVideoMeta[`default:${videoId}`]?.rating
  assert.equal(overrideRating(byName['one.mp4'].id), 4)
  assert.equal(overrideRating(byName['two.mp4'].id), 2)
  assert.equal(overrideRating(byName['three.mp4'].id), 5)

  // Clearing to 0 (clicking the active star) stores an explicit 0 override:
  // the effective rating reads back as unrated with no source mark, and it
  // hides whatever folder default the base carries.
  const cleared = await api(f, 'PUT', `/api/videos/${byName['one.mp4'].id}/meta`, { rating: 0 })
  assert.equal(cleared.rating, 0)
  assert.equal(cleared.ratingSource, undefined)
  assert.equal(f.state.getState().profileVideoMeta[`default:${byName['one.mp4'].id}`].rating, 0)
})

test('the one-time migration resets legacy unmarked 3-stars and keeps marked values', async t => {
  // Owns its fixture (like the restart test above): restarted servers are
  // stopped inline so the single teardown hook only ever sees closed handles.
  const tempRoot = makeTempRoot('vv-rating-migrate-')
  const library = path.join(tempRoot, 'lib')
  fs.mkdirSync(library, { recursive: true })
  for (const name of ['legacy3.mp4', 'folder3.mp4', 'user4.mp4']) {
    fs.writeFileSync(path.join(library, name), 'not a video')
  }
  const f = await startServer(tempRoot)
  t.after(async () => {
    await f.stop()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })
  f.state.setState({
    tags: [], videoTags: {}, videoMeta: {}, countries: [], scenes: [], persons: [],
    scanPaths: [library], faceProcessed: {}, faces: {}, faceClusters: {}, faceSuppressed: {},
    watchState: {}, collections: [],
  })
  const listing = (await f.request('GET', '/api/videos')).body.data
  const byName = Object.fromEntries(listing.videos.map(video => [video.name, video]))
  assert.equal(listing.videos.length, 3, 'the three fixtures are scanned')

  // Plant the pre-split shapes directly: seedState persists raw rows without
  // the write-path stamping.
  const legacy = byName['legacy3.mp4'].id
  const folder = byName['folder3.mp4'].id
  const user = byName['user4.mp4'].id
  f.state.setState({
    tags: [], videoTags: {},
    videoMeta: {
      [legacy]: { rating: 3, country: '', scene: '', person: '' },
      [folder]: { rating: 3, ratingSource: 'folder', country: '', scene: '', person: '' },
      [user]: { rating: 4, ratingSource: 'user', country: '', scene: '', person: '' },
    },
    countries: [], scenes: [], persons: [], scanPaths: [library],
    faceProcessed: {}, faces: {}, faceClusters: {}, faceSuppressed: {},
    watchState: {}, collections: [],
  })

  // A pre-split database never carried the marker. seedState replaces the data
  // like an import, and an import now preserves engine settings (including this
  // marker), so drop it explicitly to model that legacy shape.
  f.state.exec("DELETE FROM settings WHERE key = 'ratingProvenanceMigrated'")

  // `current` always tracks the live server so a failed assertion still
  // closes the last open database before the teardown removes the temp dir.
  let current = f
  try {
    const restart = async () => {
      await current.stop()
      current = await startServer(tempRoot)
      return current
    }

    const f2 = await restart()
    let data = JSON.parse(JSON.stringify(f2.state.getState()))
    assert.equal(data.videoMeta[legacy].rating, 0, 'a legacy unmarked 3-star falls back to unrated')
    assert.equal(data.videoMeta[legacy].ratingSource, undefined)
    assert.equal(data.videoMeta[folder].rating, 3, 'a folder-marked 3-star keeps its value')
    assert.equal(data.videoMeta[folder].ratingSource, 'folder')
    // This fixture seeds into an already-v4 database (setState, like an
    // import), so the schema-level split does not re-run: the hand-set rating
    // keeps its base row and stays fully functional as the default member's
    // rating. A real v3→v4 upgrade splits those rows — covered by the
    // schema-migration test.
    assert.equal(data.videoMeta[user].rating, 4, 'a hand-set rating keeps its value')
    assert.equal(data.videoMeta[user].ratingSource, 'user')

    // The settings marker proves the migration will not run again.
    const marker = f2.state.select('SELECT value FROM settings WHERE key = ?', 'ratingProvenanceMigrated')
    assert.equal(marker.length, 1)

    // A second restart leaves everything where the first pass put it.
    const f3 = await restart()
    data = JSON.parse(JSON.stringify(f3.state.getState()))
    assert.equal(data.videoMeta[legacy].rating, 0)
    assert.equal(data.videoMeta[folder].rating, 3)
    assert.equal(data.videoMeta[user].rating, 4)
    await f3.stop()
  } finally {
    // Every stop() is idempotent; this only really acts for the server that
    // was live when an assertion threw.
    await current.stop()
  }
})
