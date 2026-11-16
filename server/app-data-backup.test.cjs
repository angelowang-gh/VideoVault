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

// Backup names carry a dash-separated timestamp because ':' is illegal in
// Windows filenames; the rotation filter must match exactly that shape.
const BACKUP_NAME = /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

function backupFiles(dataDir) {
  return fs.readdirSync(dataDir).filter(name => BACKUP_NAME.test(name)).sort()
}

async function startServer(tempRoot) {
  let capturedApp
  const writes = []
  const remotes = new Map()
  let requestNumber = 0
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
  // The shim lets fixtures spoof req.socket.remoteAddress (non-local guard tests)
  // via a one-shot header, mirroring how a LAN client would reach the endpoints.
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
  const port = server.address().port
  return {
    writes,
    port,
    state: module.exports.__test,
    resetIO() { writes.length = 0 },
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { body, rawBody, headers = {}, remoteAddress } = {}) {
      return new Promise((resolve, reject) => {
        const payload = rawBody === undefined ? (body === undefined ? undefined : JSON.stringify(body)) : rawBody
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port, path: route, method, agent: false,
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
            resolve({ status: res.statusCode, headers: res.headers, text, body })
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-app-data-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videoPath = path.join(library, 'clip.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(1024, 1))
  const { execFileSync } = require('node:child_process')
  // Mirrors the server's generateVideoId: the fixture must derive real ids from real paths.
  let hash = 0
  for (let i = 0; i < videoPath.length; i++) {
    hash = ((hash << 5) - hash) + videoPath.charCodeAt(i)
    hash = hash & hash
  }
  const id = 'v_' + Math.abs(hash).toString(36)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, { body })
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  const exportData = async () => {
    const response = await server.request('GET', '/api/app-data/export')
    assert.equal(response.status, 200, `export: ${response.text}`)
    return response.body
  }
  server = await startServer(root)
  const f = {
    root, id, api, exportData, videoPath, library, server,
    dataDir: path.join(root, 'data'),
    async restart() {
      await server.stop()
      server = await startServer(root)
      f.server = server
    },
  }
  await api('POST', '/api/scan-paths', { path: library })
  return f
}

function minimalPayload(extra = {}) {
  return {
    tags: [{ id: 't1', name: 'Bare', color: 'blue' }],
    videoTags: {},
    videoMeta: {},
    scanPaths: [],
    ...extra,
  }
}

test('export serves the in-memory state as a local download and never writes', async t => {
  const f = await fixture(t)
  const dataDirBefore = fs.readdirSync(f.dataDir).sort()

  const response = await f.server.request('GET', '/api/app-data/export')
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
  assert.match(response.headers['content-disposition'],
    /^attachment; filename="app-data-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.json"$/)
  assert.ok(response.body.scanPaths.includes(f.library))
  assert.deepEqual(f.server.writes, [], 'export must not write any JSON-era files')
  assert.deepEqual(fs.readdirSync(f.dataDir).sort(), dataDirBefore, 'export must not create backups')

  // Export reads live state, so later mutations are always reflected.
  await f.api('POST', '/api/tags', { name: 'Fresh' })
  const body = await f.exportData()
  assert.ok(body.tags.some(tag => tag.name === 'Fresh'))
})

test('export on a cold install serves defaults and creates only the database', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-app-data-cold-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const server = await startServer(root)
  try {
    const response = await server.request('GET', '/api/app-data/export')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.tags.map(tag => tag.name),
      ['Favorite', 'Watch Later', 'Tutorial', 'Music', 'Movie'])
    assert.deepEqual(response.body.scanPaths, [])
    assert.deepEqual(
      fs.readdirSync(path.join(root, 'data')).filter(name => !name.startsWith('videovault.db')
        && !['thumbnails', 'faces', 'shots'].includes(name)),
      [], 'a read-only export must not write JSON-era files or backups')
  } finally {
    await server.stop()
  }
})

test('export and import reject non-local clients without touching disk', async t => {
  const f = await fixture(t)
  const valid = minimalPayload()
  const backupsBefore = backupFiles(f.dataDir)

  for (const remoteAddress of ['192.0.2.15', '::ffff:192.0.2.15', '2001:db8::15']) {
    const rejected = await f.server.request('GET', '/api/app-data/export', { remoteAddress })
    assert.equal(rejected.status, 403, `export from ${remoteAddress}`)
    assert.deepEqual(rejected.body, { success: false, error: 'Data export is only available to local clients' })

    const rejectedImport = await f.server.request('POST', '/api/app-data/import', { body: valid, remoteAddress })
    assert.equal(rejectedImport.status, 403, `import from ${remoteAddress}`)
    assert.deepEqual(rejectedImport.body, { success: false, error: 'Data import is only available to local clients' })
  }

  // A local address with a cross-origin browser header is still refused.
  const evilOrigins = ['https://attacker.example', 'http://127.0.0.1.attacker.example',
    'http://localhost@attacker.example', 'null', 'not a URL', 'file://localhost']
  for (const origin of evilOrigins) {
    const rejected = await f.server.request('GET', '/api/app-data/export', { headers: { Origin: origin } })
    assert.equal(rejected.status, 403, `export with Origin ${origin}`)
    const rejectedImport = await f.server.request('POST', '/api/app-data/import',
      { body: valid, headers: { Origin: origin } })
    assert.equal(rejectedImport.status, 403, `import with Origin ${origin}`)
  }

  assert.deepEqual(backupFiles(f.dataDir), backupsBefore, 'rejected control requests must not create backups')

  // The dev-server origin stays accepted.
  const allowed = await f.server.request('GET', '/api/app-data/export',
    { headers: { Origin: 'http://localhost:5173' } })
  assert.equal(allowed.status, 200)
})

test('import requires a JSON content type', async t => {
  const f = await fixture(t)
  const before = await f.exportData()

  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', '']) {
    const response = await f.server.request('POST', '/api/app-data/import',
      { rawBody: JSON.stringify(minimalPayload()), headers: { 'Content-Type': contentType } })
    assert.equal(response.status, 415, `content type ${contentType || '(empty)'}`)
    assert.deepEqual(response.body, { success: false, error: 'A JSON file is required' })
  }

  assert.deepEqual(await f.exportData(), before, 'rejected content types must not change stored data')
})

