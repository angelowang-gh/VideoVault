'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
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
const canonical = name => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
const clone = value => JSON.parse(JSON.stringify(value))
const suggestionRoute = id => `/api/videos/${id}/name-suggestions`
const confirmationRoute = id => `/api/videos/${id}/person-name`

async function startServer(tempRoot) {
  let capturedApp
  const reads = []
  const writes = []
  const openFiles = new Map()
  const observedFs = Object.create(fs)
  const observedPromises = Object.create(fs.promises)
  Object.defineProperty(observedFs, 'promises', { value: observedPromises })
  // Bounded subtitle readers may use readSync on a numeric file descriptor.
  observedFs.openSync = (file, ...args) => {
    const descriptor = fs.openSync(file, ...args)
    openFiles.set(descriptor, path.resolve(file))
    return descriptor
  }
  observedFs.closeSync = descriptor => {
    try { return fs.closeSync(descriptor) } finally { openFiles.delete(descriptor) }
  }
  // Observe real IO; do not replace persistence with a mock implementation.
  for (const [target, original, methods] of [
    [observedFs, fs, ['readFileSync', 'readFile', 'readSync', 'writeFileSync', 'writeFile']],
    [observedPromises, fs.promises, ['readFile', 'writeFile']],
  ]) {
    for (const method of methods) {
      target[method] = (...args) => {
        const file = typeof args[0] === 'string' ? path.resolve(args[0]) : openFiles.get(args[0]) ?? args[0]
        if (method.startsWith('write')) {
          assert.equal(typeof file, 'string', 'fixture saves should use a file path')
          const relative = path.relative(tempRoot, file)
          assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
            'the isolated server must never write outside its temporary fixture')
          writes.push(file)
        } else {
          reads.push(file)
        }
        return original[method](...args)
      }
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
      if (id === 'fs/promises' || id === 'node:fs/promises') return observedPromises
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
    reads,
    writes,
    resetIO() { reads.length = 0; writes.length = 0 },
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

// Include every file and directory, not just JSON. Never follow fixture symlinks.
function diskState(root) {
  const entries = []
  function visit(file) {
    // The data/ subtree (database + caches) is exercised through the API and
    // state helpers; byte/mtime comparison only covers everything else.
    if (path.basename(file) === 'data' && file === path.join(root, 'data')) return
    const stat = fs.lstatSync(file, { bigint: true })
    const entry = {
      path: path.relative(root, file).split(path.sep).join('/'),
      mtime: String(stat.mtimeNs),
      mode: String(stat.mode),
      kind: stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file',
    }
    if (entry.kind === 'symlink') entry.target = fs.readlinkSync(file)
    if (entry.kind === 'file') {
      entry.size = String(stat.size)
      entry.hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    }
    entries.push(entry)
    if (entry.kind === 'directory') {
      for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name))
    }
  }
  visit(root)
  return entries
}

function ageFiles(root) {
  const oldTime = new Date('2001-01-01T00:00:00Z')
  function visit(file) {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) return
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file)) visit(path.join(file, name))
    }
    fs.utimesSync(file, oldTime, oldTime)
  }
  visit(root)
}

