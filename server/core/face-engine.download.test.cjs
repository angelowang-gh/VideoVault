'use strict'

// Fault paths of the one network download the server performs, and what both
// install paths (download, import) share once the archive is on disk. The
// transport (http/https request), the clock, the data directory, the file
// system and onnxruntime are all replaced, so retries, failure
// classification, .part cleanup, concurrent joins, staged activation and the
// session hand-over are exercised without touching GitHub, waiting five
// seconds per retry or loading a real model.

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { Readable, Transform } = require('node:stream')
const streamPromises = require('node:stream/promises')
const { test } = require('node:test')
const vm = require('node:vm')
const zlib = require('node:zlib')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')
const AdmZip = projectRequire('adm-zip')

function modelArchive() {
  const zip = new AdmZip()
  // Incompressible: a repeated byte would zip down to a few KB and trip the
  // minimum-size guard before the extraction the test is about.
  zip.addFile('det_10g.onnx', crypto.randomBytes(1024 * 1024 + 1))
  zip.addFile('w600k_r50.onnx', crypto.randomBytes(1024 * 1024 + 2))
  return zip.toBuffer()
}

// Both entries, each a run of one byte, so which package a file on disk came
// from is a single look at its first byte.
function packageOf(detectorByte, recognizerByte, mib = 1) {
  const zip = new AdmZip()
  zip.addFile('det_10g.onnx', Buffer.alloc(mib * 1024 * 1024 + 1, detectorByte))
  // The release package nests its files under buffalo_l/.
  zip.addFile('buffalo_l/w600k_r50.onnx', Buffer.alloc(mib * 1024 * 1024 + 2, recognizerByte))
  return zip.toBuffer()
}