test('import validation rejects malformed payloads and leaves stored data unchanged', async t => {
  const f = await fixture(t)
  const before = await f.exportData()
  const backupsBefore = backupFiles(f.dataDir)

  // body-parser's default strict mode rejects JSON scalars and broken syntax
  // with its own 400 before route validation ever runs. Those failures must
  // still answer with the API envelope, not Express's HTML error page.
  for (const rawBody of ['null', '"text"', '{broken']) {
    const response = await f.server.request('POST', '/api/app-data/import', { rawBody })
    assert.equal(response.status, 400, `payload ${rawBody}`)
    assert.deepEqual(response.body, { success: false, error: 'Request body is not valid JSON' },
      'parser rejections use the JSON error envelope')
  }

  const cases = [
    [JSON.stringify([]), 'The import must be a JSON object'],
    [JSON.stringify({ videoTags: {}, videoMeta: {}, scanPaths: [] }), 'Missing tags array'],
    [JSON.stringify({ tags: 'x', videoTags: {}, videoMeta: {}, scanPaths: [] }), 'Missing tags array'],
    [JSON.stringify({ tags: ['x'], videoTags: {}, videoMeta: {}, scanPaths: [] }), 'tags entries need string id and name'],
    [JSON.stringify({ tags: [{ id: 1, name: 'x' }], videoTags: {}, videoMeta: {}, scanPaths: [] }), 'tags entries need string id and name'],
    [JSON.stringify({ tags: [{ id: 'a' }], videoTags: {}, videoMeta: {}, scanPaths: [] }), 'tags entries need string id and name'],
    [JSON.stringify({ tags: [], videoMeta: {}, scanPaths: [] }), 'Missing videoTags object'],
    [JSON.stringify({ tags: [], videoTags: {}, scanPaths: [] }), 'Missing videoMeta object'],
    [JSON.stringify({ tags: [], videoTags: {}, videoMeta: [], scanPaths: [] }), 'Missing videoMeta object'],
    [JSON.stringify({ tags: [], videoTags: {}, videoMeta: {}, scanPaths: 'x' }), 'scanPaths must be an array of strings'],
    [JSON.stringify({ tags: [], videoTags: {}, videoMeta: {}, scanPaths: ['ok', 42] }), 'scanPaths must be an array of strings'],
  ]
  for (const [rawBody, expectedError] of cases) {
    const response = await f.server.request('POST', '/api/app-data/import', { rawBody })
    assert.equal(response.status, 400, `payload ${rawBody.slice(0, 60)}`)
    assert.deepEqual(response.body, { success: false, error: expectedError })
  }

  // A body above the default 2mb json limit must still reach validation: the
  // dedicated 32mb parser exists so large real backups are importable.
  const oversized = JSON.stringify({ ...minimalPayload(), scanPaths: [42], padding: 'x'.repeat(2.5 * 1024 * 1024) })
  const oversizedResponse = await f.server.request('POST', '/api/app-data/import', { rawBody: oversized })
  assert.equal(oversizedResponse.status, 400, 'large bodies must be parsed, not rejected as 413')
  assert.deepEqual(oversizedResponse.body, { success: false, error: 'scanPaths must be an array of strings' })

  assert.deepEqual(backupFiles(f.dataDir), backupsBefore, 'rejected imports must not create backups')
  assert.deepEqual(await f.exportData(), before, 'rejected imports must not change stored data')
})