async function fixture(t, { filename = 'clip.mp4', persons = [], person = '', empty = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-person-names-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const beforeStartup = diskState(root).filter(entry => entry.path !== '')
  server = await startServer(root)
  assert.ok(fs.existsSync(path.join(root, 'data', 'videovault.db')), 'cold startup creates the database')
  // The root entry itself is excluded: creating data/ bumps the root mtime.
  assert.deepEqual(diskState(root).filter(entry => entry.path !== ''), beforeStartup,
    'cold startup must not touch anything outside data/')
  const dataFile = path.join(root, 'data', 'app-data.json')
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  const f = {
    root, dataFile, api,
    readData: () => JSON.parse(JSON.stringify(server.state.getState())),
    diskState: () => diskState(root),
    readPaths: () => [...server.reads],
    checkpoint() {
      // Old mtimes reveal rewrites of identical bytes, without sleeps.
      ageFiles(root)
      server.resetIO()
      return diskState(root)
    },
    async readOnly(action) {
      const before = f.checkpoint()
      try { return await action() } finally {
        assert.deepEqual(server.writes, [], 'preview/rejection must perform zero saves')
        assert.deepEqual(diskState(root), before, 'all fixture bytes and mtimes must be unchanged')
      }
    },
    async preview(body = {}, id = f.ids.current) {
      return f.readOnly(async () => {
        const result = await api('POST', suggestionRoute(id), body)
        assertSuggestionShape(result)
        const binaryReads = server.reads.filter(file => typeof file === 'string' &&
          /\.(?:mp4|jpg|png|webp)$/i.test(file))
        assert.deepEqual(binaryReads, [], 'name candidates must not read media or face images')
        return result
      })
    },
    async confirm(body, expected, cluster = null, id = f.ids.current) {
      const before = f.checkpoint()
      const result = await api('PUT', confirmationRoute(id), body)
      assert.deepEqual(result, { person: expected.videoMeta[id].person, persons: expected.persons, cluster })
      assert.deepEqual(server.writes, [], 'explicit confirmation must not write JSON-era files')
      assert.deepEqual(f.readData(), expected, 'only the explicitly requested labels/vocabulary may change')
      assert.deepEqual(diskState(root), before, 'save must not touch files outside data/')
      return result
    },
    async restart() {
      await server.stop()
      server = await startServer(root)
    },
    async seed(update) {
      const data = JSON.parse(JSON.stringify(f.readData()))
      update(data)
      server.state.setState(data)
      await f.restart()
    },
  }
  if (empty) return f

  f.dirs = Object.fromEntries(['current', 'peer', 'old', 'sibling', 'gone'].map(key => [key,
    path.join(root, key === 'sibling' ? 'current-library-extra' : `${key}-library`)]))
  for (const dir of Object.values(f.dirs)) fs.mkdirSync(dir)
  f.files = {
    current: path.join(f.dirs.current, filename),
    peer: path.join(f.dirs.peer, 'peer.mp4'),
    old: path.join(f.dirs.old, 'archived.mp4'),
    sibling: path.join(f.dirs.sibling, 'prefix-sibling.mp4'),
    missing: path.join(f.dirs.current, 'missing.mp4'),
    gone: path.join(f.dirs.gone, 'gone.mp4'),
  }
  for (const file of Object.values(f.files)) fs.writeFileSync(file, 'isolated video fixture; not image data')
  for (const dir of Object.values(f.dirs)) await api('POST', '/api/scan-paths', { path: dir })
  const catalog = await api('GET', '/api/videos')
  // IDs come from the production scanner, not a duplicated hash algorithm.
  f.ids = Object.fromEntries(Object.entries(f.files).map(([key, file]) => {
    const video = catalog.videos.find(video => video.path === file)
    assert.ok(video, `scanner must find ${key}`)
    return [key, video.id]
  }))
  assert.equal(new Set(Object.values(f.ids)).size, Object.keys(f.files).length)
  f.basename = path.basename(filename, path.extname(filename))
  f.sidecar = (suffix, content) => {
    const file = path.join(f.dirs.current, `${f.basename}${suffix}`)
    fs.writeFileSync(file, content)
    return file
  }
  const data = f.readData()
  data.scanPaths = [f.dirs.current, f.dirs.peer]
  data.persons = persons
  data.videoMeta[f.ids.current] = {
    rating: 4, country: 'China', scene: 'Travel', person,
    width: 1920, height: 1080, resolution: '1080p', orientation: 'landscape',
    duration: 123, durationCategory: '1-5min', device: 'Fixture camera',
    cover: { version: 17, shotIndex: 2, shotVersion: 9 },
    retainedExtra: { note: 'metadata must survive', history: ['before'] },
  }
  data.videoMeta[f.ids.peer] = { rating: 2, country: 'UK', scene: 'Daily', person: 'Peer Label' }
  data.videoMeta[f.ids.old] = { rating: 5, country: 'USA', scene: 'Music', person: 'Archive Label' }
  data.videoTags[f.ids.current] = [data.tags[0].id]
  data.videoTags[f.ids.old] = [data.tags[1].id]
  data.faceProcessed = { [f.ids.current]: true, [f.ids.peer]: true, [f.ids.old]: true }
  data.faces = {}
  data.faceClusters = {}
  // Album fixtures carry only membership/history, never face descriptors or real images.
  for (const [id, keys] of [
    ['selected', ['old', 'peer']], ['other', ['current']], ['old-only', ['old']],
    ['sibling-only', ['sibling']], ['missing-only', ['missing']], ['gone-only', ['gone']],
  ]) {
    const faceIds = keys.map(key => `${id}-${key}`)
    data.faceClusters[id] = { id, name: `${id} album`, faceIds, createdAt: 123, history: ['retain album history'] }
    keys.forEach((key, index) => {
      const faceId = faceIds[index]
      data.faces[faceId] = { id: faceId, videoId: f.ids[key], clusterId: id, createdAt: 456, history: ['retain member'] }
      fs.writeFileSync(path.join(root, 'data', 'faces', `${faceId}.jpg`), `opaque retained fixture ${faceId}`)
    })
  }
  fs.writeFileSync(path.join(root, 'data', 'thumbnails', `${f.ids.current}.cover.jpg`), 'opaque cover fixture')
  fs.writeFileSync(path.join(root, 'data', 'shots', 'retained.json'), '{"version":9}')
  server.state.setState(data)
  fs.unlinkSync(f.files.missing)
  fs.rmSync(f.dirs.gone, { recursive: true })
  await f.restart()
  // Warm the library snapshot so later listings remain byte-stable read operations.
  await api('GET', '/api/videos')
  server.resetIO()
  return f
}

function assertSuggestionShape(data) {
  assert.ok(Array.isArray(data.candidates))
  assert.ok(data.candidates.length <= 20)
  assert.ok(Array.isArray(data.warnings) && data.warnings.every(warning => typeof warning === 'string'))
  assert.ok(Number.isInteger(data.scannedSources) && data.scannedSources >= 1 && data.scannedSources <= 9)
  assert.equal(new Set(data.candidates.map(candidate => canonical(candidate.name))).size, data.candidates.length)
  for (const candidate of data.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ['evidence', 'name'], 'candidates contain text only')
    assert.equal(typeof candidate.name, 'string')
    assert.ok(candidate.name.length > 0)
    assert.ok(Array.isArray(candidate.evidence) && candidate.evidence.length >= 1 && candidate.evidence.length <= 5)
    for (const evidence of candidate.evidence) {
      assert.deepEqual(Object.keys(evidence).sort(), ['excerpt', 'kind', 'source'])
      assert.ok(['filename', 'subtitle', 'providedText', 'manualLabel'].includes(evidence.kind))
      assert.ok(typeof evidence.source === 'string' && evidence.source.length > 0)
      assert.ok(typeof evidence.excerpt === 'string' && evidence.excerpt.length > 0 && evidence.excerpt.length <= 240)
    }
  }
}