// A zip writer for the shapes adm-zip never produces: data descriptors,
// stored entries, an archive comment, and directory fields that lie.
function craftZip(entries, { dataDescriptor = false, comment = '', totalEntries, declared = {} } = {}) {
  const local = []
  const central = []
  let offset = 0
  for (const [index, entry] of entries.entries()) {
    const name = Buffer.from(entry.name)
    const raw = entry.data
    const data = entry.method === 0 ? raw : zlib.deflateRawSync(raw)
    const flags = (entry.flags ?? 0) | (dataDescriptor ? 0x8 : 0)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(flags, 6)
    header.writeUInt16LE(entry.method ?? 8, 8)
    header.writeUInt32LE(0, 14)
    if (!dataDescriptor) {
      header.writeUInt32LE(data.length, 18)
      header.writeUInt32LE(raw.length, 22)
    }
    header.writeUInt16LE(name.length, 26)
    local.push(header, name, data)
    if (dataDescriptor) {
      const descriptor = Buffer.alloc(16)
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(data.length, 8)
      descriptor.writeUInt32LE(raw.length, 12)
      local.push(descriptor)
    }
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(flags, 8)
    record.writeUInt16LE(entry.method ?? 8, 10)
    record.writeUInt32LE(declared[index]?.crc ?? zlib.crc32(raw), 16)
    record.writeUInt32LE(declared[index]?.compressedSize ?? data.length, 20)
    record.writeUInt32LE(declared[index]?.uncompressedSize ?? raw.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(offset, 42)
    central.push(record, name)
    offset += header.length + name.length + data.length + (dataDescriptor ? 16 : 0)
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(totalEntries ?? entries.length, 8)
  end.writeUInt16LE(totalEntries ?? entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(Buffer.byteLength(comment), 20)
  return Buffer.concat([...local, directory, end, Buffer.from(comment)])
}

// A stand-in onnxruntime-node. It records which file every session was
// created from (by content hash), lets a test hold a detection inside run()
// and the swap inside release(), and never touches a native runtime.
const FAKE_ORT = `
'use strict'
const crypto = require('node:crypto')
const fs = require('node:fs')
const state = { created: [], released: [], runsEntered: 0, releasesEntered: 0, holdRuns: null, holdRelease: null }
class Tensor {
  constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims }
}
const InferenceSession = {
  async create(modelPath, options) {
    state.created.push({ modelPath, options, head: crypto.createHash('sha256').update(fs.readFileSync(modelPath)).digest('hex') })
    return {
      // No outputs at all: the engine decodes that as "no faces" and returns.
      inputNames: ['input.1', 'fc1'],
      async run() { state.runsEntered += 1; if (state.holdRuns) await state.holdRuns; return {} },
      async release() { state.releasesEntered += 1; if (state.holdRelease) await state.holdRelease; state.released.push(modelPath) },
    }
  },
}
module.exports = { InferenceSession, Tensor, __state: state }
`

// A request emitter just rich enough for requestOnce: setTimeout, error and a
// response callback. The two hard-coded GitHub sources always fail; the custom
// VIDEOVAULT_MODEL_URL is the one every case drives.
function transportFor(respond) {
  const urls = []
  const headers = []
  const transport = (target, options, callback) => {
    const url = String(target)
    urls.push(url)
    headers.push(options?.headers)
    const req = new EventEmitter()
    req.setTimeout = () => req
    req.destroy = err => { if (err) req.emit('error', err) }
    req.end = () => {
      setImmediate(() => {
        void (async () => {
          // The two hard-coded GitHub addresses are unreachable here as a
          // plain 404: non-retryable, so they cannot keep a test retrying.
          const spec = url.startsWith('https://')
            ? { status: 404, body: Buffer.alloc(0) }
            : await respond(url, urls.filter(entry => entry === url).length)
          if (spec.error) { req.emit('error', new Error(spec.error)); return }
          const body = spec.body ?? Buffer.alloc(0)
          const response = Readable.from([body])
          response.statusCode = spec.status ?? 200
          response.headers = spec.headers ?? { 'content-length': String(body.length) }
          response.setTimeout = () => response
          callback(response)
        })()
      })
    }
    return req
  }
  return { transport, urls, headers }
}

function fixture(t, respond, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-model-download-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  // The sandbox's working directory is this root, so a version to report is
  // a package.json placed here before the engine reads it.
  if (options.packageVersion) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: options.packageVersion }))
  }
  const { transport, urls, headers } = transportFor(respond)
  const bundled = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'face-engine.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
    packages: 'external', write: false, logLevel: 'silent',
  }).outputFiles[0].text
  // The stand-in runtime sits where the engine's lazy require resolves from:
  // its own file name is placed under the temp root, so `onnxruntime-node`
  // is found in the fake node_modules there and nowhere else.
  const ortDir = path.join(root, 'node_modules', 'onnxruntime-node')
  fs.mkdirSync(ortDir, { recursive: true })
  fs.writeFileSync(path.join(ortDir, 'package.json'), '{"name":"onnxruntime-node","version":"0.0.0-fake","main":"index.js"}')
  fs.writeFileSync(path.join(ortDir, 'index.js'), FAKE_ORT)
  const module = { exports: {} }
  const fakeHttp = { request: transport, Agent: class {} }
  const bundledFs = options.fs ?? fs
  const requireStub = id => {
    if (id === 'http' || id === 'node:http') return fakeHttp
    if (id === 'https' || id === 'node:https') return fakeHttp
    if (id === 'tls' || id === 'node:tls') return { connect: () => { throw new Error('no TLS in tests') } }
    const builtin = id.replace(/^node:/, '')
    if (builtin === 'fs') return bundledFs
    if (['path', 'stream', 'url', 'events', 'os', 'module'].includes(builtin)) return require(`node:${builtin}`)
    if (builtin === 'stream/promises') return streamPromises
    return projectRequire(id)
  }
  // Empty proxy env: the tunnel branch belongs to a different test seam.
  const env = { ...process.env }
  for (const key of ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY']) delete env[key]
  env.VIDEOVAULT_DATA_DIR = path.join(root, 'data')
  env.VIDEOVAULT_MODEL_URL = 'http://model.test/buffalo_l.zip'
  // The retry delay is a no-op by default: this suite is about which attempts
  // happen. The swap drain is real time, so tests that hold a detection
  // running pass realTimers and never touch the retry path.
  const timers = options.realTimers
    ? { setTimeout, clearTimeout }
    : { setTimeout: fn => { fn(); return 0 }, clearTimeout() {} }
  vm.runInNewContext(bundled, {
    module, exports: module.exports, require: requireStub, Buffer, URL,
    process: { env, cwd: () => root, platform: process.platform, version: process.version },
    console: { log() {}, warn() {}, error() {} },
    ...timers,
    __filename: path.join(root, 'server', 'index.ts'), __dirname: path.join(root, 'server'),
  }, { filename: 'face-engine.ts', timeout: 10000 })
  const api = module.exports
  // The same module instance the engine under test loads.
  const ort = projectRequire(path.join(ortDir, 'index.js')).__state
  const modelsDir = path.join(root, 'data', 'models')
  const stagingDir = `${modelsDir}.staging`
  // Anything in or beside the models directory that is not an installed
  // weight: a .part, an archive, the staging area or a swapped-out .previous.
  const leftovers = () => [
    ...(fs.existsSync(modelsDir) ? fs.readdirSync(modelsDir).filter(name => !name.endsWith('.onnx')).map(name => `models/${name}`) : []),
    ...(fs.existsSync(stagingDir) ? ['models.staging'] : []),
  ]
  // First byte, length and content hash of each installed weight (null when
  // absent): which package it came from.
  const installed = () => ['det_10g.onnx', 'w600k_r50.onnx'].map(file => {
    const target = path.join(modelsDir, file)
    if (!fs.existsSync(target)) return null
    const bytes = fs.readFileSync(target)
    return { head: bytes[0], size: bytes.length, sha: crypto.createHash('sha256').update(bytes).digest('hex') }
  })
  return { api, urls, headers, modelsDir, stagingDir, root, leftovers, ort, installed }
}