test('import drops malformed entry-level rows instead of aborting the restore', async t => {
  const f = await fixture(t)
  const payload = minimalPayload({
    scanPaths: [f.library],
    videoTags: { [f.id]: [42, 't1'] },
    videoMeta: { [f.id]: { rating: 'high', country: 5 } },
    faces: {
      broken: null,
      missing_id: { videoId: f.id, clusterId: 'c1', descriptor: [0.1], createdAt: 1 },
      ok: { id: 'face_ok', videoId: f.id, clusterId: 'c_ok', descriptor: [0.1, 0.2], createdAt: 1 },
    },
    faceClusters: {
      broken: { id: 'c_broken', name: 'X' },
      ok: { id: 'c_ok', name: 'Alice', centroid: [0.1], faceIds: ['face_ok'], createdAt: 1 },
    },
    faceSuppressed: {
      broken: { id: 's1', descriptor: 'nope' },
      ok: { id: 's_ok', videoId: f.id, descriptor: [0.3], createdAt: 1 },
    },
    watchState: {
      broken: { position: 'x', duration: 600, watched: false, lastPlayedAt: 1 },
      [f.id]: { position: 10, duration: 600, watched: false, lastPlayedAt: 1 },
    },
  })

  const result = await f.api('POST', '/api/app-data/import', payload)
  assert.equal(result.counts.faces, 1, 'only the well-formed face is persisted')

  // Entry loss is reported back, never silent: the caller can tell a partially
  // corrupt file from a clean restore and reach for the pre-import snapshot.
  assert.ok(result.dropped, 'the response carries a drop report')
  assert.ok(result.dropped.total >= 6, `expected several dropped rows, got ${result.dropped.total}`)
  for (const section of ['videoMeta', 'faces', 'faceClusters', 'faceSuppressed', 'watchState', 'videoTags']) {
    assert.ok(result.dropped.bySection[section] >= 1, `${section} drops are reported`)
  }
  assert.ok(result.dropped.details.some(row => row.section === 'videoMeta'), 'details name the section')
  assert.match(result.backup, BACKUP_NAME, 'the pre-import snapshot is named in the response')
  assert.equal(result.warning, null, 'a clean watcher resync has no warning')

  const exported = await f.exportData()
  assert.deepEqual(Object.keys(exported.faces), ['face_ok'])
  assert.deepEqual(Object.keys(exported.faceClusters), ['c_ok'])
  assert.deepEqual(Object.keys(exported.faceSuppressed), ['s_ok'])
  assert.deepEqual(exported.watchState[`default:${f.id}`].position, 10)
  assert.equal(exported.watchState.broken, undefined)
  assert.equal(exported.videoMeta[f.id], undefined,
    'a row with a malformed rating is rejected, never silently coerced to 0')
  assert.deepEqual(exported.videoTags[f.id], ['t1'], 'non-string tag ids are dropped')
})