function assertNames(data, names) {
  assert.deepEqual(data.candidates.map(candidate => canonical(candidate.name)).sort(), names.map(canonical).sort())
}

function assertEvidence(data, name, kind, sourceSuffix) {
  const candidate = data.candidates.find(candidate => canonical(candidate.name) === canonical(name))
  assert.ok(candidate, `missing candidate ${name}`)
  const evidence = candidate.evidence.find(item => item.kind === kind &&
    (!sourceSuffix || item.source.replaceAll('\\', '/').endsWith(sourceSuffix)))
  assert.ok(evidence, `missing ${kind} evidence for ${name} from ${sourceSuffix || 'current source'}`)
  return evidence
}

async function rejectWithoutWrites(f, method, route, body, status) {
  await f.readOnly(() => f.api(method, route, body, status))
}

function expectedSave(f, name, clusterId) {
  const expected = clone(f.readData())
  expected.videoMeta[f.ids.current].person = name
  if (!expected.persons.some(person => canonical(person) === canonical(name))) expected.persons.push(name)
  if (clusterId) expected.faceClusters[clusterId].name = name
  return expected
}

test('English/Chinese filename vocabulary matches underscore-dot separators, without guessing unknown names', async t => {
  const f = await fixture(t, { filename: 'Alice_Smith.张三.mp4' })
  assertNames(await f.preview(), [])
  await f.seed(data => { data.persons = ['Alice Smith', '张三', 'Unrelated Name'] })
  const result = await f.preview()
  assertNames(result, ['Alice Smith', '张三'])
  assert.equal(result.scannedSources, 1)
  for (const name of ['Alice Smith', '张三']) assertEvidence(result, name, 'filename', 'Alice_Smith.张三.mp4')
})