// Polls from the outer realm, whose timers are always real.
async function until(predicate, what) {
  for (let step = 0; step < 500 && !predicate(); step += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(predicate(), `timed out waiting for ${what}`)
}

const detectNothing = api => api.getFaceEngine().detect(new Uint8Array(16), 1, 1)

test('a successful download extracts both models, reports ready and keeps no archive', async t => {
  const zip = modelArchive()
  const { api, urls, modelsDir, leftovers } = fixture(t, () => ({ body: zip }))
  await api.ensureFaceModels()

  assert.equal(api.getFaceModelStatus().state, 'ready')
  assert.ok(fs.statSync(path.join(modelsDir, 'det_10g.onnx')).size > 1024 * 1024)
  assert.ok(fs.statSync(path.join(modelsDir, 'w600k_r50.onnx')).size > 1024 * 1024)
  assert.deepEqual(leftovers(), [])
  // The two GitHub addresses were tried first, then the reachable custom one.
  assert.equal(urls.length, 3)
  assert.match(urls[0], /^https:\/\/api\.github\.com/)
  assert.match(urls[1], /^https:\/\/github\.com/)
  assert.equal(urls[2], 'http://model.test/buffalo_l.zip')
})

test('a truncated archive is retried three times and leaves no .part behind', async t => {
  let seen = 0
  const { api, urls, leftovers } = fixture(t, () => {
    seen += 1
    // Advertise more than is delivered: streamArchive must reject the short
    // body and downloadModels must wipe the partial file before retrying.
    return { headers: { 'content-length': String(4 * 1024 * 1024) }, body: Buffer.alloc(64 * 1024, 7) }
  })
  await assert.rejects(api.ensureFaceModels(), /all model sources failed|download truncated/)
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 3)
  assert.equal(seen, 3)
  assert.deepEqual(leftovers(), [])
  const status = api.getFaceModelStatus()
  assert.equal(status.state, 'error')
  assert.match(status.error, /truncated/)
  assert.match(status.error, /VIDEOVAULT_MODEL_URL/)
})

test('a non-retryable refusal stops after one attempt', async t => {
  const { api, urls, leftovers } = fixture(t, () => ({ status: 404, body: Buffer.alloc(0) }))
  await assert.rejects(api.ensureFaceModels(), /all model sources failed/)
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 1)
  assert.deepEqual(leftovers(), [])
  assert.equal(api.getFaceModelStatus().state, 'error')
})

// --- What a second download cannot fix ---
// The transport did its job for these bodies: the byte count matches what was
// advertised and the size floor is cleared. What is wrong is what the source
// serves, and fetching it again brings back the same bytes — 263 MiB of them
// for the real package, three times over.

test('a body that is not the model package is fetched once, not three times', async t => {
  // An error page large enough to pass every transport check.
  const page = Buffer.alloc(2 * 1024 * 1024, 0x3c)
  const { api, urls, leftovers } = fixture(t, () => ({ body: page }))
  await assert.rejects(api.ensureFaceModels(), /not a zip archive/)
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 1)
  assert.deepEqual(leftovers(), [])
  assert.match(api.getFaceModelStatus().error, /not a zip archive/)
})

test('a zip that is not the model package is fetched once as well', async t => {
  const other = craftZip([{ name: 'readme.txt', data: crypto.randomBytes(2 * 1024 * 1024) }])
  const { api, urls, leftovers } = fixture(t, () => ({ body: other }))
  await assert.rejects(api.ensureFaceModels(), /package is missing det_10g\.onnx/)
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 1)
  assert.deepEqual(leftovers(), [])
  assert.match(api.getFaceModelStatus().error, /package is missing det_10g\.onnx/)
})