test('import removes dangling face references instead of leaving them to crash a merge', async t => {
  const f = await fixture(t)
  const payload = minimalPayload({
    scanPaths: [f.library],
    faces: {
      // A face whose cluster was dropped (or never exported) must not survive.
      orphan: { id: 'face_orphan', videoId: f.id, clusterId: 'c_missing', descriptor: [0.1], createdAt: 1 },
      kept: { id: 'face_kept', videoId: f.id, clusterId: 'c_keep', descriptor: [0.2], createdAt: 1 },
    },
    faceClusters: {
      // faceIds lists one real and one missing face; the missing one is pruned.
      keep: { id: 'c_keep', name: 'Bob', centroid: [0.2], faceIds: ['face_kept', 'face_gone'], createdAt: 1 },
    },
  })

  const result = await f.api('POST', '/api/app-data/import', payload)
  assert.ok(result.dropped.bySection.faces >= 1, 'the orphaned face is reported')
  assert.ok(result.dropped.bySection.faceClusters >= 1, 'the pruned cluster reference is reported')

  const exported = await f.exportData()
  assert.deepEqual(Object.keys(exported.faces), ['face_kept'])
  assert.deepEqual(exported.faceClusters.c_keep.faceIds, ['face_kept'],
    'cluster.faceIds never points at a face that was not imported')
})

test('import replaces live data, backs up the database, and survives a restart', async t => {
  const f = await fixture(t)
  await f.api('POST', '/api/tags', { name: 'Old' })
  const payload = minimalPayload({
    tags: [{ id: 't_new', name: 'New', color: 'red' }],
    videoTags: { [f.id]: ['t_new'] },
    videoMeta: { [f.id]: { rating: 4, country: 'Japan', scene: 'Travel', person: 'Other', duration: 600 } },
    countries: ['Japan', 'Other'],
    scenes: ['Travel'],
    persons: ['Alice', 'Other'],
    scanPaths: [f.library],
    faceProcessed: { [f.id]: true },
    faces: { face_1: { id: 'face_1', videoId: f.id, clusterId: 'c1', descriptor: [0.1, 0.2], createdAt: 1 } },
    faceClusters: { c1: { id: 'c1', name: 'Alice', centroid: [0.1], faceIds: ['face_1'], createdAt: 1 } },
    watchState: { [f.id]: { position: 10, duration: 600, watched: false, lastPlayedAt: 1 } },
  })

  const result = await f.api('POST', '/api/app-data/import', payload)
  assert.deepEqual(result.counts, { tags: 1, videos: 1, faces: 1, watchRecords: 1 })
  assert.match(result.backup, BACKUP_NAME)

  const exported = await f.exportData()
  assert.deepEqual(exported.tags, [{ id: 't_new', name: 'New', color: 'red' }])
  assert.deepEqual(exported.videoMeta[f.id].rating, 4)
  assert.deepEqual(exported.watchState[`default:${f.id}`].position, 10)
  assert.deepEqual(exported.countries, ['Japan', 'Other'])

  await f.restart()
  const persisted = await f.exportData()
  assert.deepEqual(persisted, exported, 'imported data must survive a restart')
})