for (const [filename, names] of [
  ['Cast：Alice_Smith,Bob.Jones.mp4', ['Alice Smith', 'Bob Jones']],
  ['主演：张三、李四.mp4', ['张三', '李四']],
]) {
  test(`explicit filename credits supply new text candidates: ${filename}`, async t => {
    // Fullwidth colons are legal Windows filenames and normalize through NFKC.
    const f = await fixture(t, { filename })
    const result = await f.preview()
    assertNames(result, names)
    assert.equal(result.scannedSources, 1)
    for (const name of names) assertEvidence(result, name, 'filename', filename)
  })
}

test('English and Chinese explicit credits, pasted text and the current manual label carry source evidence', async t => {
  const f = await fixture(t, { person: 'Manual Label', persons: ['Unrelated Name', 'Archive Label', 'Peer Label'] })
  f.sidecar('.srt', '1\n00:00:01,000 --> 00:00:02,000\nCast: Alice Smith, Bob Jones\n')
  f.sidecar('.en.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nStarring: Carol White\n')
  f.sidecar('.zh-CN.srt', '1\n00:00:01,000 --> 00:00:02,000\n主演: 张三、李四\n')
  const result = await f.preview({ text: 'Starring: Dana Stone' })
  assertNames(result, ['Alice Smith', 'Bob Jones', 'Carol White', '张三', '李四', 'Dana Stone', 'Manual Label'])
  assert.equal(result.scannedSources, 6, 'filename, three subtitles, pasted text and current manual label')
  for (const name of ['Alice Smith', 'Bob Jones']) assertEvidence(result, name, 'subtitle', 'clip.srt')
  assertEvidence(result, 'Carol White', 'subtitle', 'clip.en.vtt')
  for (const name of ['张三', '李四']) assertEvidence(result, name, 'subtitle', 'clip.zh-CN.srt')
  assert.match(assertEvidence(result, 'Dana Stone', 'providedText').excerpt, /Dana Stone/)
  assert.match(assertEvidence(result, 'Manual Label', 'manualLabel').excerpt, /Manual Label/)
})

test('ordinary English/Chinese dialogue and prose do not invent previously unknown names', async t => {
  const f = await fixture(t)
  f.sidecar('.srt', '1\n00:00:01,000 --> 00:00:02,000\nAlice Smith met Bob Jones. 张三和李四在聊天。\n')
  const result = await f.preview({ text: 'My name is Carol White. Dana Stone walked home. 我叫王五。今天见到了赵六。' })
  assertNames(result, [])
  assert.equal(result.scannedSources, 3)
})

test('unrelated basenames, directories, extensions and another video metadata never supply names', async t => {
  const f = await fixture(t, { persons: ['Unrelated Name', 'Peer Label', 'Archive Label'] })
  for (const name of ['other.srt', 'clip-extra.srt', 'clip.mp4.srt', 'clip.txt', 'clip.srt.bak']) {
    fs.writeFileSync(path.join(f.dirs.current, name), 'Cast: Unrelated Name')
  }
  fs.mkdirSync(path.join(f.dirs.current, 'nested'))
  fs.writeFileSync(path.join(f.dirs.current, 'nested', 'clip.srt'), 'Cast: Unrelated Name')
  fs.writeFileSync(path.join(f.dirs.peer, 'clip.en.srt'), 'Starring: Unrelated Name')
  const result = await f.preview()
  assertNames(result, [])
  assert.equal(result.scannedSources, 1)
})

test('known vocabulary uses NFKC/case-insensitive deduplication and word boundaries (Ann is not Anna)', async t => {
  const f = await fixture(t, {
    persons: ['Ann', 'Anna', 'Alice Smith', 'ＡＬＩＣＥ ＳＭＩＴＨ', 'Élodie Martin', '张三', 'Unrelated Name'],
  })
  const result = await f.preview({ text: 'Anna and ＡＬＩＣＥ ＳＭＩＴＨ greeted alice smith, E\u0301lodie Martin and 张三. Annabelle left.' })
  assertNames(result, ['Anna', 'Alice Smith', 'Élodie Martin', '张三'])
  for (const name of ['Anna', 'Alice Smith', 'Élodie Martin', '张三']) assertEvidence(result, name, 'providedText')
  assertNames(await f.preview({ text: 'Ann met Anna.' }), ['Ann', 'Anna'])
})

