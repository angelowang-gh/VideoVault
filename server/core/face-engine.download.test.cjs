'use strict'

// Fault paths of the one network download the server performs. The transport
// (http/https request), the clock and the data directory are all replaced, so
// retries, failure classification, .part cleanup and concurrent joins are
// exercised without touching GitHub or waiting five seconds per retry.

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

// A request emitter just rich enough for requestOnce: setTimeout, error and a
// response callback. The two hard-coded GitHub sources always fail; the custom
// VIDEOVAULT_MODEL_URL is the one every case drives.
function transportFor(respond) {
  const urls = []
  const transport = (target, _options, callback) => {
    const url = String(target)
    urls.push(url)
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
  return { transport, urls }
}

function fixture(t, respond) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-model-download-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const { transport, urls } = transportFor(respond)
  const bundled = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'face-engine.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
    packages: 'external', write: false, logLevel: 'silent',
  }).outputFiles[0].text
  const module = { exports: {} }
  const fakeHttp = { request: transport, Agent: class {} }
  const requireStub = id => {
    if (id === 'http' || id === 'node:http') return fakeHttp
    if (id === 'https' || id === 'node:https') return fakeHttp
    if (id === 'tls' || id === 'node:tls') return { connect: () => { throw new Error('no TLS in tests') } }
    const builtin = id.replace(/^node:/, '')
    if (['fs', 'path', 'stream', 'url', 'events', 'os', 'module'].includes(builtin)) return require(`node:${builtin}`)
    if (builtin === 'stream/promises') return streamPromises
    return projectRequire(id)
  }
  // Empty proxy env: the tunnel branch belongs to a different test seam.
  const env = { ...process.env }
  for (const key of ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY']) delete env[key]
  env.VIDEOVAULT_DATA_DIR = path.join(root, 'data')
  env.VIDEOVAULT_MODEL_URL = 'http://model.test/buffalo_l.zip'
  vm.runInNewContext(bundled, {
    module, exports: module.exports, require: requireStub, Buffer, URL,
    process: { env, cwd: () => root, platform: process.platform, version: process.version },
    console: { log() {}, warn() {}, error() {} },
    // Retry delay is a no-op: this suite is about which attempts happen.
    setTimeout: fn => { fn(); return 0 }, clearTimeout() {},
    __filename: path.join(projectRoot, 'server', 'index.ts'), __dirname: path.join(projectRoot, 'server'),
  }, { filename: 'face-engine.ts', timeout: 10000 })
  const api = module.exports
  const modelsDir = path.join(root, 'data', 'models')
  const leftovers = () => fs.existsSync(modelsDir)
    ? fs.readdirSync(modelsDir).filter(name => name.endsWith('.part') || name.endsWith('.zip'))
    : []
  return { api, urls, modelsDir, root, leftovers }
}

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

// The route is bundled with its local imports replaced, so the HTTP contract
// can be driven without starting a server or reaching the network.
function loadDownloadRoute(state, guard = true) {
  const handlers = {}
  const app = {
    get: () => {}, put: () => {}, delete: () => {},
    post: (route, handler) => { handlers[route] = handler },
  }
  const started = []
  const bundled = esbuild.buildSync({
    entryPoints: [path.join(projectRoot, 'server', 'routes', 'people', 'people-engine.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
    external: ['../../app', '../../core/face-pipeline', '../../core/face-settings',
      '../../core/face-engine', '../../core/face-recluster', '../people'],
    write: false, logLevel: 'silent',
  }).outputFiles[0].text
  const fakeEngine = {
    getFaceModelStatus: () => ({ state }),
    ensureFaceModels: options => { started.push(options); return Promise.resolve() },
    importModelPackage() {},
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
  const handler = handlers['/api/faces/engine/model-download']
  assert.equal(typeof handler, 'function')
  const post = (body = {}) => {
    const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this }, json(value) { this.body = value } }
    handler({ body }, response)
    return response
  }
  return { post, started }
}

test('the download endpoint refuses a concurrent download with 409', () => {
  const { post, started } = loadDownloadRoute('downloading')
  const refused = post()
  assert.equal(refused.statusCode, 409)
  assert.match(refused.body.error, /in flight/)
  assert.deepEqual(started.length, 0, 'a conflict starts no second writer')
})

test('the download endpoint is a no-op when weights are ready, unless forced', () => {
  const plain = loadDownloadRoute('ready')
  assert.equal(plain.post().statusCode, 200)
  assert.equal(plain.started.length, 0)

  const forced = loadDownloadRoute('ready')
  assert.equal(forced.post({ force: true }).statusCode, 200)
  assert.deepEqual(forced.started.map(entry => entry.force), [true])
})

test('the download endpoint starts a fresh attempt after a failure', () => {
  const { post, started } = loadDownloadRoute('error')
  assert.equal(post().statusCode, 200)
  assert.deepEqual(started.map(entry => entry.force), [false])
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