test('importing into a fresh install succeeds without a pre-existing backup and normalizes sections', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-app-data-fresh-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const server = await startServer(root)
  try {
    const response = await server.request('POST', '/api/app-data/import', {
      body: { tags: [{ id: 't1', name: 'Bare' }], videoTags: {}, videoMeta: {}, scanPaths: [] },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.data.counts, { tags: 1, videos: 0, faces: 0, watchRecords: 0 })
    assert.match(response.body.data.backup, BACKUP_NAME,
      'the pre-import database snapshot exists even on a fresh install')

    const exported = await server.request('GET', '/api/app-data/export').then(r => r.body)
    assert.deepEqual(exported.tags, [{ id: 't1', name: 'Bare', color: 'blue' }], 'missing colors default to blue')
    assert.deepEqual(exported.countries,
      ['China', 'USA', 'Japan', 'Korea', 'UK', 'France', 'Germany', 'India', 'Thailand', 'Other'])
    assert.deepEqual(exported.scenes,
      ['Daily', 'Travel', 'Sports', 'Music', 'Tutorial', 'Gaming', 'Food', 'Nature', 'City', 'Other'])
    assert.deepEqual(exported.persons, ['Other'])
    assert.deepEqual(exported.faceProcessed, {})
    assert.deepEqual(exported.faces, {})
    assert.deepEqual(exported.faceClusters, {})
    assert.deepEqual(exported.watchState, {})
    assert.equal(backupFiles(path.join(root, 'data')).length, 1,
      'exactly the pre-import database snapshot was created')
  } finally {
    await server.stop()
  }
})

test('every backup carries a manifest of the derived caches, pruned alongside it', async t => {
  const f = await fixture(t)
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(f.dataDir, `videovault.db.bak-2020-01-0${i}-00-00-00`), 'planted')
  }
  // A thumbnail exists when the backup is taken; the manifest must record it.
  fs.writeFileSync(path.join(f.dataDir, 'thumbnails', 'v_probe.jpg'), Buffer.alloc(32, 7))

  await f.api('POST', '/api/app-data/import', minimalPayload())

  const backups = backupFiles(f.dataDir)
  const newest = backups[backups.length - 1]
  const manifestPath = path.join(f.dataDir, `${newest}.manifest.json`)
  assert.ok(fs.existsSync(manifestPath), 'the fresh backup has a manifest beside it')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(typeof manifest.createdAt === 'number')
  assert.ok(manifest.caches.thumbnails.files >= 1, 'the manifest counts cache files')
  assert.ok(typeof manifest.caches.thumbnails.bytes === 'number')

  // Rotation removes the manifests of the pruned backups too.
  for (const pruned of ['videovault.db.bak-2020-01-01-00-00-00', 'videovault.db.bak-2020-01-02-00-00-00']) {
    assert.ok(!fs.existsSync(path.join(f.dataDir, `${pruned}.manifest.json`)), 'pruned backup manifests are gone')
  }
})

test('backup rotation keeps the newest three dailies plus one weekly snapshot', async t => {
  const f = await fixture(t)
  const hours = n => n * 3600_000
  const days = n => n * 24 * 3600_000
  // Freeze the clock: the fixture writes and the assertions below run in
  // separate event-loop turns, and a second boundary between them used to
  // rename the planted files after the fact.
  const now = Date.now()
  const stampName = ageMs => `videovault.db.bak-${new Date(now - ageMs).toISOString().slice(0, 19).replace(/[:T]/g, '-')}`
  // Three recent dailies, then three weekly-tier candidates (≥7 days old).
  for (const age of [hours(2), hours(26), hours(50), days(8), days(9), days(10)]) {
    fs.writeFileSync(path.join(f.dataDir, stampName(age)), 'planted')
  }

  await f.api('POST', '/api/app-data/import', minimalPayload())

  const backups = backupFiles(f.dataDir)
  const kept = [
    stampName(hours(2)), stampName(hours(26)), stampName(days(8)),
  ]
  for (const name of kept) {
    assert.ok(backups.includes(name), `${name} survives rotation`)
  }
  // The fresh backup written by the import is the fourth survivor.
  assert.equal(backups.length, 4, 'three dailies + one weekly + the fresh backup')
  // The 50h-old daily misses the newest-3 cut and is too young for the weekly
  // tier; the older-than-weekly snapshots lose to the 8-day one.
  for (const gone of [stampName(hours(50)), stampName(days(9)), stampName(days(10))]) {
    assert.ok(!backups.includes(gone), `${gone} is pruned`)
    assert.ok(!fs.existsSync(path.join(f.dataDir, `${gone}.manifest.json`)), 'pruned manifests go too')
  }
})