test('NFKC/case variants of explicit new credits deduplicate across sources', async t => {
  const f = await fixture(t)
  f.sidecar('.srt', 'Cast: Alice Smith, ＡＬＩＣＥ ＳＭＩＴＨ')
  const result = await f.preview({ text: 'Starring: alice smith' })
  assertNames(result, ['Alice Smith'])
  assertEvidence(result, 'Alice Smith', 'subtitle', 'clip.srt')
  assertEvidence(result, 'Alice Smith', 'providedText')
})

test('placeholder names are excluded from filenames, vocabulary, credits and manual labels', async t => {
  const f = await fixture(t, {
    filename: 'Other_Unknown_新人物_Person_7.mp4',
    persons: ['Other', 'Unknown', '新人物', 'Person 7', 'Person 12'], person: 'Other',
  })
  f.sidecar('.srt', 'Cast: Other, Unknown, Person 7, Alice Smith\n主演: 新人物\n')
  const result = await f.preview({ text: 'Cast: OTHER, unknown, Person 12\n主演: 新人物' })
  assertNames(result, ['Alice Smith'])
})

test('optional pasted text accepts the inclusive 20000-character limit and rejects wrong types without writes', async t => {
  const f = await fixture(t)
  assertNames(await f.preview(), [])
  assertNames(await f.preview({ text: '' }), [])
  await f.readOnly(async () => {
    const result = await f.api('POST', suggestionRoute(f.ids.current))
    assertSuggestionShape(result)
    assertNames(result, [])
  })
  const credit = '\nStarring: Alice Smith'
  const text = 'x'.repeat(20000 - credit.length) + credit
  assert.equal(text.length, 20000)
  assertNames(await f.preview({ text }), ['Alice Smith'])
  for (const text of ['x'.repeat(20001), null, 42, false, [], {}]) {
    await rejectWithoutWrites(f, 'POST', suggestionRoute(f.ids.current), { text }, 400)
  }
})

test('same-basename UTF-8 BOM subtitles are accepted', async t => {
  const f = await fixture(t)
  f.sidecar('.srt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('主演: 张三、李四')]))
  assertNames(await f.preview(), ['张三', '李四'])
})

test('a 512 KiB subtitle is accepted, but a larger sidecar is skipped with a warning', async t => {
  const f = await fixture(t)
  const exact = Buffer.alloc(512 * 1024, 0x20)
  exact.write('Starring: Boundary Name\n')
  f.sidecar('.srt', exact)
  const oversized = Buffer.alloc(512 * 1024 + 1, 0x20)
  oversized.write('Starring: Oversized Name\n')
  const skippedFile = f.sidecar('.en.srt', oversized)
  const result = await f.preview()
  assertNames(result, ['Boundary Name'])
  assertEvidence(result, 'Boundary Name', 'subtitle', 'clip.srt')
  assert.ok(result.warnings.length > 0, 'skipping an oversized source must be visible')
  assert.ok(!f.readPaths().includes(skippedFile), 'check size before reading the oversized file')
})

test('malformed subtitle encoding is skipped, not decoded into name candidates, with a warning', async t => {
  const f = await fixture(t)
  f.sidecar('.srt', Buffer.concat([Buffer.from('Starring: Corrupted Name\n'), Buffer.from([0xc3, 0x28, 0xff])]))
  const result = await f.preview()
  assertNames(result, [])
  assert.ok(result.warnings.length > 0, 'skipping undecodable text must be visible')
})

test('subtitle symlinks do not import external names (explicitly skipped if Windows disallows symlinks)', async t => {
  const f = await fixture(t)
  const target = path.join(f.root, 'external.srt')
  fs.writeFileSync(target, 'Starring: External Name')
  const link = path.join(f.dirs.current, 'clip.srt')
  try {
    fs.symlinkSync(target, link, 'file')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip(`File symlink unavailable on ${process.platform}: ${error.code}`)
      return
    }
    throw error
  }
  const result = await f.preview()
  assertNames(result, [])
  assert.ok(result.warnings.length > 0, 'a skipped matching symlink must produce a warning')
  assert.ok(!f.readPaths().includes(link) && !f.readPaths().includes(target))
})

