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
const sourcePath = path.join(__dirname, 'index.ts')
// Compile the actual routes without importing the production port-3001 listener.
const compiledServer = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  fileName: sourcePath,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText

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

// Backup names carry a dash-separated timestamp because ':' is illegal in
// Windows filenames; the rotation filter must match exactly that shape.
const BACKUP_NAME = /^app-data\.json\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

function backupFiles(dataDir) {
  return fs.readdirSync(dataDir).filter(name => BACKUP_NAME.test(name)).sort()
}

// Saves are atomic: the payload lands in a tmp copy that is renamed into
// place, so the tracked write path is the tmp file, not the data file itself.
function dataTmpFile(dataFile) {
  return `${dataFile}.tmp`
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
  const isolatedProcess = Object.create(process, { cwd: { value: () => tempRoot } })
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
    resetIO() { writes.length = 0 },
    async stop() {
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
  const id = generateVideoId(videoPath)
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
    dataFile: path.join(root, 'data', 'app-data.json'),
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

test('export serves the on-disk state as a local download and never writes', async t => {
  const f = await fixture(t)
  const dataDirBefore = fs.readdirSync(f.dataDir).sort()
  const before = fs.readFileSync(f.dataFile, 'utf8')
  f.server.resetIO()

  const response = await f.server.request('GET', '/api/app-data/export')
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
  assert.match(response.headers['content-disposition'],
    /^attachment; filename="app-data-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.json"$/)
  assert.deepEqual(response.body, JSON.parse(before), 'export must mirror the on-disk state')
  assert.ok(response.body.scanPaths.includes(f.library))
  assert.deepEqual(f.server.writes, [], 'export must not save')
  assert.deepEqual(fs.readdirSync(f.dataDir).sort(), dataDirBefore, 'export must not create backups')
  assert.equal(fs.readFileSync(f.dataFile, 'utf8'), before)

  // Export reads from disk, so later mutations are always reflected.
  await f.api('POST', '/api/tags', { name: 'Fresh' })
  const body = await f.exportData()
  assert.ok(body.tags.some(tag => tag.name === 'Fresh'))
})

test('export on a cold install serves defaults and creates no data files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-app-data-cold-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const server = await startServer(root)
  try {
    const response = await server.request('GET', '/api/app-data/export')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.tags.map(tag => tag.name),
      ['Favorite', 'Watch Later', 'Tutorial', 'Music', 'Movie'])
    assert.deepEqual(response.body.scanPaths, [])
    assert.deepEqual(fs.readdirSync(root), [], 'a read-only export must not create the data directory')
  } finally {
    await server.stop()
  }
})

test('export and import reject non-local clients without touching disk', async t => {
  const f = await fixture(t)
  const valid = minimalPayload()
  f.server.resetIO()
  // Fixture setup leaves one daily auto-backup behind; the rejected requests
  // must not add to it.
  const backupsBefore = backupFiles(f.dataDir)
  assert.ok(backupsBefore.length > 0)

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

  assert.deepEqual(f.server.writes, [], 'rejected control requests must not save')
  assert.deepEqual(backupFiles(f.dataDir), backupsBefore, 'rejected control requests must not create backups')

  // The dev-server origin stays accepted.
  const allowed = await f.server.request('GET', '/api/app-data/export',
    { headers: { Origin: 'http://localhost:5173' } })
  assert.equal(allowed.status, 200)
})

test('import requires a JSON content type', async t => {
  const f = await fixture(t)
  const before = fs.readFileSync(f.dataFile, 'utf8')
  f.server.resetIO()

  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', '']) {
    const response = await f.server.request('POST', '/api/app-data/import',
      { rawBody: JSON.stringify(minimalPayload()), headers: { 'Content-Type': contentType } })
    assert.equal(response.status, 415, `content type ${contentType || '(empty)'}`)
    assert.deepEqual(response.body, { success: false, error: 'A JSON file is required' })
  }

  assert.deepEqual(f.server.writes, [], 'rejected content types must not save')
  assert.equal(fs.readFileSync(f.dataFile, 'utf8'), before)
})