test('the first persist after the backup interval snapshots the database', async t => {
  const f = await fixture(t)
  // Plant one aged-out backup so the next persist must snapshot the database.
  fs.writeFileSync(path.join(f.dataDir, 'videovault.db.bak-2020-01-01-00-00-00'), 'planted')
  // The gate is checked at most every 10 minutes of server uptime; simulate
  // time passing instead of sleeping through it.
  f.server.state.resetBackupCheckGate()

  await f.api('POST', '/api/tags', { name: 'Marker' })
  // The snapshot itself is asynchronous now (it must not block the request
  // that tripped the gate), so wait for the pass it launched.
  await f.server.state.waitForPendingAutoBackup()

  const backups = backupFiles(f.dataDir)
  assert.equal(backups.length, 2, 'the aged-out backup and the fresh snapshot remain')
  assert.equal(backups[0], 'videovault.db.bak-2020-01-01-00-00-00')
  const saved = f.server.state.getState()
  assert.ok(saved.tags.some(tag => tag.name === 'Marker'))
})

test('a legacy app-data.json is imported once and renamed aside', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-app-data-legacy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const videoPath = path.join(library, 'clip.mp4')
  fs.writeFileSync(videoPath, Buffer.alloc(16, 1))
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir)
  const legacy = {
    tags: [{ id: 't_legacy', name: 'LegacyTag', color: 'red' }],
    videoTags: {},
    videoMeta: {},
    countries: ['Japan'],
    scanPaths: [library],
    // Verdicts in the legacy JSON came from the browser face-api build. They
    // must be recorded under that engine, never as the server engine: a
    // "processed" row for the server engine would silently skip analysis.
    faceProcessed: { v_faceapi: true },
    faces: {},
    faceClusters: {},
    watchState: {},
    collections: [],
  }
  fs.writeFileSync(path.join(dataDir, 'app-data.json'), JSON.stringify(legacy))
  fs.writeFileSync(path.join(dataDir, 'library-snapshot.json'), JSON.stringify({ v_legacy: { path: videoPath, name: 'clip.mp4', size: 16 } }))

  const server = await startServer(root)
  try {
    const exported = await server.request('GET', '/api/app-data/export').then(r => r.body)
    assert.ok(exported.tags.some(tag => tag.name === 'LegacyTag'), 'legacy tags are migrated')
    assert.deepEqual(exported.scanPaths, [library], 'legacy scan paths are migrated')
    assert.deepEqual(exported.faceProcessed, {},
      'browser-engine verdicts never count as server-engine verdicts')
    assert.deepEqual(server.state.select('SELECT video_id, engine FROM face_processed'),
      [{ video_id: 'v_faceapi', engine: 'faceapi' }],
      'legacy verdicts keep their browser engine label')

    await server.request('POST', '/api/scan-paths', { path: library })
    const catalog = await server.request('GET', '/api/videos').then(r => r.body.data)
    assert.equal(catalog.videos.length, 1, 'the legacy snapshot keeps the video identified across the migration')

    assert.equal(fs.readdirSync(dataDir).filter(name => name === 'app-data.json' || name === 'library-snapshot.json').length, 0,
      'migrated legacy files are renamed aside')
    assert.equal(fs.readdirSync(dataDir).filter(name => name.includes('.imported-')).length, 2,
      'both legacy files stay inspectable')
  } finally {
    await server.stop()
  }
})