test('at most six matching subtitles are consumed, deterministically, and excess files warn', async t => {
  const f = await fixture(t)
  const suffixes = ['.srt', '.vtt', '.en.srt', '.en.vtt', '.zh-CN.srt', '.zh-CN.vtt', '.fr.srt']
  const names = ['Alice Alpha', 'Alice Bravo', 'Alice Charlie', 'Alice Delta', 'Alice Echo', 'Alice Foxtrot', 'Alice Golf']
  suffixes.forEach((suffix, index) => f.sidecar(suffix, `Starring: ${names[index]}`))
  const result = await f.preview()
  assert.equal(result.candidates.length, 6)
  assert.ok(result.candidates.every(candidate => names.includes(candidate.name)))
  assert.equal(result.scannedSources, 7, 'filename plus at most six subtitle files')
  const subtitleSources = new Set(result.candidates.flatMap(candidate => candidate.evidence)
    .filter(evidence => evidence.kind === 'subtitle').map(evidence => evidence.source))
  assert.equal(subtitleSources.size, 6)
  assert.ok(result.warnings.length > 0)
  assert.equal(new Set(f.readPaths().filter(file => /\.(srt|vtt)$/i.test(file))).size, 6)
  assert.deepEqual(await f.preview(), result)
})

test('candidate and per-candidate evidence caps are 20 and five', async t => {
  const f = await fixture(t, { filename: 'Alice_Smith.mp4', persons: ['Alice Smith'], person: 'Alice Smith' })
  for (const suffix of ['.srt', '.vtt', '.en.srt', '.en.vtt', '.zh-CN.srt', '.zh-CN.vtt']) {
    f.sidecar(suffix, 'Starring: Alice Smith')
  }
  const repeated = await f.preview({ text: 'Starring: Alice Smith' })
  assertNames(repeated, ['Alice Smith'])
  assert.equal(repeated.scannedSources, 9)
  assert.equal(repeated.candidates[0].evidence.length, 5)

  const separate = await fixture(t)
  const names = Array.from({ length: 25 }, (_, i) => `Performer ${String.fromCharCode(65 + i)}smith`)
  const capped = await separate.preview({ text: `Cast: ${names.join(', ')}` })
  assert.equal(capped.candidates.length, 20)
  assert.ok(capped.candidates.every(candidate => names.includes(candidate.name)))
  assert.deepEqual(await separate.preview({ text: `Cast: ${names.join(', ')}` }), capped)
})

test('long text evidence is limited to 240 characters and still shows the matched name', async t => {
  const f = await fixture(t, { persons: ['Alice Smith'] })
  const result = await f.preview({ text: `${'before '.repeat(80)}Alice Smith ${'after '.repeat(80)}` })
  assertNames(result, ['Alice Smith'])
  const evidence = assertEvidence(result, 'Alice Smith', 'providedText')
  assert.ok(evidence.excerpt.length <= 240)
  assert.match(evidence.excerpt, /Alice Smith/)
})

for (const method of ['POST', 'PUT']) {
  test(`cold ${method} for an unknown video with no data directory performs no writes`, async t => {
    const f = await fixture(t, { empty: true })
    await rejectWithoutWrites(f, method,
      method === 'POST' ? suggestionRoute('v_unknown') : confirmationRoute('v_unknown'),
      method === 'POST' ? {} : { name: 'Alice Smith', expectedPerson: '' }, 404)
  })
}

test('zero configured folders hide retained videos and labels on the first request after restart', async t => {
  const f = await fixture(t, { person: 'Original Label', persons: ['Archive Label'] })
  await f.seed(data => { data.scanPaths = [] })
  for (const id of [f.ids.current, 'v_unknown']) {
    await rejectWithoutWrites(f, 'POST', suggestionRoute(id), {}, 404)
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(id), { name: 'Alice Smith', expectedPerson: 'Original Label' }, 404)
  }
})