test('a zip cut short with no Content-Length advertised is still retried', async t => {
  // The control for the two above. Nothing in the transport can tell this
  // body is short — the length is not advertised, and half of a stored,
  // incompressible package clears the size floor — so the missing end
  // record is the only evidence, and a second download may well complete.
  const whole = craftZip([
    { name: 'det_10g.onnx', method: 0, data: crypto.randomBytes(3 * 1024 * 1024) },
    { name: 'buffalo_l/w600k_r50.onnx', method: 0, data: crypto.randomBytes(3 * 1024 * 1024) },
  ])
  const { api, urls } = fixture(t, () => ({ headers: {}, body: whole.subarray(0, whole.length / 2) }))
  await assert.rejects(api.ensureFaceModels(), /not a zip archive/)
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 3)
  assert.match(api.getFaceModelStatus().error, /not a zip archive/)
})

test('a package whose compressed data is damaged is fetched once too', async t => {
  // The directory stays honest; only the deflate stream is spoiled, and from
  // its first byte, so zlib itself rejects it before any record check runs.
  const data = crypto.randomBytes(2 * 1024 * 1024)
  const whole = craftZip([{ name: 'det_10g.onnx', data }])
  const dataStart = 30 + Buffer.byteLength('det_10g.onnx')
  // Layout after the data: the directory record with its name, then the end
  // record. Everything between is the deflate stream.
  const compressed = whole.length - dataStart - 46 - Buffer.byteLength('det_10g.onnx') - 22
  assert.ok(compressed > 1024 * 1024, `the entry should compress poorly, got ${compressed} bytes`)
  Buffer.alloc(compressed, 0xff).copy(whole, dataStart)
  const { api, urls } = fixture(t, () => ({ body: whole }))
  await assert.rejects(api.ensureFaceModels(), /corrupt zip archive: det_10g\.onnx could not be inflated/)
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 1)
})

test('the download names the running version, not a literal left at 0.1', async t => {
  const zip = modelArchive()
  const { api, headers } = fixture(t, () => ({ body: zip }), { packageVersion: '9.9.9' })
  await api.ensureFaceModels()
  const agents = [...new Set(headers.map(sent => sent?.['user-agent']))]
  assert.deepEqual(agents, ['VideoVault/9.9.9 (+insightface buffalo_l download)'])
})

test('two concurrent callers join one download instead of writing the same .part', async t => {
  const zip = modelArchive()
  let release
  const { api, urls } = fixture(t, () => new Promise(resolve => { release = resolve })
    .then(body => ({ body })))
  // The transport above is synchronous; hold the response at the emitter
  // instead so both callers are waiting when the second one arrives.
  const first = api.ensureFaceModels()
  const second = api.ensureFaceModels()
  assert.equal(first, second, 'the same promise is joined, not a second writer')
  // Requests are dispatched on setImmediate; wait for the first one to reach
  // the gate before counting writers.
  for (let step = 0; step < 20 && !release; step += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(release, 'the transport reached the held response')
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 1)
  release(zip)
  await first
  await second
  assert.equal(api.getFaceModelStatus().state, 'ready')
})

// --- Activating a package ---
// What the download and the import share once the archive is on disk. The
// live weights are only ever replaced by a pair that has been extracted
// elsewhere and checked, and the sessions still mapping the old files are
// released first — on Windows a mapped model cannot be replaced at all.

test('a package that fails its checks leaves the installed weights untouched', async t => {
  const { api, root, leftovers, installed } = fixture(t, () => ({}))
  const good = path.join(root, 'good.zip')
  fs.writeFileSync(good, packageOf(0xaa, 0xbb))
  await api.importModelPackage(good)
  assert.deepEqual(installed().map(file => file.head), [0xaa, 0xbb])

  // Both entries are present, but the detector is far too small. Measuring
  // after writing — the old order — would have put this file over the live
  // one before rejecting the package.
  const small = new AdmZip()
  small.addFile('det_10g.onnx', Buffer.alloc(4096, 0xcc))
  small.addFile('w600k_r50.onnx', Buffer.alloc(1024 * 1024 + 2, 0xdd))
  const bad = path.join(root, 'bad.zip')
  fs.writeFileSync(bad, small.toBuffer())
  await assert.rejects(api.importModelPackage(bad), /det_10g\.onnx looks truncated/)

  assert.deepEqual(installed().map(file => file.head), [0xaa, 0xbb])
  assert.equal(api.getFaceModelStatus().state, 'ready')
  assert.deepEqual(leftovers(), [])
})