test('a corrupt legacy file with no usable backup starts from defaults and keeps the evidence', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-app-data-corrupt-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir)
  fs.writeFileSync(path.join(dataDir, 'app-data.json'), 'not json at all', 'utf8')
  fs.writeFileSync(path.join(dataDir, 'app-data.json.bak-2020-01-01-00-00-00'), '{"tags": [broken', 'utf8')

  const server = await startServer(root)
  try {
    const response = await server.request('GET', '/api/app-data/export')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.tags.map(tag => tag.name),
      ['Favorite', 'Watch Later', 'Tutorial', 'Music', 'Movie'],
      'an unusable legacy file falls back to defaults')
    assert.equal(fs.readFileSync(path.join(dataDir, 'app-data.json'), 'utf8'), 'not json at all',
      'the corrupt legacy file is kept for inspection')
  } finally {
    await server.stop()
  }
})

test('exported app data imports back to the identical state', async t => {
  const f = await fixture(t)
  await f.api('POST', '/api/tags', { name: 'Round' })
  await f.api('PUT', `/api/videos/${f.id}/watched`, { watched: true })
  const before = await f.exportData()

  const result = await f.api('POST', '/api/app-data/import', before)
  assert.deepEqual(result.counts, {
    tags: before.tags.length,
    videos: Object.keys(before.videoMeta).length,
    faces: Object.keys(before.faces).length,
    watchRecords: Object.keys(before.watchState).length,
  }, 'counts must describe the imported payload')

  const after = await f.exportData()
  assert.deepEqual(after, before, 'a full round trip must preserve every section')
})

test('import preserves engine settings it does not carry and exports them for other machines', async t => {
  const source = await fixture(t)
  source.server.state.exec(`INSERT OR REPLACE INTO settings (key, value) VALUES
    ('faceEnginePaused', 'true'),
    ('faceEngineNightOnly', 'false'),
    ('faceJoinSimilarity', '0.82'),
    ('faceThreads', '3'),
    ('metaBackfillPaused', 'true'),
    ('duplicatesPrefixMb', '4'),
    ('faceMergeExclusions', '["alice"]'),
    ('ratingProvenanceMigrated', '{"reset":3}')`)

  const payload = await source.exportData()
  assert.equal(payload.formatVersion, 4)
  assert.deepEqual(payload.engineSettings, {
    faceEnginePaused: true,
    faceEngineNightOnly: false,
    faceJoinSimilarity: 0.82,
    faceThreads: 3,
    metaBackfillPaused: true,
    duplicatesPrefixMb: 4,
    faceMergeExclusions: ['alice'],
    ratingProvenanceMigrated: { reset: 3 },
  })

  // A payload from an older build carries no engineSettings. The local
  // configuration must survive: wiping the table used to unpause the face
  // pipeline, reset the clustering thresholds and drop the migration marker.
  const target = await fixture(t)
  target.server.state.exec(`INSERT OR REPLACE INTO settings (key, value) VALUES
    ('faceEnginePaused', 'true'), ('faceMergeExclusions', '["bob"]')`)
  await target.api('POST', '/api/app-data/import', minimalPayload())
  const kept = await target.exportData()
  assert.equal(kept.engineSettings.faceEnginePaused, true)
  assert.deepEqual(kept.engineSettings.faceMergeExclusions, ['bob'])

  // A v3 export restores the engine configuration on another database, and only
  // keys this build knows are written.
  const hostile = { ...payload, engineSettings: { ...payload.engineSettings, attackerKey: 'x' } }
  await target.api('POST', '/api/app-data/import', hostile)
  assert.deepEqual((await target.exportData()).engineSettings, payload.engineSettings)
  assert.equal(target.server.state.select("SELECT key FROM settings WHERE key = 'attackerKey'").length, 0,
    'unknown settings keys in a payload are ignored')
})