test('import validation rejects malformed payloads and leaves stored data byte-identical', async t => {
  const f = await fixture(t)
  const before = fs.readFileSync(f.dataFile, 'utf8')
  const backupsBefore = backupFiles(f.dataDir)
  f.server.resetIO()

  // body-parser's default strict mode rejects JSON scalars and broken syntax
  // with its own 400 page before route validation ever runs.
  for (const rawBody of ['null', '"text"', '{broken']) {
    const response = await f.server.request('POST', '/api/app-data/import', { rawBody })
    assert.equal(response.status, 400, `payload ${rawBody}`)
    assert.equal(response.body, null, 'parser rejections answer with a non-JSON error page')
  }

  const cases = [
    [JSON.stringify([]), '导入内容必须是一个 JSON 对象'],
    [JSON.stringify({ videoTags: {}, videoMeta: {}, scanPaths: [] }), '缺少 tags 数组'],
    [JSON.stringify({ tags: 'x', videoTags: {}, videoMeta: {}, scanPaths: [] }), '缺少 tags 数组'],
    [JSON.stringify({ tags: ['x'], videoTags: {}, videoMeta: {}, scanPaths: [] }), 'tags 条目必须包含字符串 id 与 name'],
    [JSON.stringify({ tags: [{ id: 1, name: 'x' }], videoTags: {}, videoMeta: {}, scanPaths: [] }), 'tags 条目必须包含字符串 id 与 name'],
    [JSON.stringify({ tags: [{ id: 'a' }], videoTags: {}, videoMeta: {}, scanPaths: [] }), 'tags 条目必须包含字符串 id 与 name'],
    [JSON.stringify({ tags: [], videoMeta: {}, scanPaths: [] }), '缺少 videoTags 对象'],
    [JSON.stringify({ tags: [], videoTags: {}, scanPaths: [] }), '缺少 videoMeta 对象'],
    [JSON.stringify({ tags: [], videoTags: {}, videoMeta: [], scanPaths: [] }), '缺少 videoMeta 对象'],
    [JSON.stringify({ tags: [], videoTags: {}, videoMeta: {}, scanPaths: 'x' }), 'scanPaths 必须是字符串数组'],
    [JSON.stringify({ tags: [], videoTags: {}, videoMeta: {}, scanPaths: ['ok', 42] }), 'scanPaths 必须是字符串数组'],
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
  assert.deepEqual(oversizedResponse.body, { success: false, error: 'scanPaths 必须是字符串数组' })

  assert.deepEqual(f.server.writes, [], 'rejected imports must not save')
  assert.equal(fs.readFileSync(f.dataFile, 'utf8'), before, 'rejected imports must not change stored data')
  assert.deepEqual(backupFiles(f.dataDir), backupsBefore, 'rejected imports must not create backups')
})

test('import replaces live data, backs up the previous file, and survives a restart', async t => {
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
    faceClusters: { c1: { id: 'c1', name: 'Alice', centroid: [0.1], faceIds: ['face_1'] } },
    watchState: { [f.id]: { position: 10, duration: 600, watched: false, lastPlayedAt: 1 } },
  })
  f.server.resetIO()

  const result = await f.api('POST', '/api/app-data/import', payload)
  assert.deepEqual(result.counts, { tags: 1, videos: 1, faces: 1, watchRecords: 1 })
  assert.match(result.backup, BACKUP_NAME)
  assert.deepEqual(f.server.writes, [dataTmpFile(f.dataFile)], 'import must save exactly once')

  // The pre-import backup holds the previous state, not the imported one.
  const backupText = fs.readFileSync(path.join(f.dataDir, result.backup), 'utf8')
  assert.ok(backupText.includes('Old'))
  assert.ok(!backupText.includes('t_new'))

  const exported = await f.exportData()
  assert.deepEqual(exported.tags, [{ id: 't_new', name: 'New', color: 'red' }])
  assert.deepEqual(exported.videoMeta[f.id].rating, 4)
  assert.deepEqual(exported.watchState[f.id].position, 10)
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
    assert.equal(response.body.data.backup, null, 'a fresh install has nothing to back up')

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

    // The served export and the on-disk file describe the same normalized state.
    assert.deepEqual(exported, JSON.parse(fs.readFileSync(path.join(root, 'data', 'app-data.json'), 'utf8')))
    assert.deepEqual(backupFiles(path.join(root, 'data')), [])
  } finally {
    await server.stop()
  }
})