test('the event loop keeps turning while a package is extracted', async t => {
  const { api, root, modelsDir } = fixture(t, () => ({}))
  // Deflate has real work to do: 24 MiB of compressible data per entry.
  const archive = path.join(root, 'big.zip')
  fs.writeFileSync(archive, packageOf(0xaa, 0xbb, 24))
  let turns = 0
  let pending = setImmediate(function count() { turns += 1; pending = setImmediate(count) })

  await api.importModelPackage(archive)

  clearImmediate(pending)
  assert.equal(fs.statSync(path.join(modelsDir, 'det_10g.onnx')).size, 24 * 1024 * 1024 + 1)
  assert.ok(turns > 0, `the main thread took ${turns} turns while the archive inflated`)
})

test('replacing the weights releases the loaded sessions and the next detection loads the new pair', async t => {
  const { api, root, ort, installed } = fixture(t, () => ({}))
  const v1 = path.join(root, 'v1.zip')
  fs.writeFileSync(v1, packageOf(0xaa, 0xbb))
  await api.importModelPackage(v1)
  await detectNothing(api)
  assert.equal(ort.created.length, 2)

  const v2 = path.join(root, 'v2.zip')
  fs.writeFileSync(v2, packageOf(0x11, 0x22))
  await api.importModelPackage(v2)

  assert.equal(ort.released.length, 2, 'the sessions built on the old files were released, not just forgotten')
  await detectNothing(api)
  assert.equal(ort.created.length, 4, 'a detection after the swap built fresh sessions')
  assert.deepEqual(ort.created.slice(2).map(session => session.head), installed().map(file => file.sha))
})

test('a detection already running finishes on the old sessions before they are released', async t => {
  const { api, root, ort, stagingDir } = fixture(t, () => ({}), { realTimers: true })
  const v1 = path.join(root, 'v1.zip')
  fs.writeFileSync(v1, packageOf(0xaa, 0xbb))
  await api.importModelPackage(v1)
  // Hold the next detection inside run().
  let finishRun
  ort.holdRuns = new Promise(resolve => { finishRun = resolve })
  const detection = detectNothing(api)
  await until(() => ort.runsEntered === 1, 'the detection to reach run()')

  const v2 = path.join(root, 'v2.zip')
  fs.writeFileSync(v2, packageOf(0x11, 0x22))
  const importing = api.importModelPackage(v2)
  // Both files staged: the import is past extraction and waiting.
  await until(() => fs.existsSync(path.join(stagingDir, 'w600k_r50.onnx')), 'the package to be staged')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(ort.released, [], 'nothing is released under a running detection')
  assert.equal(api.isModelInstallInFlight(), true)
  await assert.rejects(api.importModelPackage(v2), /in flight/, 'a second writer is refused')
  assert.equal(api.getFaceModelStatus().state, 'ready', 'the swap has not claimed the old pair is gone')

  finishRun()
  await detection
  await importing
  assert.equal(ort.released.length, 2)
  assert.deepEqual(ort.created.map(session => session.head).slice(0, 1), [crypto.createHash('sha256').update(Buffer.alloc(1024 * 1024 + 1, 0xaa)).digest('hex')])
})

test('a detection that starts while the weights are being swapped waits for the new pair', async t => {
  const { api, root, ort, installed } = fixture(t, () => ({}), { realTimers: true })
  const v1 = path.join(root, 'v1.zip')
  fs.writeFileSync(v1, packageOf(0xaa, 0xbb))
  await api.importModelPackage(v1)
  await detectNothing(api)
  // Hold the swap inside release().
  let finishRelease
  ort.holdRelease = new Promise(resolve => { finishRelease = resolve })

  const v2 = path.join(root, 'v2.zip')
  fs.writeFileSync(v2, packageOf(0x11, 0x22))
  const importing = api.importModelPackage(v2)
  await until(() => ort.releasesEntered > 0, 'the swap to start releasing')

  const detection = detectNothing(api)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(ort.created.length, 2, 'no session is built while the files are moving')

  finishRelease()
  await importing
  await detection
  assert.equal(ort.released.length, 2)
  assert.deepEqual(ort.created.slice(2).map(session => session.head), installed().map(file => file.sha),
    'the waiting detection loaded the new pair once the swap was over')
})

// A file system whose rename refuses exactly one move: the second staged file
// into the models directory. Everything else is the real thing. Armed from
// the start, or only once `arm()` says so.
function renameFailsOnSecondWeight(armed = true) {
  const gate = { armed }
  return {
    arm() { gate.armed = true },
    fs: {
      ...fs,
      renameSync(from, to) {
        if (gate.armed && String(from).includes(`${path.sep}models.staging${path.sep}`) && String(to).endsWith(`${path.sep}w600k_r50.onnx`)) {
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
        }
        return fs.renameSync(from, to)
      },
    },
  }
}