for (const change of ['removed scan path', 'deleted source file', 'deleted source directory']) {
  test(`${change} invalidates both endpoints even after a successful cached preview`, async t => {
    const f = await fixture(t, { person: 'Original Label' })
    assertNames(await f.preview(), ['Original Label'])
    if (change === 'removed scan path') await f.api('DELETE', '/api/scan-paths', { path: f.dirs.current })
    else if (change === 'deleted source file') fs.unlinkSync(f.files.current)
    else fs.rmSync(f.dirs.current, { recursive: true })
    const body = { name: 'Alice Smith', expectedPerson: 'Original Label' }
    for (const cold of [false, true]) {
      if (cold) await f.restart()
      await rejectWithoutWrites(f, 'POST', suggestionRoute(f.ids.current), {}, 404)
      await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), body, 404)
    }
  })
}

test('unknown, old-folder, prefix-sibling, missing-file and missing-directory videos remain unavailable', async t => {
  const f = await fixture(t)
  for (const id of ['v_unknown', f.ids.old, f.ids.sibling, f.ids.missing, f.ids.gone]) {
    await rejectWithoutWrites(f, 'POST', suggestionRoute(id), {}, 404)
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(id), { name: 'Alice Smith', expectedPerson: '' }, 404)
  }
})

test('explicit save normalizes the name, saves once and does not choose or rename any album automatically', async t => {
  const f = await fixture(t, { person: 'Original Label', persons: ['Existing Name'] })
  await f.seed(data => { data.faceClusters.selected.name = 'Alice Smith' })
  const preview = await f.preview({ text: 'Starring: Alice Smith' })
  assertEvidence(preview, 'Alice Smith', 'providedText')
  assert.equal(f.readData().videoMeta[f.ids.current].person, 'Original Label')
  const expected = expectedSave(f, 'Alice Smith')
  await f.confirm({ name: '  Ａｌｉｃｅ Smith  ', expectedPerson: 'Original Label' }, expected)
  await f.restart()
  await f.readOnly(async () => {
    const catalog = await f.api('GET', '/api/videos')
    assert.deepEqual(catalog.videos.find(video => video.id === f.ids.current).meta, expected.videoMeta[f.ids.current])
    assert.deepEqual(await f.api('GET', '/api/persons'), expected.persons)
    assert.deepEqual(f.readData(), expected)
  })
  assertEvidence(await f.preview(), 'Alice Smith', 'manualLabel')
})

test('an explicitly selected active album is renamed without changing IDs, members, history or other albums', async t => {
  const f = await fixture(t, { person: 'Original Label', persons: ['Existing Name'] })
  const before = f.readData()
  // The chosen album is active through another current video, not inferred from this video's faces.
  assert.ok(before.faceClusters.selected.faceIds.every(id => before.faces[id].videoId !== f.ids.current))
  const expected = expectedSave(f, '张三', 'selected')
  await f.confirm({
    name: ' 张三 ', expectedPerson: 'Original Label', clusterId: 'selected',
    expectedClusterName: before.faceClusters.selected.name,
  }, expected, { id: 'selected', name: '张三' })
  await f.restart()
  assertEvidence(await f.preview(), '张三', 'manualLabel')
  assert.deepEqual(f.readData(), expected, 'the saved name and complete hidden membership survive restart')
})

test('save appends no normalized/case-insensitive vocabulary duplicate and preserves vocabulary spelling', async t => {
  const persons = ['Other', 'ＡＬＩＣＥ ＳＭＩＴＨ', '张三']
  const f = await fixture(t, { persons })
  const expected = expectedSave(f, 'alice smith')
  await f.confirm({ name: 'alice smith', expectedPerson: '' }, expected)
  assert.deepEqual(f.readData().persons, persons)
})

test('valid Unicode, marks, apostrophes, middle dots, periods, hyphens and boundary lengths save explicitly', async t => {
  const f = await fixture(t)
  let previous = ''
  for (const input of ['李四', 'E\u0301lodie Martin', 'किरण', "D'Arcy O'Neil", 'O’Connor', '让·雷诺',
    'Mary-Jane A. Smith', 'A B C D E F', 'A'.repeat(80)]) {
    const name = input.normalize('NFKC').trim()
    await f.confirm({ name: input, expectedPerson: previous }, expectedSave(f, name))
    previous = name
  }
})