test('backup rotation keeps only the newest five backups', async t => {
  const f = await fixture(t)
  // Drop the daily auto-backup from fixture setup so the planted set is the
  // only pre-existing state and same-second stamps cannot collide with it.
  for (const name of backupFiles(f.dataDir)) fs.rmSync(path.join(f.dataDir, name))
  for (let i = 1; i <= 7; i++) {
    fs.writeFileSync(path.join(f.dataDir, `app-data.json.bak-2020-01-0${i}-00-00-00`), `{"planted":${i}}`)
  }

  const result = await f.api('POST', '/api/app-data/import', minimalPayload())

  const backups = backupFiles(f.dataDir)
  assert.equal(backups.length, 5, 'rotation must prune down to DATA_BACKUP_KEEP')
  assert.equal(backups[4], result.backup, 'the fresh backup is the newest and survives')
  assert.deepEqual(backups.slice(0, 4), [
    'app-data.json.bak-2020-01-04-00-00-00',
    'app-data.json.bak-2020-01-05-00-00-00',
    'app-data.json.bak-2020-01-06-00-00-00',
    'app-data.json.bak-2020-01-07-00-00-00',
  ], 'the oldest planted backups are pruned first')
})

test('the first save in a backup interval snapshots the previous on-disk state', async t => {
  const f = await fixture(t)
  const before = fs.readFileSync(f.dataFile, 'utf8')
  // Leave one aged-out backup so the next save must snapshot the current file.
  for (const name of backupFiles(f.dataDir)) fs.rmSync(path.join(f.dataDir, name))
  fs.writeFileSync(path.join(f.dataDir, 'app-data.json.bak-2020-01-01-00-00-00'), '{"planted":1}')

  await f.api('POST', '/api/tags', { name: 'Marker' })

  const backups = backupFiles(f.dataDir)
  assert.equal(backups.length, 2, 'the aged-out backup and the fresh snapshot remain')
  const snapshot = fs.readFileSync(path.join(f.dataDir, backups[1]), 'utf8')
  assert.equal(snapshot, before, 'the snapshot captures the pre-save state')
  assert.ok(!snapshot.includes('Marker'), 'the snapshot predates the new tag')
  const saved = JSON.parse(fs.readFileSync(f.dataFile, 'utf8'))
  assert.ok(saved.tags.some(tag => tag.name === 'Marker'))
  assert.deepEqual(fs.readdirSync(f.dataDir).filter(name => name.endsWith('.tmp')), [],
    'atomic saves leave no tmp files behind')
})

test('a corrupt app-data.json is recovered from the newest valid backup', async t => {
  const f = await fixture(t)
  await f.api('POST', '/api/tags', { name: 'Marker' })
  // The import endpoint snapshots the current state, so the newest backup
  // carries Marker while the fixture's daily auto-backup does not.
  const exported = await f.exportData()
  await f.api('POST', '/api/app-data/import', exported)
  fs.writeFileSync(f.dataFile, '{"tags": [truncated', 'utf8')

  // Read-only endpoints serve recovered data without touching the evidence.
  const recovered = await f.exportData()
  assert.ok(recovered.tags.some(tag => tag.name === 'Marker'), 'read-only requests serve backup data')
  assert.equal(fs.readFileSync(f.dataFile, 'utf8'), '{"tags": [truncated',
    'read-only recovery does not heal in place')

  // The first writable request heals the file and quarantines the corpse.
  await f.api('POST', '/api/tags', { name: 'AfterCrash' })
  const healed = JSON.parse(fs.readFileSync(f.dataFile, 'utf8'))
  assert.ok(healed.tags.some(tag => tag.name === 'Marker'))
  assert.ok(healed.tags.some(tag => tag.name === 'AfterCrash'))
  assert.equal(fs.readdirSync(f.dataDir).filter(name => name.includes('.corrupt-')).length, 1,
    'the corrupt file is kept for inspection')
  assert.deepEqual(fs.readdirSync(f.dataDir).filter(name => name.endsWith('.tmp')), [])
})

test('a corrupt file with no usable backup restarts from defaults and keeps the evidence', async t => {
  const f = await fixture(t)
  for (const name of backupFiles(f.dataDir)) fs.rmSync(path.join(f.dataDir, name))
  fs.writeFileSync(f.dataFile, 'not json at all', 'utf8')

  const response = await f.server.request('GET', '/api/app-data/export')
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.tags.map(tag => tag.name),
    ['Favorite', 'Watch Later', 'Tutorial', 'Music', 'Movie'],
    'read-only requests fall back to defaults')

  await f.api('POST', '/api/tags', { name: 'Fresh Start' })
  const healed = JSON.parse(fs.readFileSync(f.dataFile, 'utf8'))
  assert.ok(healed.tags.some(tag => tag.name === 'Fresh Start'))
  assert.equal(fs.readdirSync(f.dataDir).filter(name => name.includes('.corrupt-')).length, 1,
    'the corrupt file is kept for inspection')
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