test('a swap that fails half-way restores the installed pair', async t => {
  const failing = renameFailsOnSecondWeight(false)
  const { api, root, leftovers, installed } = fixture(t, () => ({}), { fs: failing.fs })
  const v1 = path.join(root, 'v1.zip')
  fs.writeFileSync(v1, packageOf(0xaa, 0xbb))
  await api.importModelPackage(v1)
  failing.arm()

  const v2 = path.join(root, 'v2.zip')
  fs.writeFileSync(v2, packageOf(0x11, 0x22))
  await assert.rejects(api.importModelPackage(v2), /EPERM/)

  assert.deepEqual(installed().map(file => file.head), [0xaa, 0xbb], 'the old pair is back in place')
  assert.equal(api.getFaceModelStatus().state, 'ready')
  assert.deepEqual(leftovers(), [], 'no staging area or .previous file remains')
})

test('a swap whose rollback also fails says so instead of reporting ready', async t => {
  // The second staged file cannot move in, and the first parked file cannot
  // move back: the worst case, where the installed pair ends up incomplete.
  const blocked = (from, to) => (String(from).includes(`${path.sep}models.staging${path.sep}`) && String(to).endsWith(`${path.sep}w600k_r50.onnx`))
    || (String(from).endsWith(`det_10g.onnx.previous`) && String(to).endsWith(`${path.sep}det_10g.onnx`))
  let armed = false
  const { api, root, modelsDir, leftovers, installed } = fixture(t, () => ({}), {
    fs: {
      ...fs,
      renameSync(from, to) {
        if (armed && blocked(from, to)) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
        return fs.renameSync(from, to)
      },
    },
  })
  const v1 = path.join(root, 'v1.zip')
  fs.writeFileSync(v1, packageOf(0xaa, 0xbb))
  await api.importModelPackage(v1)
  armed = true

  const v2 = path.join(root, 'v2.zip')
  fs.writeFileSync(v2, packageOf(0x11, 0x22))
  await assert.rejects(api.importModelPackage(v2), /putting the old pair back failed too/)

  // The recognizer was restored, the detector is only parked: that is on
  // disk, and the model state has to say so rather than keep "ready".
  assert.equal(installed()[0], null)
  assert.deepEqual(installed()[1] && { head: installed()[1].head }, { head: 0xbb })
  assert.equal(fs.readFileSync(path.join(modelsDir, 'det_10g.onnx.previous'))[0], 0xaa)
  assert.ok(leftovers().includes('models/det_10g.onnx.previous'))
  const status = api.getFaceModelStatus()
  assert.equal(status.state, 'error')
  assert.match(status.error, /left the installed pair incomplete/)
})

test('a download that cannot activate the new weights fails once instead of fetching again', async t => {
  const zip = modelArchive()
  const { api, urls, installed } = fixture(t, () => ({ body: zip }), { fs: renameFailsOnSecondWeight().fs })
  await assert.rejects(api.ensureFaceModels(), /could not be activated/)
  assert.equal(urls.filter(url => url.startsWith('http://')).length, 1, 'the package was fetched once')
  assert.equal(api.getFaceModelStatus().state, 'error')
  assert.match(api.getFaceModelStatus().error, /EPERM/)
  assert.deepEqual(installed(), [null, null], 'a first install that cannot complete leaves no half pair')
})

// --- Reading the archive ---
// The package is located through its central directory and streamed, so the
// shapes a real zip can take are accepted and the ones that cannot be vouched
// for are refused before anything is written.

test('the archive reader accepts data descriptors, stored entries and a comment', async t => {
  const { api, root, modelsDir } = fixture(t, () => ({}))
  const archive = path.join(root, 'odd.zip')
  fs.writeFileSync(archive, craftZip([
    { name: 'buffalo_l/det_10g.onnx', data: Buffer.alloc(1024 * 1024 + 1, 0x5a) },
    { name: 'buffalo_l/w600k_r50.onnx', data: Buffer.alloc(1024 * 1024 + 2, 0xa5), method: 0 },
  ], { dataDescriptor: true, comment: 'built elsewhere, then rezipped' }))

  await api.importModelPackage(archive)

  // A stored entry has nothing to inflate, so its stored bytes are the file.
  assert.equal(fs.statSync(path.join(modelsDir, 'det_10g.onnx')).size, 1024 * 1024 + 1)
  assert.equal(fs.readFileSync(path.join(modelsDir, 'w600k_r50.onnx'))[0], 0xa5)
  assert.equal(api.getFaceModelStatus().state, 'ready')
})