test('invalid names return 400 with no saves or other file changes', async t => {
  const f = await fixture(t, { person: 'Original Label' })
  for (const name of [undefined, null, false, 7, [], {}, '', ' ', 'A', 'A'.repeat(81),
    'One Two Three Four Five Six Seven', 'Alice2', 'Alice_Smith', 'Cast: Alice Smith',
    '../Alice', '<Alice>', 'Alice\u{1f600}', 'Alice\u200bSmith', 'Alice\u0000Smith',
    'Alice\nSmith', 'Alice\rSmith', 'Alice\tSmith', '\tAlice Smith', 'Alice Smith\n',
    'Alice\u007fSmith', 'Alice\u0085Smith']) {
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), { name, expectedPerson: 'Original Label' }, 400)
  }
})

test('expectedPerson must be present and string; supplied cluster fields must be valid', async t => {
  const f = await fixture(t, { person: 'Original Label' })
  for (const expectedPerson of [undefined, null, false, 0, [], {}]) {
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), { name: 'Alice Smith', expectedPerson }, 400)
  }
  for (const clusterId of [null, false, 0, [], {}, '', '   ']) {
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), {
      name: 'Alice Smith', expectedPerson: 'Original Label', clusterId, expectedClusterName: 'selected album',
    }, 400)
  }
  for (const expectedClusterName of [undefined, null, false, 0, [], {}]) {
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), {
      name: 'Alice Smith', expectedPerson: 'Original Label', clusterId: 'selected', expectedClusterName,
    }, 400)
  }
  await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), {}, 400)
  await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), [], 400)
})

test('stale expectedPerson returns 409 and cannot partially rename an album or append vocabulary', async t => {
  const f = await fixture(t, { person: 'Original Label' })
  await f.preview()
  await f.confirm({ name: 'Concurrent Label', expectedPerson: 'Original Label' }, expectedSave(f, 'Concurrent Label'))
  await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), {
    name: 'Rejected Name', expectedPerson: 'Original Label', clusterId: 'selected', expectedClusterName: 'selected album',
  }, 409)
  await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), {
    name: 'Rejected Name', expectedPerson: 'concurrent label',
  }, 409)
})

test('stale expectedClusterName returns 409 without partially saving the video label', async t => {
  const f = await fixture(t, { person: 'Original Label' })
  await f.confirm({
    name: 'Concurrent Label', expectedPerson: 'Original Label', clusterId: 'selected', expectedClusterName: 'selected album',
  }, expectedSave(f, 'Concurrent Label', 'selected'), { id: 'selected', name: 'Concurrent Label' })
  for (const expectedClusterName of ['selected album', 'concurrent label']) {
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), {
      name: 'Rejected Name', expectedPerson: 'Concurrent Label', clusterId: 'selected', expectedClusterName,
    }, 409)
  }
})

test('nonexistent or inactive-only selected albums return 404, preserving all historical records', async t => {
  const f = await fixture(t, { person: 'Original Label' })
  for (const clusterId of ['unknown', 'old-only', 'sibling-only', 'missing-only', 'gone-only']) {
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), {
      name: 'Alice Smith', expectedPerson: 'Original Label', clusterId, expectedClusterName: `${clusterId} album`,
    }, 404)
  }
})

for (const change of ['removed album folder', 'deleted album source file']) {
  test(`${change} invalidates a manually chosen album while the edited video remains active`, async t => {
    const f = await fixture(t, { person: 'Original Label' })
    await f.preview()
    if (change === 'removed album folder') await f.api('DELETE', '/api/scan-paths', { path: f.dirs.peer })
    else fs.unlinkSync(f.files.peer)
    const body = {
      name: 'Alice Smith', expectedPerson: 'Original Label', clusterId: 'selected', expectedClusterName: 'selected album',
    }
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), body, 404)
    await f.restart()
    await rejectWithoutWrites(f, 'PUT', confirmationRoute(f.ids.current), body, 404)
    assertNames(await f.preview(), ['Original Label'])
  })
}