test('the archive reader refuses what it cannot vouch for', async t => {
  const cases = [
    ['not a zip archive', Buffer.alloc(64, 0x1f), /not a zip archive/],
    ['encrypted', craftZip([{ name: 'det_10g.onnx', data: Buffer.alloc(1024 * 1024 + 1, 1), flags: 0x1 }]), /encrypted/],
    ['zip64', craftZip([{ name: 'det_10g.onnx', data: Buffer.alloc(1024 * 1024 + 1, 1) }], { totalEntries: 0xffff }), /zip64/],
    ['a directory that understates a file', craftZip(
      [{ name: 'det_10g.onnx', data: Buffer.alloc(1024 * 1024 + 1, 1) }],
      { declared: [{ uncompressedSize: 1024 * 1024 }] },
    ), /larger than its directory entry claims/],
    ['a directory that overstates a file', craftZip(
      [{ name: 'det_10g.onnx', data: Buffer.alloc(1024 * 1024 + 1, 1) }],
      { declared: [{ uncompressedSize: 2 * 1024 * 1024 }] },
    ), /looks truncated/],
    ['an entry pointing outside the file', craftZip(
      [{ name: 'det_10g.onnx', data: Buffer.alloc(1024 * 1024 + 1, 1) }],
      { declared: [{ compressedSize: 64 * 1024 * 1024 }] },
    ), /lies outside the file/],
    // The same bytes flipped in transit: the sizes still agree, the check value does not.
    ['a file that fails its CRC32', craftZip(
      [{ name: 'det_10g.onnx', data: Buffer.alloc(1024 * 1024 + 1, 1) }],
      { declared: [{ crc: zlib.crc32(Buffer.alloc(1024 * 1024 + 1, 2)) }] },
    ), /CRC32/],
  ]
  for (const [what, bytes, expected] of cases) {
    const { api, root, modelsDir, installed } = fixture(t, () => ({}))
    const archive = path.join(root, 'refused.zip')
    fs.writeFileSync(archive, bytes)

    await assert.rejects(api.importModelPackage(archive), expected, what)

    assert.deepEqual(installed(), [null, null], `${what}: nothing was installed`)
    assert.equal(fs.existsSync(modelsDir) && fs.readdirSync(modelsDir).length, 0, `${what}: the models directory is empty`)
  }
})

// The routes are bundled with their local imports replaced, so the HTTP
// contract can be driven without starting a server or reaching the network.
// `post` awaits an async handler, the way Express does.
function loadDownloadRoute(state, { guard = true, inFlight = false, importModel = () => Promise.resolve() } = {}) {
  const handlers = {}
  const app = {
    get: () => {}, put: () => {}, delete: () => {},
    post: (route, handler) => { handlers[route] = handler },
  }
  const started = []
  const imports = []
  const bundled = esbuild.buildSync({
    entryPoints: [path.join(projectRoot, 'server', 'routes', 'people', 'people-engine.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
    external: ['../../app', '../../core/face-pipeline', '../../core/face-settings',
      '../../core/face-engine', '../../core/face-recluster', '../people'],
    write: false, logLevel: 'silent',
  }).outputFiles[0].text
  const fakeEngine = {
    getFaceModelStatus: () => ({ state }),
    isModelInstallInFlight: () => inFlight,
    ensureFaceModels: options => { started.push(options); return Promise.resolve() },
    importModelPackage: zipPath => { imports.push(zipPath); return importModel(zipPath) },
    planModelDownload: (current, force) => {
      if (current === 'downloading') return 'conflict'
      return force || current !== 'ready' ? 'start' : 'noop'
    },
  }
  const fakeDeps = {
    '../../app': { app },
    '../../core/face-pipeline': { getFacePipelineStatus: () => ({}), configureFacePipeline() {}, reanalyzeFaces() {}, getReanalysisProgress() {} },
    '../../core/face-settings': { FACE_THRESHOLD_MIN: 0, FACE_THRESHOLD_MAX: 1, FACE_THREADS_MIN: 1, FACE_THREADS_MAX: 8 },
    '../../core/face-engine': fakeEngine,
    '../../core/face-recluster': { isReclusterInFlight: () => false, runRecluster() {} },
    '../people': { guardEngine: () => guard },
  }
  const module = { exports: {} }
  vm.runInNewContext(bundled, {
    module, exports: module.exports,
    require: id => fakeDeps[id] ?? projectRequire(id),
    process, console, Buffer, URL, setTimeout, clearTimeout,
  }, { filename: 'people-engine.ts', timeout: 10000 })
  const DOWNLOAD = '/api/faces/engine/model-download'
  const IMPORT = '/api/faces/engine/model-import'
  for (const route of [DOWNLOAD, IMPORT]) assert.equal(typeof handlers[route], 'function')
  const post = async (route, body = {}) => {
    const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this }, json(value) { this.body = value } }
    await handlers[route]({ body, is: () => true }, response)
    return response
  }
  return {
    download: body => post(DOWNLOAD, body),
    importArchive: body => post(IMPORT, body),
    started,
    imports,
  }
}

test('the download endpoint refuses a concurrent download with 409', async () => {
  const { download, started } = loadDownloadRoute('downloading')
  const refused = await download()
  assert.equal(refused.statusCode, 409)
  assert.match(refused.body.error, /in flight/)
  assert.deepEqual(started.length, 0, 'a conflict starts no second writer')
})

test('the download endpoint is a no-op when weights are ready, unless forced', async () => {
  const plain = loadDownloadRoute('ready')
  assert.equal((await plain.download()).statusCode, 200)
  assert.equal(plain.started.length, 0)

  const forced = loadDownloadRoute('ready')
  assert.equal((await forced.download({ force: true })).statusCode, 200)
  assert.deepEqual(forced.started.map(entry => entry.force), [true])
})

test('the download endpoint starts a fresh attempt after a failure', async () => {
  const { download, started } = loadDownloadRoute('error')
  assert.equal((await download()).statusCode, 200)
  assert.deepEqual(started.map(entry => entry.force), [false])
})

// An import does not show as "downloading", so neither endpoint may lean on
// the model state to notice it: both ask the engine's writer lock instead.
test('both endpoints refuse a second writer while an import is in flight', async () => {
  const { download, importArchive, started, imports } = loadDownloadRoute('ready', { inFlight: true })

  const downloadRefused = await download({ force: true })
  assert.equal(downloadRefused.statusCode, 409)
  assert.match(downloadRefused.body.error, /in flight/)
  const importRefused = await importArchive({ path: 'C:/models/buffalo_l.zip' })
  assert.equal(importRefused.statusCode, 409)
  assert.match(importRefused.body.error, /in flight/)
  assert.deepEqual(started, [])
  assert.deepEqual(imports, [])
})

test('the import endpoint answers once the import has settled', async () => {
  // The extraction runs off the event loop now, so the handler awaits it.
  let settle
  const pending = loadDownloadRoute('missing', { importModel: () => new Promise((resolve, reject) => { settle = { resolve, reject } }) })
  let answered = false
  const inFlight = pending.importArchive({ path: 'C:/models/buffalo_l.zip' }).then(response => { answered = true; return response })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(answered, false, 'the request stays open until the import is over')
  assert.deepEqual(pending.imports, ['C:/models/buffalo_l.zip'])
  settle.resolve()
  assert.equal((await inFlight).statusCode, 200)

  const refused = loadDownloadRoute('missing', { importModel: () => Promise.reject(new Error('package is missing det_10g.onnx')) })
  const bad = await refused.importArchive({ path: 'C:/models/other.zip' })
  assert.equal(bad.statusCode, 400)
  assert.match(bad.body.error, /missing det_10g\.onnx/)
})

test('the HTTP decision separates force, no-op and concurrency', () => {
  const bundled = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'face-engine.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
    packages: 'external', write: false, logLevel: 'silent',
  }).outputFiles[0].text
  const module = { exports: {} }
  vm.runInNewContext(bundled, {
    module, exports: module.exports, require: projectRequire, process, console, Buffer, URL,
    setTimeout, clearTimeout, __filename: path.join(projectRoot, 'server', 'index.ts'),
  }, { filename: 'face-engine.ts', timeout: 10000 })
  const { planModelDownload } = module.exports
  assert.equal(planModelDownload('downloading', false), 'conflict')
  assert.equal(planModelDownload('downloading', true), 'conflict', 'force cannot start a second writer')
  assert.equal(planModelDownload('ready', false), 'noop')
  assert.equal(planModelDownload('ready', true), 'start')
  assert.equal(planModelDownload('missing', false), 'start')
  assert.equal(planModelDownload('error', false), 'start')
  assert.equal(planModelDownload('disabled', false), 'start')
})
