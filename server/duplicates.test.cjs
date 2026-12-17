'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath } = require('node:url')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
// Exercise actual routes without starting the production listener or loading its data.
const compiledServer = require('./server-bundle.cjs')
const duplicateRoute = '/api/video-duplicates'
const duplicateRefreshRoute = `${duplicateRoute}/refresh`
const duplicateStateRoute = `${duplicateRoute}/state`
const duplicateCheckRoute = `${duplicateRoute}/check`
const duplicateScopeRoute = `${duplicateRoute}/scope`
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const revealRoute = id => `/api/videos/${encodeURIComponent(id)}/reveal`
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const normalizeGroups = groups => groups.map(group => [...group].sort()).sort((a, b) =>
  JSON.stringify(a).localeCompare(JSON.stringify(b)))
const turn = () => new Promise(resolve => setImmediate(resolve))

async function until(check, message, timeout = 30000) {
  // 30s default: the GitHub windows runner is a slow 2-core VM, and the first
  // CI run showed 5s deadlines exceeded by the engine's real-IO pipeline even
  // on work that completes correctly moments later.
  const deadline = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await turn()
  } while (Date.now() < deadline)
  assert.fail(`Deadline waiting for ${message}`)
}

// All server filesystem calls are fenced to the fixture. Real reads/hashes are
// retained; only scheduling and explicitly injected failures are controlled.
function observeIO(root) {
  const io = {
    reads: [], writes: [], hashes: [], opens: [], metadata: [], violations: [], holds: new Set(),
    metadataHolds: new Set(), failMetadata: new Set(), failReads: new Set(),
    afterRead: null, readOnly: false, activeReads: 0, peakActiveReads: 0, peakOpenFiles: 0,
    get openFiles() { return [...descriptors.values()] },
  }
  const descriptors = new Map()
  const positions = new Map()
  function filePath(value) {
    const file = typeof value === 'number' ? descriptors.get(value)
      : value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? value.toString() : value
    assert.equal(typeof file, 'string', 'IO must have a known fixture path or descriptor')
    const resolved = path.resolve(file)
    const relative = path.relative(root, resolved)
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      io.violations.push(resolved)
      assert.fail(`Server attempted IO outside fixture: ${resolved}`)
    }
    return resolved
  }
  const isMedia = file => /\.(mp4|mkv|mov|webm)$/i.test(file)
  function write(file, method) {
    file = filePath(file)
    // The scan snapshot is derived cache for move detection, not user data.
    if (file === path.join(root, 'data', 'library-snapshot.json')) return
    io.writes.push({ file, method })
    assert.equal(io.readOnly, false, `${method} must not occur during duplicate/reveal requests`)
  }
  function beforeRead(file, method) {
    file = filePath(file)
    if (!isMedia(file)) return []
    io.reads.push({ file, method, bytes: 0 })
    if (io.failReads.has(file)) {
      throw Object.assign(new Error('Injected fixture read failure'), { code: 'EACCES' })
    }
    const holds = [...io.holds].filter(hold => !hold.released && hold.predicate(file, method))
    for (const hold of holds) hold.hits++
    return holds
  }
  function afterRead(file, bytes, position) {
    file = filePath(file)
    if (isMedia(file)) {
      io.reads.push({ file, method: 'bytes', bytes, position })
      io.afterRead?.({ file, bytes, position })
    }
  }
  async function asyncRead(file, method, action) {
    io.activeReads++
    io.peakActiveReads = Math.max(io.peakActiveReads, io.activeReads)
    try {
      const holds = beforeRead(file, method)
      await Promise.all(holds.map(hold => hold.wait))
      return await action()
    } finally { io.activeReads-- }
  }
  function syncRead(file, method, action) {
    assert.equal(beforeRead(file, method).length, 0, 'duplicate binary IO must be asynchronous, not block HTTP')
    return action()
  }
  function readPosition(fd, args) {
    const explicit = typeof args[1] === 'object' && !Buffer.isBuffer(args[1])
      ? args[1].position : args[3]
    return explicit == null ? positions.get(fd) ?? 0 : Number(explicit)
  }
  const mutation = /^(?:write|append|truncate|ftruncate|mkdir|mkdtemp|rm|rmdir|unlink|rename|copyFile|cp|link|symlink|chmod|fchmod|chown|fchown|lchown|utimes|futimes|lutimes)/
  const metadata = /^(?:stat|lstat|fstat|readdir|access|exists|realpath|readlink)(?:Sync)?$/
  function beforeMetadata(file, method) {
    file = filePath(file)
    io.metadata.push({ file, method })
    if (/^(?:lstat|access)(?:Sync)?$/.test(method) && io.failMetadata.has(file)) {
      throw Object.assign(new Error('Injected fixture metadata rejection'), { code: 'EACCES' })
    }
    const holds = [...io.metadataHolds].filter(hold => !hold.released && hold.predicate(file, method))
    for (const hold of holds) hold.hits++
    return holds
  }
  function prepareOpen(file, flags) {
    filePath(file)
    if (typeof flags === 'string' ? /[wa+]/.test(flags)
      : (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC))) {
      write(file, 'open for writing')
    }
  }
  function remember(fd, file) {
    file = filePath(file)
    descriptors.set(fd, file)
    positions.set(fd, 0)
    if (isMedia(file)) io.opens.push({ file, fd })
    io.peakOpenFiles = Math.max(io.peakOpenFiles, descriptors.size)
  }
  function wrapHandle(handle, file) {
    remember(handle.fd, file)
    const descriptor = handle.fd
    const nativeRead = handle.read.bind(handle)
    // Native FileHandle streams call handle.read. Wrap that method rather than
    // substituting a numeric-fd stream (which changes ownership/close semantics).
    handle.read = async (...args) => {
      const position = readPosition(descriptor, args)
      return asyncRead(file, 'FileHandle.read', async () => {
        const result = await nativeRead(...args)
        positions.set(descriptor, position + result.bytesRead)
        afterRead(file, result.bytesRead, position)
        return result
      })
    }
    return new Proxy(handle, {
      get(target, key) {
        if (key === 'read') return target.read
        if (key === 'readFile') return (...args) => asyncRead(file, 'FileHandle.readFile', async () => {
          const result = await target.readFile(...args)
          afterRead(file, Buffer.byteLength(result), 0)
          return result
        })
        if (key === 'createReadStream') return target.createReadStream.bind(target)
        if (key === 'close') return async () => {
          try { return await target.close() } finally { descriptors.delete(descriptor); positions.delete(descriptor) }
        }
        const value = Reflect.get(target, key, target)
        if (typeof value !== 'function') return value
        if (mutation.test(String(key))) return (...args) => { write(file, String(key)); return value.apply(target, args) }
        if (['stat', 'ref', 'unref', 'on', 'once', 'removeListener'].includes(key)) return value.bind(target)
        return () => assert.fail(`Uninstrumented FileHandle method: ${String(key)}`)
      },
    })
  }
  const observedPromises = new Proxy(fs.promises, {
    get(target, key) {
      if (key === 'open') return async (file, flags, ...args) => {
        prepareOpen(file, flags)
        return wrapHandle(await fs.promises.open(file, flags, ...args), file)
      }
      if (key === 'readFile') return (file, ...args) => asyncRead(file, 'promises.readFile', async () => {
        const result = await fs.promises.readFile(file, ...args)
        afterRead(file, Buffer.byteLength(result), 0)
        return result
      })
      const value = target[key]
      if (typeof value !== 'function') return value
      return async (file, ...args) => {
        filePath(file)
        if (mutation.test(String(key))) {
          write(file, String(key))
          if (/^(rename|copyFile|cp|link|symlink)$/.test(key)) write(args[0], String(key))
        } else {
          assert.match(String(key), metadata, `Uninstrumented promises method: ${String(key)}`)
          await Promise.all(beforeMetadata(file, String(key)).map(hold => hold.wait))
        }
        return value.call(target, file, ...args)
      }
    },
  })
  const observedFs = new Proxy(fs, {
    get(target, key) {
      if (key === 'promises') return observedPromises
      if (key === 'openSync') return (file, flags, ...args) => {
        prepareOpen(file, flags)
        const fd = fs.openSync(file, flags, ...args)
        remember(fd, file)
        return fd
      }
      if (key === 'open') return (file, flags, ...args) => {
        prepareOpen(file, flags)
        const callback = args.pop()
        fs.open(file, flags, ...args, (error, fd) => {
          if (!error) remember(fd, file)
          callback(error, fd)
        })
      }
      if (key === 'closeSync') return fd => {
        filePath(fd)
        try { return fs.closeSync(fd) } finally { descriptors.delete(fd); positions.delete(fd) }
      }
      if (key === 'close') return (fd, callback) => {
        filePath(fd)
        fs.close(fd, error => { descriptors.delete(fd); positions.delete(fd); callback(error) })
      }
      if (key === 'readSync') return (fd, ...args) => syncRead(fd, 'readSync', () => {
        const file = filePath(fd)
        const position = readPosition(fd, args)
        const bytes = fs.readSync(fd, ...args)
        positions.set(fd, position + bytes)
        afterRead(file, bytes, position)
        return bytes
      })
      if (key === 'read') return (fd, ...args) => {
        const callback = args.pop()
        const file = filePath(fd)
        const position = readPosition(fd, args)
        asyncRead(file, 'read', () => new Promise((resolve, reject) => {
          fs.read(fd, ...args, (error, bytes, buffer) => {
            if (error) return reject(error)
            positions.set(fd, position + bytes)
            afterRead(file, bytes, position)
            resolve([bytes, buffer])
          })
        })).then(result => callback(null, ...result), callback)
      }
      if (key === 'readFileSync') return (file, ...args) => syncRead(file, 'readFileSync', () => {
        const result = fs.readFileSync(file, ...args)
        afterRead(file, Buffer.byteLength(result), 0)
        return result
      })
      if (key === 'readFile') return (file, ...args) => {
        const callback = args.pop()
        asyncRead(file, 'readFile', () => fs.promises.readFile(file, ...args)).then(result => {
          afterRead(file, Buffer.byteLength(result), 0)
          callback(null, result)
        }, callback)
      }
      if (key === 'createReadStream') return (file, options = {}) => {
        filePath(file)
        // Passing fs keeps the stream's real open/read/close calls inside this fence.
        return fs.createReadStream(file, { ...options, fs: observedFs })
      }
      const value = target[key]
      if (typeof value !== 'function') return value
      return (file, ...args) => {
        filePath(file)
        if (mutation.test(String(key))) {
          write(file, String(key))
          if (/^(rename|copyFile|cp|link|symlink)(Sync)?$/.test(key)) write(args[0], String(key))
        } else {
          assert.match(String(key), metadata, `Uninstrumented fs method: ${String(key)}`)
          assert.equal(beforeMetadata(file, String(key)).length, 0, 'metadata holds require asynchronous promises IO')
        }
        return value.call(target, file, ...args)
      }
    },
  })
  io.fs = observedFs
  io.promises = observedPromises
  io.crypto = {
    ...crypto,
    createHash(algorithm, options) {
      const hash = crypto.createHash(algorithm, options)
      const entry = { algorithm: algorithm.toLowerCase(), bytes: 0, digest: null }
      io.hashes.push(entry)
      const update = hash.update
      const digest = hash.digest
      hash.update = function (data, encoding) {
        entry.bytes += Buffer.byteLength(data, encoding)
        return update.call(this, data, encoding)
      }
      hash.digest = function (...args) {
        const result = digest.apply(this, args)
        entry.digest = Buffer.isBuffer(result) ? result.toString('hex') : result
        return result
      }
      return hash
    },
  }
  function makeHold(collection, predicate) {
    let resume
    const hold = {
      predicate, hits: 0, released: false,
      wait: new Promise(resolve => { resume = resolve }),
      release() { hold.released = true; resume(); collection.delete(hold) },
    }
    collection.add(hold)
    return hold
  }
  io.hold = predicate => makeHold(io.holds, predicate)
  io.holdMetadata = predicate => makeHold(io.metadataHolds, predicate)
  io.reset = () => {
    for (const entries of [io.reads, io.writes, io.hashes, io.opens, io.metadata]) entries.length = 0
    io.peakActiveReads = io.activeReads
    io.peakOpenFiles = descriptors.size
  }
  return io
}

async function startServer(root, { platform = 'win32', paused = false } = {}) {
  const io = observeIO(root)
  const launches = []
  const launcher = { outcome: 'spawn', hold: false, pending: [] }
  const childProcess = {
    spawn(command, args, options) {
      const record = { command, args: Array.from(args ?? []), options: { ...options } }
      launches.push(record)
      if (launcher.outcome === 'throw') throw new Error('Injected synchronous spawn failure')
      const child = new EventEmitter()
      child.unref = () => { record.unref = true }
      const outcome = launcher.outcome
      const complete = () => {
        if (outcome === 'error') child.emit('error', Object.assign(new Error('Injected spawn error'), { code: 'ENOENT' }))
        else child.emit('spawn')
      }
      if (launcher.hold) launcher.pending.push(complete)
      else setImmediate(complete)
      return child
    },
  }
  // Every other process API is forbidden, including exec/execFile/fork.
  for (const method of ['exec', 'execSync', 'execFile', 'execFileSync', 'fork', 'spawnSync']) {
    childProcess[method] = () => assert.fail(`Forbidden process API: ${method}`)
  }
  let app
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(app, undefined)
    app = express(...args)
    app.listen = () => app
    return app
  }, express)
  const isolatedProcess = makeIsolatedProcess( {
    cwd: { value: () => root }, platform: { value: platform },
    env: { value: { ...process.env, SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows',
      VIDEOVAULT_DUPLICATES_PAUSED: paused ? '1' : '0' } },
  })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (['fs', 'node:fs'].includes(id)) return io.fs
      if (['fs/promises', 'node:fs/promises'].includes(id)) return io.promises
      if (['crypto', 'node:crypto'].includes(id)) return io.crypto
      if (['child_process', 'node:child_process'].includes(id)) return childProcess
      if (['process', 'node:process'].includes(id)) return isolatedProcess
      return projectRequire(id)
    },
    module, exports: module.exports, __filename: sourcePath, __dirname,
    process: isolatedProcess, Buffer, URL, TextEncoder, TextDecoder, console,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof app, 'function')
  const closeDatabase = typeof module.exports.__closeDatabase === 'function'
    ? module.exports.__closeDatabase
    : null
  const remotes = new Map()
  let requestNumber = 0
  let requestedDuplicates = false
  const server = http.createServer((req, res) => {
    const remote = remotes.get(req.headers['x-fixture-request'])
    remotes.delete(req.headers['x-fixture-request'])
    delete req.headers['x-fixture-request']
    if (remote) Object.defineProperty(req.socket, 'remoteAddress', { value: remote })
    app(req, res)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const harness = {
    io, launches, launcher, origin: `http://127.0.0.1:${port}`,
    state: module.exports.__test,
    request(method, route, body, { headers = {}, remoteAddress, rawBody } = {}) {
      if ([duplicateRoute, duplicateRefreshRoute, duplicateStateRoute, duplicateCheckRoute, duplicateScopeRoute].includes(route.split('?')[0])) requestedDuplicates = true
      return new Promise((resolve, reject) => {
        const payload = rawBody === undefined ? (body === undefined ? undefined : JSON.stringify(body)) : rawBody
        const key = String(++requestNumber)
        if (remoteAddress) remotes.set(key, remoteAddress)
        const req = http.request({
          hostname: '127.0.0.1', port, path: route, method, agent: false,
          headers: { ...(payload === undefined ? {} : {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          }), ...headers, 'x-fixture-request': key },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            try {
              const text = Buffer.concat(chunks).toString('utf8')
              resolve({ status: res.statusCode, body: res.headers['content-type']?.includes('application/json')
                ? JSON.parse(text) : text })
            } catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        // 30s: the GitHub windows runner hashes full files inside these
        // requests on a slow 2-core VM — 5s produced a wall of bogus timeouts
        // in the first CI run.
        req.setTimeout(30000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
    async stop() {
      if (typeof closeDatabase === "function") closeDatabase()
      io.afterRead = null
      for (const hold of [...io.holds, ...io.metadataHolds]) hold.release()
      for (const complete of launcher.pending.splice(0)) complete()
      try {
        if (requestedDuplicates) {
          // Drain only already requested work. Never use fullSnapshot/check(all)
          // here: cleanup must not silently expand a visible-only IO scope.
          const resumed = await harness.request('POST', duplicateStateRoute, { paused: false })
          assert.deepEqual(resumed, { status: 200, body: { success: true, data: { paused: false, prefixMb: 0 } } })
          await until(async () => {
            const response = await harness.request('POST', duplicateRefreshRoute, {})
            assert.equal(response.status, 200)
            return !response.body.data.running && !response.body.data.paused
          }, 'unpaused requested work to finish before fixture cleanup')
        }
        await until(() => io.activeReads === 0 && io.openFiles.length === 0,
          'all reads and cancelled-worker handles to close before fixture cleanup')
      } finally {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })
      }
      assert.deepEqual(io.violations, [], 'no server IO may escape the fixture')
    },
  }
  return harness
}

// The SQLite file may legitimately change bytes across checkpoints and
// restarts; every other byte and mtime is compared, ignoring atime.
function withoutDbFiles(entries) {
  return entries.filter(entry => {
    const rel = entry.path.split(path.sep).join('/')
    return rel !== 'data' && !/^data\/videovault\.db/.test(rel)
  })
}

function diskState(root) {
  const entries = []
  function visit(file) {
    const stat = fs.lstatSync(file, { bigint: true })
    const entry = { path: path.relative(root, file), mtime: String(stat.mtimeNs), mode: String(stat.mode) }
    assert.equal(stat.isSymbolicLink(), false, 'fixtures never follow external symlinks')
    if (stat.isFile()) { entry.size = String(stat.size); entry.hash = sha256(fs.readFileSync(file)) }
    entries.push(entry)
    if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name))
  }
  visit(root)
  return entries
}

async function fixture(t, files = {}, options = {}) {
  // Normalize to the REAL long path: GitHub windows runners expose TEMP with an
  // 8.3 short segment (C:\Users\RUNNER~1\...), and the engine keys video ids,
  // hashes and census rows by path strings — short/long forms must not diverge
  // between this fixture process and the isolated server process.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-duplicates-')))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const paths = {}
  for (const [relative, bytes] of Object.entries(files)) {
    const file = path.join(root, relative)
    assert.ok(!path.relative(root, file).startsWith('..'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, bytes)
    // Exact old timestamps expose even rewrites of identical bytes; no sleeps.
    fs.utimesSync(file, new Date('2001-01-01'), new Date('2001-01-01'))
    paths[relative] = file
  }
  const withoutDataDir = entries => entries.filter(entry => {
    const rel = entry.path.split(path.sep).join('/')
    return rel !== '' && rel !== 'data' && !rel.startsWith('data/')
  })
  const beforeStartup = withoutDataDir(diskState(root))
  server = await startServer(root, options)
  assert.deepEqual(withoutDataDir(diskState(root)), beforeStartup,
    'cold startup must not write anything outside data/')
  const f = {
    root, paths, ids: {}, dataFile: path.join(root, 'data', 'app-data.json'),
    get io() { return server.io }, get launches() { return server.launches },
    get launcher() { return server.launcher }, get origin() { return server.origin },
    request: (...args) => server.request(...args),
    async api(method, route, body, status = 200, requestOptions) {
      const response = await server.request(method, route, body, requestOptions)
      assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
      assert.equal(response.body.success, status < 400)
      return response.body.data
    },
    async snapshot() {
      // Scheduling and group validation moved off the read: the host-only POST
      // is what indexes the library, the plain GET only reports the run.
      const data = await f.api('POST', duplicateRefreshRoute, {})
      assertDuplicateShape(data)
      return data
    },
    async check(generation, selection, requestOptions) {
      const response = await f.request('POST', duplicateCheckRoute, { generation, ...selection }, requestOptions)
      assert.deepEqual(response, { status: 200, body: { success: true, data: { generation } } })
    },
    async setScope(generation, videoIds, resume = false, requestOptions) {
      const data = await f.api('POST', duplicateScopeRoute,
        { generation, videoIds, ...(resume ? { resume: true } : {}) }, 200, requestOptions)
      assert.deepEqual(Object.keys(data).sort(), ['generation', 'paused'])
      assert.match(data.generation, uuidPattern)
      assert.equal(typeof data.paused, 'boolean')
      return data
    },
    // Legacy full-library regressions explicitly opt in; snapshot()/finish()
    // below remain native GET-only and never enqueue work for scope tests.
    async fullSnapshot() {
      const indexed = await until(async () => {
        const data = await f.snapshot()
        return data.generation && data
      }, 'indexed duplicate generation')
      if (indexed.scope === 'all') return indexed
      await f.check(indexed.generation, { all: true })
      const data = await f.snapshot()
      assert.equal(data.generation, indexed.generation)
      assert.equal(data.scope, 'all')
      return data
    },
    async setPaused(paused, requestOptions) {
      const response = await f.request('POST', duplicateStateRoute, { paused }, requestOptions)
      assert.deepEqual(response, { status: 200, body: { success: true, data: { paused, prefixMb: 0 } } })
    },
    async finish() {
      // A completed response must already contain the final groups. Do not mask
      // a stale-groups/final-progress race by polling for the expected groups.
      return until(async () => {
        const data = await f.snapshot()
        return data.generation && !data.running && !data.paused && data
      }, 'unpaused requested duplicate completion')
    },
    async finishAll() {
      return until(async () => {
        const data = await f.fullSnapshot()
        return !data.running && !data.paused && data
      }, 'explicit full-library duplicate completion')
    },
    readData: () => JSON.parse(JSON.stringify(server.state.getState())),
    get state() { return server.state },
    async restart() { await server.stop(); server = await startServer(root, options) },
    async readOnly(action) {
      server.io.reset()
      // The SQLite file is a derived cache of the in-memory state and may
      // follow snapshot rebuilds; source media and image caches must not move.
      const relevant = entries => withoutDbFiles(entries)
      const before = relevant(diskState(root))
      server.io.readOnly = true
      try { return await action() } finally {
        server.io.readOnly = false
        assert.deepEqual(server.io.writes, [], 'feature requests must make zero writes, even identical saves')
        assert.deepEqual(relevant(diskState(root)), before, 'all source/data bytes and mtimes must remain stable')
      }
    },
    async add(relative) { return f.api('POST', '/api/scan-paths', { path: path.join(root, relative) }) },
    async remove(relative) { return f.api('DELETE', '/api/scan-paths', { path: path.join(root, relative) }) },
  }
  for (const dir of options.scanPaths ?? [...new Set(Object.keys(files).map(file => file.split('/')[0]))]) {
    await f.add(dir)
  }
  if (Object.keys(files).length) {
    const catalog = await f.api('GET', '/api/videos')
    for (const [relative, file] of Object.entries(paths)) {
      const video = catalog.videos.find(video => video.path === file)
      if (video) f.ids[relative] = video.id
    }
  }
  return f
}

function assertDuplicateShape(data) {
  assert.deepEqual(Object.keys(data).sort(),
    ['deferred', 'failed', 'generation', 'groups', 'libraryTotal', 'paused', 'prefixMb', 'processed', 'running', 'scope', 'total'])
  assert.equal(typeof data.generation, 'string')
  if (data.generation !== '') assert.match(data.generation, uuidPattern)
  assert.ok(['visible', 'filtered', 'all'].includes(data.scope))
  assert.equal(typeof data.running, 'boolean')
  assert.equal(typeof data.paused, 'boolean')
  assert.equal(data.running && data.paused, false, 'paused workers are not reported as running')
  for (const key of ['processed', 'total', 'failed', 'deferred', 'libraryTotal', 'prefixMb']) {
    assert.ok(Number.isInteger(data[key]) && data[key] >= 0, key)
  }
  assert.ok(data.processed <= data.total)
  assert.ok(data.failed <= data.processed)
  if (data.total === 0) assert.equal(data.running, false, 'an empty queue is never running')
  if (!data.running && !data.paused) {
    // Deferred files are queued for the next run, so a finished run has
    // accounted for every file across both buckets.
    assert.equal(data.processed + data.deferred, data.total, 'completed jobs account for every queued file')
  }
  assert.ok(Array.isArray(data.groups))
  const seen = new Set()
  for (const group of data.groups) {
    assert.ok(Array.isArray(group) && group.length >= 2)
    for (const id of group) {
      assert.equal(typeof id, 'string')
      assert.match(id, /^v_[a-z0-9]{1,16}$/)
      assert.equal(seen.has(id), false, 'one active ID occurs once, including overlapping scan roots')
      seen.add(id)
    }
  }
}
function assertGroups(f, data, groups) {
  assert.deepEqual(normalizeGroups(data.groups), normalizeGroups(groups.map(group => group.map(name => {
    assert.ok(f.ids[name], `known scanner ID for ${name}`)
    return f.ids[name]
  }))))
}
const pair = { 'library/first.mp4': 'equal fixture bytes', 'library/renamed.mkv': 'equal fixture bytes' }
const sampleBytes = 64 * 1024
const fullChunkBytes = 256 * 1024
const readStarts = io => io.reads.filter(read => read.method !== 'bytes').length

function assertNoMediaIO(io) {
  assert.deepEqual(io.reads, [], 'no media read, including attempted/zero-byte reads')
  assert.deepEqual(io.opens, [], 'no media handle is opened')
  assert.deepEqual(io.hashes, [], 'no sample or full hash is created')
}
function assertIdleVisible(data, libraryTotal, paused = false) {
  assertDuplicateShape(data)
  assert.match(data.generation, uuidPattern)
  assert.deepEqual(data, { generation: data.generation, scope: 'visible', libraryTotal,
    groups: [], running: false, paused, prefixMb: 0, processed: 0, total: 0, failed: 0, deferred: 0 })
}
function assertIdleFiltered(data, libraryTotal, paused = false) {
  assertDuplicateShape(data)
  assert.match(data.generation, uuidPattern)
  assert.deepEqual(data, { generation: data.generation, scope: 'filtered', libraryTotal,
    groups: [], running: false, paused, prefixMb: 0, processed: 0, total: 0, failed: 0, deferred: 0 })
}
async function assertStaleDuplicateControls(f, generation, id) {
  for (const [route, selection] of [
    [duplicateCheckRoute, { videoIds: [id] }],
    [duplicateCheckRoute, { all: true }],
    [duplicateScopeRoute, { videoIds: [id] }],
    [duplicateScopeRoute, { videoIds: [], resume: true }],
  ]) {
    const response = await f.request('POST', route, { generation, ...selection })
    assert.equal(response.status, 409, `${route} must reject the obsolete generation`)
    assert.equal(response.body.success, false)
  }
}
function assertReadFiles(f, names) {
  const expected = names.map(name => f.paths[name]).sort()
  assert.deepEqual([...new Set(f.io.reads.map(read => read.file))].sort(), expected,
    'real reads are limited to exactly the requested size buckets')
  assert.deepEqual([...new Set(f.io.opens.map(open => open.file))].sort(), expected)
}
function assertSmallFileHashes(f, files) {
  assertReadFiles(f, Object.keys(files))
  assert.deepEqual(f.io.hashes.map(hash => [hash.algorithm, hash.bytes, hash.digest]).sort(),
    Object.values(files).map(bytes => ['sha256', Buffer.byteLength(bytes), sha256(bytes)]).sort(),
    'each small file has exactly one real, complete SHA256 confirmation')
  for (const [name, bytes] of Object.entries(files)) {
    assert.equal(f.io.opens.filter(open => open.file === f.paths[name]).length, 1)
    assert.equal(f.io.reads.filter(read => read.file === f.paths[name]).reduce((sum, read) => sum + read.bytes, 0),
      Buffer.byteLength(bytes), 'no completed file is reread')
  }
}
const visibleBucket = {
  'left/visible.mp4': 'A'.repeat(31),
  'left/offscreen.mkv': 'A'.repeat(31),
  'other/renamed.mov': 'A'.repeat(31),
  'other/visible.mp4': 'B'.repeat(31), // Same basename and size are not proof.
}
const remainingBucket = {
  'left/unrequested.mp4': 'C'.repeat(73),
  'other/unrequested.webm': 'C'.repeat(73),
}
const scopedFiles = { ...visibleBucket, ...remainingBucket, 'left/singleton.mp4': 'unique' }
const visibleCopies = Object.keys(visibleBucket).slice(0, 3)
const remainingCopies = Object.keys(remainingBucket)

async function holdNextDuplicateRead(f, file, stage, start = () => f.fullSnapshot()) {
  let hold
  f.io.afterRead = event => {
    if (event.file !== file || event.bytes !== (stage === 'sample' ? sampleBytes : fullChunkBytes)) return
    // Install before the completed read returns, so the next sample/stream
    // prefetch cannot outrun the HTTP pause request.
    f.io.afterRead = null
    hold = f.io.hold(candidate => candidate === file)
  }
  try {
    await start()
    await until(() => hold?.hits > 0, `held ${stage} read after a real first chunk`)
    return hold
  } catch (error) {
    f.io.afterRead = null
    hold?.release()
    throw error
  }
}

async function assertPausedStable(f, expected) {
  assert.equal(expected.paused, true)
  assert.equal(expected.running, false)
  // Native polls never add work, even when used with visible-only queues.
  // HTTP round-trips give in-flight stream prefetch time to drain without sleeps.
  for (let i = 0; i < 4; i++) assert.deepEqual(await f.snapshot(), expected)
  await until(() => f.io.activeReads === 0, 'paused in-flight reads to settle')
  const reads = [...f.io.reads]
  const hashes = f.io.hashes.map(hash => ({ ...hash }))
  const opens = [...f.io.opens]
  for (let i = 0; i < 4; i++) {
    await f.api('GET', '/api/videos')
    assert.deepEqual(await f.snapshot(), expected)
  }
  assert.deepEqual(f.io.reads, reads, 'paused reads stabilize after bounded prefetch')
  assert.deepEqual(f.io.hashes, hashes, 'paused workers stop hashing and publishing digests')
  assert.deepEqual(f.io.opens, opens, 'paused polls do not reopen media')
}

function assertExplorer(call, file) {
  assert.ok(call, 'one fake Explorer child was spawned')
  const command = call.command.replaceAll('/', '\\').toLowerCase()
  assert.ok(['explorer.exe', 'c:\\windows\\explorer.exe'].includes(command), `fixed Explorer executable, not ${call.command}`)
  assert.equal(call.options.shell, false, 'never interpret source filenames as shell commands')
  assert.equal(call.options.windowsVerbatimArguments, true, 'preserve Explorer-specific quoting without a shell')
  assert.deepEqual(call.args, [`/select,"${file}"`], 'Explorer receives one quoted server-resolved path including commas and Unicode')
  assert.notEqual(call.command, file, 'the media source must never be executed')
}
async function rejectReveal(f, id, status, requestOptions, body = {}) {
  const count = f.launches.length
  await f.readOnly(() => f.api('POST', revealRoute(id), body, status, requestOptions))
  assert.equal(f.launches.length, count, 'rejected reveal must not start a process')
}

// Demand-driven contract tests intentionally never call fullSnapshot/finishAll.
test('startup, catalog access and repeated native GETs index metadata with zero binary IO', async t => {
  const f = await fixture(t, scopedFiles)
  assertNoMediaIO(f.io)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    assertIdleVisible(indexed, 7)
    const polls = await Promise.all(Array.from({ length: 12 }, () => f.snapshot()))
    for (const poll of polls) assert.deepEqual(poll, indexed)
    for (let i = 0; i < 4; i++) {
      assert.equal((await f.api('GET', '/api/videos')).total, 7)
      await f.setPaused(false) // Resume without intent must not mean "scan all".
      assert.deepEqual(await f.finish(), indexed)
    }
    assert.ok(f.io.metadata.some(entry => entry.method === 'readdir'), 'the fixture actually indexes the library')
    assertNoMediaIO(f.io)
  })
  const oldIO = f.io
  await f.restart()
  assertNoMediaIO(oldIO) // Also verifies stop() never secretly opts into all.
  assertNoMediaIO(f.io)
})

test('one visible ID hashes its entire size bucket across roots, never another bucket or singleton', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    assertIdleVisible(indexed, 7)
    assertNoMediaIO(f.io)
    await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
    const complete = await f.finish()
    assert.equal(complete.generation, indexed.generation)
    assert.equal(complete.scope, 'visible')
    assert.equal(complete.libraryTotal, 7)
    assert.equal(complete.total, 4)
    assert.equal(complete.processed, 4)
    assert.equal(complete.failed, 0)
    assertGroups(f, complete, [visibleCopies])
    assertSmallFileHashes(f, visibleBucket)
    // The two unrequested copies are the same size as each other, but in a
    // different byte-size bucket; neither their names nor cached metadata opt in.
    const reads = [...f.io.reads]
    const hashes = f.io.hashes.map(hash => ({ ...hash }))
    for (let i = 0; i < 6; i++) assert.deepEqual(await f.snapshot(), complete)
    assert.deepEqual(f.io.reads, reads)
    assert.deepEqual(f.io.hashes, hashes)
  })
  const oldIO = f.io
  const reads = [...oldIO.reads]
  await f.restart()
  assert.deepEqual(oldIO.reads, reads, 'cleanup must not read the unrequested duplicate bucket')
  assertNoMediaIO(f.io)
})

test('unknown valid IDs are ignored and requesting a singleton counts it without hashing', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    await f.check(indexed.generation, { videoIds: ['v_unknown', 'v_unknown'] })
    assert.deepEqual(await f.finish(), indexed)
    await f.check(indexed.generation, { videoIds: [f.ids['left/singleton.mp4'], 'v_unknown'] })
    const complete = await f.finish()
    assert.deepEqual(complete, { ...indexed, processed: 1, total: 1 })
    assertNoMediaIO(f.io)
    for (let i = 0; i < 4; i++) assert.deepEqual(await f.snapshot(), complete)
    assertNoMediaIO(f.io)
  })
})

test('same-generation duplicate IDs and concurrent checks share one serial worker', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    const hold = f.io.hold(() => true)
    try {
      await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
      await until(() => hold.hits > 0, 'visible worker to reach held real IO')
      const before = await f.snapshot()
      assert.equal(before.running, true)
      assert.equal(before.total, 4)
      await Promise.all(Array.from({ length: 12 }, (_, i) => f.check(indexed.generation, {
        videoIds: [f.ids[visibleCopies[i % visibleCopies.length]], f.ids['left/visible.mp4'], 'v_unknown'],
      })))
      for (const poll of await Promise.all(Array.from({ length: 6 }, () => f.snapshot()))) {
        assert.deepEqual(poll, before)
      }
      assert.equal(hold.hits, 1)
      assert.equal(f.io.activeReads, 1)
      assert.equal(f.io.opens.length, 1)
      assert.equal(f.io.hashes.length, 1)
    } finally { hold.release() }
    const result = await f.finish()
    assertGroups(f, result, [visibleCopies])
    assert.equal(result.total, 4)
    assert.equal(f.io.peakActiveReads, 1)
    assert.equal(f.io.peakOpenFiles, 1)
    assertSmallFileHashes(f, visibleBucket)
  })
})

test('completed visible work accepts a new bucket without losing groups or rereading cached files', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  await f.readOnly(async () => {
    await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
    assertGroups(f, await f.finish(), [visibleCopies])
  })
  await f.readOnly(async () => {
    const previous = await f.snapshot()
    await f.check(indexed.generation, { videoIds: [f.ids['other/renamed.mov'], f.ids['left/visible.mp4']] })
    assert.deepEqual(await f.finish(), previous)
    assertNoMediaIO(f.io)
    const hold = f.io.hold(() => true)
    try {
      await f.check(indexed.generation, { videoIds: [f.ids[remainingCopies[0]]] })
      await until(() => hold.hits > 0, 'new bucket after completed work')
      const pending = await f.snapshot()
      assert.equal(pending.generation, indexed.generation)
      assert.equal(pending.scope, 'visible')
      assert.equal(pending.total, 6)
      assert.equal(pending.processed, 4)
      assertGroups(f, pending, [visibleCopies])
    } finally { hold.release() }
    const complete = await f.finish()
    assertGroups(f, complete, [visibleCopies, remainingCopies])
    assert.equal(complete.processed, 6)
    assert.equal(complete.total, 6)
    assertSmallFileHashes(f, remainingBucket)
    const reads = [...f.io.reads]
    for (let i = 0; i < 4; i++) assert.deepEqual(await f.snapshot(), complete)
    assert.deepEqual(f.io.reads, reads)
  })
})

test('a bucket appended during active IO is drained without another worker or dropped work', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    const hold = f.io.hold(() => true)
    try {
      await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
      await until(() => hold.hits > 0, 'first bucket held while appending the queue')
      await Promise.all(Array.from({ length: 6 }, () => f.check(indexed.generation, {
        videoIds: [f.ids[remainingCopies[0]], f.ids[remainingCopies[1]]],
      })))
      const pending = await f.snapshot()
      assert.equal(pending.generation, indexed.generation)
      assert.equal(pending.total, 6)
      assert.equal(pending.processed, 0)
      assert.equal(pending.running, true)
      assertGroups(f, pending, [])
      assert.equal(hold.hits, 1, 'appending a different bucket cannot start a concurrent reader')
      assert.equal(f.io.opens.length, 1)
    } finally { hold.release() }
    const result = await f.finish()
    assertGroups(f, result, [visibleCopies, remainingCopies])
    assert.equal(result.processed, 6)
    assert.equal(result.total, 6)
    assert.equal(f.io.peakActiveReads, 1)
    assert.equal(f.io.peakOpenFiles, 1)
    assertSmallFileHashes(f, { ...visibleBucket, ...remainingBucket })
  })
})

test('visible requests enqueue while paused with zero IO and resume only that bucket', async t => {
  const f = await fixture(t, scopedFiles, { paused: true })
  assertNoMediaIO(f.io)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    assertIdleVisible(indexed, 7, true)
    await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
    const queued = await f.snapshot()
    assert.deepEqual(queued, { ...indexed, total: 4 })
    await assertPausedStable(f, queued)
    assertNoMediaIO(f.io)
    await f.setPaused(false)
    const complete = await f.finish()
    assertGroups(f, complete, [visibleCopies])
    assert.equal(complete.scope, 'visible')
    assert.equal(complete.total, 4)
    assertSmallFileHashes(f, visibleBucket)
  })
})

test('manual all adds remaining buckets, respects pause and retains completed visible hashes', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  await f.readOnly(async () => {
    await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
    assertGroups(f, await f.finish(), [visibleCopies])
    await f.setPaused(true)
  })
  await f.readOnly(async () => {
    const before = await f.snapshot()
    await f.check(indexed.generation, { all: true })
    const queued = await f.snapshot()
    assert.deepEqual(queued, { ...before, scope: 'all', total: 7 })
    await Promise.all(Array.from({ length: 6 }, () => f.check(indexed.generation, { all: true })))
    await f.check(indexed.generation, { videoIds: [f.ids[remainingCopies[0]]] })
    await assertPausedStable(f, queued)
    assertNoMediaIO(f.io)
    await f.setPaused(false)
    const complete = await f.finish()
    assert.equal(complete.generation, indexed.generation)
    assert.equal(complete.scope, 'all', 'a later visible request never downgrades manual all')
    assert.equal(complete.total, 7)
    assert.equal(complete.processed, 7)
    assertGroups(f, complete, [visibleCopies, remainingCopies])
    assertSmallFileHashes(f, remainingBucket)
  })
  await f.readOnly(async () => {
    const complete = await f.snapshot()
    await f.check(indexed.generation, { all: true })
    assert.deepEqual(await f.finish(), complete)
    assertNoMediaIO(f.io)
  })
})

test('check uses the indexed snapshot, not a fresh directory traversal, and inherits only requested buckets', async t => {
  const f = await fixture(t, scopedFiles, { paused: true })
  const indexed = await f.snapshot()
  const additions = {
    'left/new-copy.mp4': visibleBucket['left/visible.mp4'],
    'left/new-unrequested.mp4': 'D'.repeat(97),
    'other/new-unrequested.mkv': 'D'.repeat(97),
  }
  for (const [name, bytes] of Object.entries(additions)) {
    f.paths[name] = path.join(f.root, name)
    fs.writeFileSync(f.paths[name], bytes)
  }
  await f.readOnly(async () => {
    await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false,
      'POST must use the already indexed snapshot even when disk contents have changed')
    assertNoMediaIO(f.io)
    const replacement = await f.snapshot()
    assert.notEqual(replacement.generation, indexed.generation)
    assert.equal(replacement.scope, 'visible')
    assert.equal(replacement.total, 5, 'only the previously requested size bucket is inherited')
    assert.equal(replacement.libraryTotal, 10)
    assert.equal(replacement.paused, true)
    assertNoMediaIO(f.io)
    const stale = await f.request('POST', duplicateCheckRoute, { generation: indexed.generation, all: true })
    assert.equal(stale.status, 409)
    const catalog = await f.api('GET', '/api/videos')
    f.ids['left/new-copy.mp4'] = catalog.videos.find(video => video.path === f.paths['left/new-copy.mp4']).id
    await f.setPaused(false)
    const complete = await f.finish()
    assertGroups(f, complete, [[...visibleCopies, 'left/new-copy.mp4']])
    assert.equal(complete.generation, replacement.generation)
    assertSmallFileHashes(f, { ...visibleBucket, 'left/new-copy.mp4': additions['left/new-copy.mp4'] })
  })
})

test('a new generation inherits visible intent and stat-keyed hashes without opting into other buckets', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  await f.readOnly(async () => {
    await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
    assertGroups(f, await f.finish(), [visibleCopies])
  })
  const name = 'left/new-copy.mp4'
  f.paths[name] = path.join(f.root, name)
  fs.writeFileSync(f.paths[name], visibleBucket['left/visible.mp4'])
  const catalog = await f.api('GET', '/api/videos')
  f.ids[name] = catalog.videos.find(video => video.path === f.paths[name]).id
  await f.readOnly(async () => {
    const complete = await f.finish() // GET only: previous explicit intent survives a metadata change.
    assert.notEqual(complete.generation, indexed.generation)
    assert.equal(complete.scope, 'visible')
    assert.equal(complete.libraryTotal, 8)
    assert.equal(complete.total, 5)
    assertGroups(f, complete, [[...visibleCopies, name]])
    assertSmallFileHashes(f, { [name]: visibleBucket['left/visible.mp4'] })
    const response = await f.request('POST', duplicateCheckRoute, { generation: indexed.generation, all: true })
    assert.equal(response.status, 409)
    assert.deepEqual(await f.snapshot(), complete)
  })
})

test('a vanished requested ID does not turn its offscreen bucket members into inherited intent', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
  assertGroups(f, await f.finish(), [visibleCopies])
  fs.unlinkSync(f.paths['left/visible.mp4'])
  await f.readOnly(async () => {
    const replacement = await f.finish()
    assert.notEqual(replacement.generation, indexed.generation)
    assertIdleVisible(replacement, 6)
    assertNoMediaIO(f.io)
    await f.check(replacement.generation, { videoIds: [f.ids['left/offscreen.mkv']] })
    const complete = await f.finish()
    assertGroups(f, complete, [visibleCopies.slice(1)])
    assert.equal(complete.total, 3)
    assertNoMediaIO(f.io) // Still-valid stat keys survive the membership change.
  })
})

test('manual all intent survives a metadata-only generation change without rereading completed files', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  await f.check(indexed.generation, { all: true })
  assertGroups(f, await f.finish(), [visibleCopies, remainingCopies])
  const additions = { 'left/later.mp4': 'Z'.repeat(101), 'other/later.mkv': 'Z'.repeat(101) }
  for (const [name, bytes] of Object.entries(additions)) {
    f.paths[name] = path.join(f.root, name)
    fs.writeFileSync(f.paths[name], bytes)
  }
  const catalog = await f.api('GET', '/api/videos')
  for (const name of Object.keys(additions)) f.ids[name] = catalog.videos.find(video => video.path === f.paths[name]).id
  await f.readOnly(async () => {
    const complete = await f.finish()
    assert.notEqual(complete.generation, indexed.generation)
    assert.equal(complete.scope, 'all')
    assert.equal(complete.total, 9)
    assert.equal(complete.libraryTotal, 9)
    assertGroups(f, complete, [visibleCopies, remainingCopies, Object.keys(additions)])
    assertSmallFileHashes(f, additions)
  })
})

for (const scope of ['visible', 'all']) {
  test(`removing a root clears ${scope} intent, rejects the old generation and preserves retained stat-keyed hashes`, async t => {
    const f = await fixture(t, scopedFiles)
    const indexed = await f.snapshot()
    await f.check(indexed.generation, scope === 'all' ? { all: true } : { videoIds: [f.ids['left/visible.mp4']] })
    await f.finish()
    await f.remove('other')
    await f.readOnly(async () => {
      // No intervening GET: the root mutation must invalidate POST immediately.
      for (const selection of [{ all: true }, { videoIds: [f.ids['other/renamed.mov']] }]) {
        const stale = await f.request('POST', duplicateCheckRoute, { generation: indexed.generation, ...selection })
        assert.equal(stale.status, 409)
      }
      const replacement = await f.snapshot()
      assert.notEqual(replacement.generation, indexed.generation)
      assertIdleVisible(replacement, 4)
      await f.check(replacement.generation, { videoIds: [f.ids['other/renamed.mov']] })
      await f.setPaused(false)
      assert.deepEqual(await f.finish(), replacement, 'a removed but syntactically valid ID is ignored')
      assertNoMediaIO(f.io)
      await f.check(replacement.generation, { videoIds: [f.ids['left/visible.mp4']] })
      const complete = await f.finish()
      assertGroups(f, complete, [['left/visible.mp4', 'left/offscreen.mkv']])
      assert.equal(complete.total, 2)
      assert.equal(complete.scope, 'visible')
      assertNoMediaIO(f.io)
      assert.deepEqual(f.io.violations, [])
    })
    await f.add('other')
    await f.readOnly(async () => {
      const readded = await f.snapshot()
      assert.notEqual(readded.generation, indexed.generation, 'readding identical paths cannot resurrect a token')
      assertIdleVisible(readded, 7)
      assertNoMediaIO(f.io)
    })
  })
}

test('restart creates a new UUID, forgets intent and rejects old checks before and after indexing', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  await f.check(indexed.generation, { all: true })
  await f.finish()
  await f.restart()
  assertNoMediaIO(f.io)
  await f.readOnly(async () => {
    const body = { generation: indexed.generation, all: true }
    assert.equal((await f.request('POST', duplicateCheckRoute, body)).status, 409)
    assertNoMediaIO(f.io)
    const replacement = await f.snapshot()
    assertIdleVisible(replacement, 7)
    assert.notEqual(replacement.generation, indexed.generation)
    assert.equal((await f.request('POST', duplicateCheckRoute, body)).status, 409)
    assert.deepEqual(await f.finish(), replacement)
    assertNoMediaIO(f.io)
  })
})

test('metadata rejections count only in explicit all progress, not idle or visible queues', async t => {
  const f = await fixture(t, { ...pair, 'library/unreadable.mp4': 'rejected metadata' })
  const rejected = f.paths['library/unreadable.mp4']
  f.io.failMetadata.add(rejected)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    assertIdleVisible(indexed, indexed.libraryTotal)
    assertNoMediaIO(f.io)
    await f.check(indexed.generation, { videoIds: [f.ids['library/unreadable.mp4']] })
    assert.deepEqual(await f.finish(), indexed)
    assertNoMediaIO(f.io)
    await f.check(indexed.generation, { videoIds: [f.ids['library/first.mp4']] })
    const visible = await f.finish()
    assert.equal(visible.total, 2)
    assert.equal(visible.processed, 2)
    assert.equal(visible.failed, 0)
    assertGroups(f, visible, [Object.keys(pair)])
    const reads = [...f.io.reads]
    const hashes = f.io.hashes.map(hash => ({ ...hash }))
    await f.check(indexed.generation, { all: true })
    const all = await f.finish()
    assert.equal(all.generation, indexed.generation)
    assert.equal(all.scope, 'all')
    assert.equal(all.total, 3)
    assert.equal(all.processed, 3)
    assert.equal(all.failed, 1)
    assert.equal(all.libraryTotal, indexed.libraryTotal)
    assertGroups(f, all, [Object.keys(pair)])
    assert.deepEqual(f.io.reads, reads)
    assert.deepEqual(f.io.hashes, hashes)
    assertReadFiles(f, Object.keys(pair))
  })
})

test('a root change during held metadata indexing returns the temporary empty generation without media IO', async t => {
  const f = await fixture(t, pair)
  const indexed = await f.snapshot()
  const library = path.join(f.root, 'library')
  const hold = f.io.holdMetadata((file, method) => file === library && method === 'readdir')
  const pending = f.request('POST', duplicateRefreshRoute, {})
  try {
    await until(() => hold.hits > 0, 'metadata traversal held before root removal')
    await f.remove('library')
    const stale = await f.request('POST', duplicateCheckRoute, { generation: indexed.generation, all: true })
    assert.equal(stale.status, 409)
  } finally { hold.release() }
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.body.success, true)
  assertDuplicateShape(response.body.data)
  assert.equal(response.body.data.generation, '')
  assert.deepEqual(response.body.data.groups, [])
  assert.equal(response.body.data.total, 0)
  assert.equal(response.body.data.processed, 0)
  assert.equal(response.body.data.running, false)
  const replacement = await f.snapshot()
  assertIdleVisible(replacement, 0)
  assert.notEqual(replacement.generation, indexed.generation)
  assertNoMediaIO(f.io)
})

test('check before any duplicate index returns 409 and never creates cold app data', async t => {
  const f = await fixture(t)
  await f.readOnly(async () => {
    for (const selection of [{ all: true }, { videoIds: ['v_unknown'] }]) {
      const response = await f.request('POST', duplicateCheckRoute, { generation: crypto.randomUUID(), ...selection })
      assert.equal(response.status, 409)
      assert.equal(response.body.success, false)
    }
    assertNoMediaIO(f.io)
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false,
      'check must not build a missing snapshot on behalf of the caller')
  })
  assert.ok(fs.existsSync(path.join(f.root, 'data', 'videovault.db')), 'the startup database exists')
})

test('GET only reports the run; indexing lives behind an explicit same-origin refresh', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const idle = await f.api('GET', duplicateRoute)
    assertDuplicateShape(idle)
    assert.match(idle.generation, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      'an idle read hands out a bootstrap token instead of an empty generation')
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false,
      'a read must not walk the scan paths')
    assertNoMediaIO(f.io)
    const rejected = await f.request('POST', duplicateRefreshRoute, {}, { headers: { Origin: 'https://attacker.example' } })
    assert.equal(rejected.status, 403)
    assert.equal(rejected.body.success, false)
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false,
      'a rejected refresh must not index the library')
    // A same-origin LAN client drives the same explicit POST: host-only scanning
    // was what left every non-host device with a dead page.
    const refreshed = await f.request('POST', duplicateRefreshRoute, {},
      { remoteAddress: '192.0.2.15', headers: { Origin: f.origin } })
    assert.equal(refreshed.status, 200, refreshed.text)
    const indexed = refreshed.body.data
    assertIdleVisible(indexed, 7)
    assert.deepEqual(await f.api('GET', duplicateRoute), indexed, 'a read answers the run the client scheduled')
    assertNoMediaIO(f.io)
  })
})

test('an idle read hands out a token that lets a LAN client bootstrap the first run', async t => {
  const f = await fixture(t, scopedFiles)
  const idle = await f.api('GET', duplicateRoute)
  assert.equal(idle.libraryTotal, 0)
  assertNoMediaIO(f.io)
  const response = await f.request('POST', duplicateCheckRoute,
    { generation: idle.generation, videoIds: ['v_unknown'] },
    { remoteAddress: '192.0.2.15', headers: { Origin: f.origin } })
  assert.equal(response.status, 200, response.text)
  assert.equal(response.body.data.generation, idle.generation, 'the bootstrap keeps the submitted token')
  const indexed = await f.api('GET', duplicateRoute)
  assertIdleVisible(indexed, 7)
  assert.equal(indexed.generation, idle.generation)
})

test('check rejects invalid bodies, stale generations, cross-origin clients, media types and oversized input without IO', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    const generation = indexed.generation
    const id = f.ids['left/visible.mp4']
    const valid = { generation, videoIds: [id] }
    const outside = path.resolve(f.root, '..', 'not-a-scanned-video.mp4')
    const reject = async (status, body, options) => {
      const response = await f.request('POST', duplicateCheckRoute, body, options)
      assert.equal(response.status, status, `check rejection: ${JSON.stringify(response.body).slice(0, 300)}`)
      assert.deepEqual(await f.snapshot(), indexed, 'invalid requests do not change intent, scope, progress or pause')
      assertNoMediaIO(f.io)
      assert.deepEqual(f.io.violations, [], 'input paths must be rejected before filesystem access')
    }
    for (const selection of [{ all: true }, { videoIds: [id] }]) {
      await reject(409, { generation: crypto.randomUUID(), ...selection })
    }
    for (const body of [
      {}, [], [valid], null,
      { videoIds: [id] }, { all: true }, { generation },
      { ...valid, generation: null }, { ...valid, generation: 1 }, { ...valid, generation: [] },
      { generation, all: false }, { generation, all: 'true' }, { generation, all: 1 },
      { ...valid, all: true }, { ...valid, all: false }, { generation, all: true, videoIds: [] },
      { generation, videoIds: [] }, { generation, videoIds: id }, { generation, videoIds: null },
      { generation, videoIds: {} }, { generation, videoIds: Array(101).fill(id) },
      { ...valid, extra: true }, { ...valid, paused: false },
      { generation, all: true, path: outside }, { ...valid, path: outside },
      { generation, path: outside }, { generation, paths: [outside] },
    ]) await reject(400, body)
    for (const invalidId of [null, false, 1, {}, [], '', 'bad-id', 'v_', 'v_UPPER',
      `v_${'a'.repeat(17)}`, 'v_bad.id', 'v_bad id', '视频', 'v_\u0000',
      '../outside.mp4', '..\\outside.mp4', '/etc/passwd', 'C:\\Windows\\calc.exe',
      outside, f.paths['left/visible.mp4'], 'file:///C:/Windows/calc.exe']) {
      // A valid first ID must not be partially enqueued before validation fails.
      await reject(400, { generation, videoIds: [id, invalidId] })
    }
    for (const origin of ['https://attacker.example', 'http://localhost.attacker.example',
      'http://127.0.0.1.attacker.example', 'http://localhost@attacker.example',
      'null', 'not a URL', `${f.origin}/`, 'file://localhost']) {
      await reject(403, valid, { headers: { Origin: origin } })
    }
    // Same-origin LAN clients may drive checks: the page is a normal feature on
    // every device, and refusing them here is what deadlocked the whole flow.
    for (const remoteAddress of ['192.0.2.15', '::ffff:192.0.2.15', '2001:db8::15']) {
      const response = await f.request('POST', duplicateCheckRoute, { generation, videoIds: ['v_unknown'] },
        { remoteAddress, headers: { Origin: f.origin,
          'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' } })
      assert.equal(response.status, 200, `same-origin LAN check from ${remoteAddress}: ${response.text}`)
      assert.deepEqual(await f.snapshot(), indexed)
      assertNoMediaIO(f.io)
    }
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', '']) {
      await reject(415, valid, { headers: { 'Content-Type': contentType } })
    }
    for (const rawBody of ['{"generation":', 'false', 'null', '']) {
      await reject(400, undefined, { rawBody })
    }
    await reject(413, undefined, { rawBody: JSON.stringify({ ...valid, padding: 'x'.repeat(2 * 1024 * 1024) }) })
    // Query paths cannot bypass the ID-only contract or turn an unknown ID into all.
    for (const query of [`path=${encodeURIComponent(outside)}`, 'all=true']) {
      const response = await f.request('POST', `${duplicateCheckRoute}?${query}`, { generation, videoIds: ['v_unknown'] })
      assert.ok([200, 400].includes(response.status))
      assert.deepEqual(await f.snapshot(), indexed)
      assertNoMediaIO(f.io)
    }
    assert.deepEqual(f.launches, [])
    assert.deepEqual(f.io.violations, [])
  })
})

test('check accepts 100 valid IDs and local socket/origin guards without automatically resuming', async t => {
  const f = await fixture(t, scopedFiles, { paused: true })
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    const videoIds = [f.ids['left/visible.mp4'], ...Array.from({ length: 99 }, (_, i) => `v_unknown${i}`)]
    for (const options of [
      {},
      { remoteAddress: '127.0.0.2', headers: { Origin: f.origin } },
      { remoteAddress: '::ffff:127.0.0.1', headers: { Origin: 'http://localhost:5173' } },
      { remoteAddress: '::1', headers: { Origin: 'https://[::1]:5173', 'Content-Type': 'application/json; charset=utf-8' } },
    ]) {
      await f.check(indexed.generation, { videoIds }, options)
      assert.deepEqual(await f.snapshot(), { ...indexed, total: 4 })
      assertNoMediaIO(f.io)
    }
    await f.check(indexed.generation, { all: true }, { headers: { Origin: f.origin } })
    assert.deepEqual(await f.snapshot(), { ...indexed, scope: 'all', total: 7 })
    assertNoMediaIO(f.io)
    await f.setPaused(false)
    assertGroups(f, await f.finish(), [visibleCopies, remainingCopies])
    assertSmallFileHashes(f, { ...visibleBucket, ...remainingBucket })
  })
})

test('rejected check cannot expand or restart an already active or paused queue', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    const hold = f.io.hold(() => true)
    try {
      await f.check(indexed.generation, { videoIds: [f.ids['left/visible.mp4']] })
      await until(() => hold.hits > 0, 'one held worker during rejected checks')
      for (const paused of [false, true]) {
        await f.setPaused(paused)
        const expected = await f.snapshot()
        const reads = [...f.io.reads]
        const opens = [...f.io.opens]
        const hashes = f.io.hashes.map(hash => ({ ...hash }))
        for (const [status, body, options] of [
          [400, { generation: indexed.generation, all: true, videoIds: [f.ids[remainingCopies[0]]] }],
          [400, { generation: indexed.generation, all: true, paused: false }],
          [409, { generation: crypto.randomUUID(), all: true }],
          [403, { generation: indexed.generation, all: true }, { headers: { Origin: 'https://attacker.example' } }],
          [415, { generation: indexed.generation, all: true }, { headers: { 'Content-Type': 'text/plain' } }],
        ]) {
          assert.equal((await f.request('POST', duplicateCheckRoute, body, options)).status, status)
          assert.deepEqual(await f.snapshot(), expected)
          assert.deepEqual(f.io.reads, reads)
          assert.deepEqual(f.io.opens, opens)
          assert.deepEqual(f.io.hashes, hashes)
        }
      }
      assert.equal(hold.hits, 1)
      await f.setPaused(false)
    } finally { hold.release() }
    const complete = await f.finish()
    assert.equal(complete.total, 4)
    assert.equal(complete.scope, 'visible')
    assertGroups(f, complete, [visibleCopies])
    assertSmallFileHashes(f, visibleBucket)
  })
})

// Filter bounds replace intent; none of these tests silently request all in a poll.
for (const paused of [false, true]) {
  for (const resume of [false, true]) {
    test(`scope assignment is idle with zero media IO (paused=${paused}, resume=${resume})`, async t => {
      const f = await fixture(t, scopedFiles, { paused })
      const indexed = await f.snapshot()
      await f.readOnly(async () => {
        const videoIds = Object.values(f.ids)
        const scoped = await f.setScope(indexed.generation, videoIds, resume)
        assert.notEqual(scoped.generation, indexed.generation, 'even an all-ID range replaces an unbounded run')
        assert.equal(scoped.paused, paused && !resume)
        assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false,
          'assigning a range uses cached metadata rather than walking directories')
        const idle = await f.snapshot()
        assert.equal(idle.generation, scoped.generation)
        assertIdleFiltered(idle, 7, scoped.paused)
        for (let i = 0; i < 4; i++) {
          assert.deepEqual(await f.setScope(scoped.generation, [...videoIds].reverse().concat(videoIds)), scoped)
          assert.deepEqual(await f.snapshot(), idle)
        }
        await assertStaleDuplicateControls(f, indexed.generation, videoIds[0])
        assert.deepEqual(await f.snapshot(), idle, 'stale resume requests cannot change pause or bounds')
        await f.setPaused(false)
        assert.deepEqual(await f.finish(), { ...idle, paused: false })
        assertNoMediaIO(f.io)
      })
    })
  }
}

test('filtered checks exclude outside same-size copies and leave other allowed buckets demand-driven', async t => {
  const f = await fixture(t, scopedFiles)
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    const selectedBucket = ['left/visible.mp4', 'left/offscreen.mkv', 'other/visible.mp4']
    const selected = [...selectedBucket, ...remainingCopies, 'left/singleton.mp4']
    const scoped = await f.setScope(indexed.generation, selected.map(name => f.ids[name]), true)
    assertIdleFiltered(await f.snapshot(), 7)
    await f.check(scoped.generation, { videoIds: [f.ids['other/renamed.mov'], 'v_unknown'] })
    assertIdleFiltered(await f.finish(), 7)
    assertNoMediaIO(f.io)
    await f.check(scoped.generation, { videoIds: [f.ids[selectedBucket[0]]] })
    const complete = await f.finish()
    assert.equal(complete.generation, scoped.generation)
    assert.equal(complete.scope, 'filtered')
    assert.equal(complete.libraryTotal, 7)
    assert.equal(complete.total, 3)
    assert.equal(complete.failed, 0)
    assertGroups(f, complete, [selectedBucket.slice(0, 2)])
    assertSmallFileHashes(f, Object.fromEntries(selectedBucket.map(name => [name, scopedFiles[name]])))
    const reads = [...f.io.reads]
    const hashes = f.io.hashes.map(hash => ({ ...hash }))
    await f.check(scoped.generation, { videoIds: [f.ids['left/singleton.mp4']] })
    assert.deepEqual(await f.finish(), { ...complete, total: 4, processed: 4 })
    for (let i = 0; i < 4; i++) await f.snapshot()
    await f.setPaused(false)
    assert.deepEqual(f.io.reads, reads, 'resume and GET never expand into an unrequested allowed bucket')
    assert.deepEqual(f.io.hashes, hashes)
  })
})

test('scope compares exact active ID sets, ignores unknown IDs and treats an empty bound as distinct from unbounded', async t => {
  const f = await fixture(t, scopedFiles, { paused: true })
  await f.readOnly(async () => {
    const indexed = await f.snapshot()
    const id = f.ids['left/visible.mp4']
    const single = await f.setScope(indexed.generation, [id, 'v_unknown', id])
    await f.check(single.generation, { videoIds: [id] })
    const queued = await f.snapshot()
    assert.equal(queued.total, 1, 'an out-of-scope same-size copy cannot turn a selected singleton into a bucket')
    assert.deepEqual(await f.setScope(single.generation, ['v_another', id]), single)
    assert.deepEqual(await f.snapshot(), queued)
    await f.setScope(single.generation, [id, 'v_unknown'], true)
    const complete = await f.finish()
    assert.equal(complete.processed, 1)
    assertGroups(f, complete, [])
    assertNoMediaIO(f.io)
    const empty = await f.setScope(single.generation, ['v_unknown'])
    assert.notEqual(empty.generation, single.generation)
    assertIdleFiltered(await f.snapshot(), 7)
    assert.deepEqual(await f.setScope(empty.generation, []), empty)
    assert.deepEqual(await f.setScope(empty.generation, ['v_another', 'v_another'], true), empty)
    await f.check(empty.generation, { videoIds: Object.values(f.ids) })
    assertIdleFiltered(await f.finish(), 7)
    assertNoMediaIO(f.io)
  })
})

for (const previous of ['visible', 'all']) {
  for (const resume of [false, true]) {
    test(`empty scope cancels a paused ${previous} queue without outside IO (resume=${resume})`, async t => {
      const f = await fixture(t, scopedFiles, { paused: true })
      await f.readOnly(async () => {
        const indexed = await f.snapshot()
        await f.check(indexed.generation, previous === 'all'
          ? { all: true } : { videoIds: [f.ids[visibleCopies[0]], f.ids[remainingCopies[0]]] })
        assert.equal((await f.snapshot()).total, previous === 'all' ? 7 : 6)
        const empty = await f.setScope(indexed.generation, [], resume)
        assert.notEqual(empty.generation, indexed.generation)
        assert.equal(empty.paused, !resume)
        assertIdleFiltered(await f.snapshot(), 7, !resume)
        await assertStaleDuplicateControls(f, indexed.generation, f.ids[visibleCopies[0]])
        await f.check(empty.generation, { videoIds: Object.values(f.ids) })
        await f.setPaused(false)
        assertIdleFiltered(await f.finish(), 7)
        assertNoMediaIO(f.io)
        // A later nonempty range also starts idle; neither old visible nor all intent survives.
        const next = await f.setScope(empty.generation, Object.values(f.ids), true)
        assert.notEqual(next.generation, empty.generation)
        assertIdleFiltered(await f.finish(), 7)
        assertNoMediaIO(f.io)
        await f.check(next.generation, { videoIds: [f.ids[remainingCopies[0]]] })
        const complete = await f.finish()
        assert.equal(complete.scope, 'filtered')
        assert.equal(complete.total, 2)
        assertGroups(f, complete, [remainingCopies])
        assertSmallFileHashes(f, remainingBucket)
      })
    })
  }
}

for (const stage of ['full', 'sample']) {
  test(`same filtered range resumes its paused partial ${stage} hash without resetting work`, async t => {
    const size = 2 * 1024 * 1024
    const bytes = Buffer.alloc(size, 0x61)
    const files = { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/c.mp4': bytes }
    const f = await fixture(t, { ...files, 'library/outside.mp4': bytes })
    const ordered = Object.keys(files).sort((a, b) => f.ids[a].localeCompare(f.ids[b]))
    const target = f.paths[ordered.at(-1)]
    await f.readOnly(async () => {
      const indexed = await f.snapshot()
      const ids = ordered.map(name => f.ids[name])
      const scoped = await f.setScope(indexed.generation, ids, true)
      const hold = await holdNextDuplicateRead(f, target, stage,
        () => f.check(scoped.generation, { videoIds: [ids[0]] }))
      try {
        const progress = await f.snapshot()
        assert.equal(progress.generation, scoped.generation)
        assert.equal(progress.total, 3)
        assert.equal(progress.processed, stage === 'full' ? 2 : 0)
        assertGroups(f, progress, stage === 'full' ? [ordered.slice(0, -1)] : [])
        const partial = f.io.hashes.at(-1)
        assert.equal(partial.bytes, stage === 'full' ? fullChunkBytes : sampleBytes)
        assert.equal(partial.digest, null)
        const activeOpens = [...f.io.opens]
        const activeHashes = f.io.hashes.map(hash => ({ ...hash }))
        for (const response of await Promise.all(Array.from({ length: 4 }, () =>
          f.setScope(scoped.generation, [...ids].reverse().concat(ids[0]), true)))) {
          assert.deepEqual(response, scoped)
        }
        assert.deepEqual(await f.snapshot(), progress, 'same-range active resumes never replace the worker')
        assert.deepEqual(f.io.opens, activeOpens)
        assert.deepEqual(f.io.hashes, activeHashes)
        const started = readStarts(f.io)
        await f.setPaused(true)
        hold.release()
        const paused = await f.snapshot()
        assert.deepEqual(paused, { ...progress, paused: true, running: false })
        await assertPausedStable(f, paused)
        assert.ok(readStarts(f.io) - started <= (stage === 'full' ? 2 : 0))
        const reads = [...f.io.reads]
        const opens = [...f.io.opens]
        const hashes = f.io.hashes.map(hash => ({ ...hash }))
        for (let i = 0; i < 3; i++) {
          assert.deepEqual(await f.setScope(scoped.generation, [...ids].reverse().concat(ids[0], 'v_unknown')),
            { generation: scoped.generation, paused: true })
          assert.deepEqual(await f.snapshot(), paused, 'implicit scope updates preserve pause and progress')
        }
        assert.deepEqual(f.io.reads, reads)
        assert.deepEqual(f.io.opens, opens)
        assert.deepEqual(f.io.hashes, hashes)
        assert.deepEqual(f.io.openFiles, [target])
        assert.deepEqual(await f.setScope(scoped.generation, ids, true),
          { generation: scoped.generation, paused: false })
        const complete = await f.finish()
        assert.equal(complete.generation, scoped.generation)
        assert.equal(complete.total, 3)
        assert.equal(complete.failed, 0)
        assertGroups(f, complete, [ordered])
        assert.equal(partial.digest, stage === 'full' ? sha256(bytes) : sha256(Buffer.alloc(sampleBytes * 3, 0x61)),
          'the original hash object, including its partial bytes, is completed')
        assertReadFiles(f, ordered)
        assert.equal(f.io.hashes.length, 6)
        assert.equal(f.io.peakOpenFiles, 1)
        assert.equal(f.io.peakActiveReads, 1)
        for (const name of ordered) {
          assert.equal(f.io.opens.filter(open => open.file === f.paths[name]).length, 2)
          assert.equal(f.io.reads.filter(read => read.file === f.paths[name]).reduce((sum, read) => sum + read.bytes, 0),
            size + sampleBytes * 3, 'resume never restarts a sample or full stream')
        }
        const finalReads = [...f.io.reads]
        assert.deepEqual(await f.setScope(scoped.generation, [...ids].reverse(), true), scoped)
        assert.deepEqual(await f.finish(), complete)
        assert.deepEqual(f.io.reads, finalReads)
      } finally { hold.release() }
    })
  })

  for (const paused of [false, true]) {
    test(`new scope cancels ${paused ? 'paused' : 'active'} partial ${stage} IO and serializes replacement work`, async t => {
      const bytes = Buffer.alloc(2 * 1024 * 1024, 0x61)
      const oldFiles = { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/c.mp4': bytes }
      const f = await fixture(t, { ...oldFiles, ...remainingBucket })
      const ordered = Object.keys(oldFiles).sort((a, b) => f.ids[a].localeCompare(f.ids[b]))
      const target = f.paths[ordered.at(-1)]
      await f.readOnly(async () => {
        const indexed = await f.snapshot()
        const hold = await holdNextDuplicateRead(f, target, stage,
          () => f.check(indexed.generation, { videoIds: [f.ids[ordered[0]]] }))
        try {
          const partial = f.io.hashes.at(-1)
          assert.equal(partial.digest, null)
          assert.equal(partial.bytes, stage === 'full' ? fullChunkBytes : sampleBytes)
          if (paused) {
            await f.setPaused(true)
            hold.release()
            await assertPausedStable(f, await f.snapshot())
          }
          const started = readStarts(f.io)
          const otherReads = f.io.reads.filter(read => read.file !== target)
          const oldOpens = [...f.io.opens]
          // No resume flag: a changed range must never unpause a user-paused stream.
          const scoped = await f.setScope(indexed.generation, remainingCopies.map(name => f.ids[name]))
          assert.notEqual(scoped.generation, indexed.generation)
          assert.equal(scoped.paused, paused)
          assertIdleFiltered(await f.snapshot(), 5, paused)
          await assertStaleDuplicateControls(f, indexed.generation, f.ids[ordered[0]])
          await f.check(scoped.generation, { videoIds: [f.ids[remainingCopies[0]]] })
          if (!paused) {
            assert.deepEqual(f.io.opens, oldOpens,
              'replacement cannot open a handle while the cancelled read is held')
          }
          hold.release()
          await until(() => !f.io.openFiles.includes(target) && f.io.activeReads === 0,
            'cancelled partial hash to close without a resume')
          assert.equal(partial.digest, null, 'cancelled partial hashes cannot become confirmations')
          assert.ok(readStarts(f.io) - started <= (paused ? 0 : 4),
            'only bounded cancelled prefetch and the two new small files may be read')
          for (const name of ordered.slice(0, -1)) {
            assert.deepEqual(f.io.reads.filter(read => read.file === f.paths[name]),
              otherReads.filter(read => read.file === f.paths[name]), 'old queued candidates never restart')
          }
          if (paused) {
            const queued = await f.snapshot()
            assert.equal(queued.total, 2)
            assert.equal(queued.processed, 0)
            await assertPausedStable(f, queued)
            await f.setScope(scoped.generation, remainingCopies.map(name => f.ids[name]), true)
          }
          const complete = await f.finish()
          assert.equal(complete.generation, scoped.generation)
          assert.equal(complete.scope, 'filtered')
          assert.equal(complete.total, 2)
          assert.equal(complete.failed, 0)
          assertGroups(f, complete, [remainingCopies])
          assert.equal(f.io.peakOpenFiles, 1)
          assert.equal(f.io.peakActiveReads, 1)
          const reads = [...f.io.reads]
          for (let i = 0; i < 4; i++) assert.deepEqual(await f.snapshot(), complete)
          assert.deepEqual(f.io.reads, reads)
        } finally { hold.release() }
      })
    })
  }
}

test('changing a filtered range reuses the full cached index and valid hashes but resets visible intent', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  const firstNames = visibleCopies.slice(0, 2)
  const first = await f.setScope(indexed.generation, firstNames.map(name => f.ids[name]))
  await f.check(first.generation, { videoIds: [f.ids[firstNames[0]]] })
  assertGroups(f, await f.finish(), [firstNames])
  await f.readOnly(async () => {
    const expanded = await f.setScope(first.generation, visibleCopies.map(name => f.ids[name]), true)
    assert.notEqual(expanded.generation, first.generation)
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false)
    assertIdleFiltered(await f.snapshot(), 7)
    assertNoMediaIO(f.io)
    await f.check(expanded.generation, { videoIds: [f.ids[visibleCopies[2]]] })
    const complete = await f.finish()
    assert.equal(complete.total, 3, 'the cached snapshot still includes formerly disallowed files')
    assertGroups(f, complete, [visibleCopies])
    assertSmallFileHashes(f, { [visibleCopies[2]]: scopedFiles[visibleCopies[2]] })
  })
  await f.readOnly(async () => {
    const previous = await f.snapshot()
    const names = visibleCopies.slice(1)
    const shrunk = await f.setScope(previous.generation, names.map(name => f.ids[name]))
    assert.notEqual(shrunk.generation, previous.generation)
    assertIdleFiltered(await f.snapshot(), 7)
    await f.check(shrunk.generation, { videoIds: [f.ids[names[0]]] })
    const complete = await f.finish()
    assertGroups(f, complete, [names])
    assert.equal(complete.total, 2)
    assertNoMediaIO(f.io)
  })
  await f.readOnly(async () => {
    const previous = await f.snapshot()
    const names = ['left/offscreen.mkv', 'other/visible.mp4']
    const replaced = await f.setScope(previous.generation, names.map(name => f.ids[name]))
    assert.notEqual(replaced.generation, previous.generation,
      'different membership invalidates a range even when cardinality and every file size are unchanged')
    assertIdleFiltered(await f.snapshot(), 7)
    assertNoMediaIO(f.io)
    await f.check(replaced.generation, { videoIds: [f.ids[names[0]]] })
    const complete = await f.finish()
    assert.equal(complete.total, 2)
    assertGroups(f, complete, [])
    assertSmallFileHashes(f, { [names[1]]: scopedFiles[names[1]] })
  })
})

test('only explicit check all removes a filtered bound, rotates its generation and preserves cached hashes and pause', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  const names = visibleCopies.slice(0, 2)
  const scoped = await f.setScope(indexed.generation, names.map(name => f.ids[name]))
  await f.check(scoped.generation, { videoIds: [f.ids[names[0]]] })
  const filtered = await f.finish()
  await f.setPaused(true)
  await f.readOnly(async () => {
    // Neither state resume nor out-of-range visible IDs implicitly mean all.
    await f.setPaused(false)
    await f.check(scoped.generation, { videoIds: Object.values(f.ids) })
    assert.deepEqual(await f.finish(), filtered)
    assertNoMediaIO(f.io)
    await f.setPaused(true)
    f.io.metadata.length = 0
    const all = await f.api('POST', duplicateCheckRoute, { generation: scoped.generation, all: true })
    assert.deepEqual(Object.keys(all), ['generation'])
    assert.match(all.generation, uuidPattern)
    assert.notEqual(all.generation, scoped.generation)
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false)
    const queued = await f.snapshot()
    assert.deepEqual(queued, { generation: all.generation, scope: 'all', libraryTotal: 7,
      groups: [], running: false, paused: true, prefixMb: 0, processed: 0, total: 7, failed: 0, deferred: 0 })
    await assertStaleDuplicateControls(f, scoped.generation, f.ids[names[0]])
    assert.deepEqual(await f.snapshot(), queued)
    assertNoMediaIO(f.io)
    await f.check(all.generation, { all: true }) // Already unbounded all keeps its token.
    await f.check(all.generation, { videoIds: [f.ids[names[0]]] })
    await f.setPaused(false)
    const complete = await f.finish()
    assert.equal(complete.generation, all.generation)
    assert.equal(complete.scope, 'all')
    assert.equal(complete.total, 7)
    assertGroups(f, complete, [visibleCopies, remainingCopies])
    assertSmallFileHashes(f, Object.fromEntries(Object.entries({ ...visibleBucket, ...remainingBucket })
      .filter(([name]) => !names.includes(name))))
  })
  await f.readOnly(async () => {
    const all = await f.snapshot()
    const scopedAgain = await f.setScope(all.generation, names.map(name => f.ids[name]), true)
    assert.notEqual(scopedAgain.generation, all.generation)
    assertIdleFiltered(await f.finish(), 7)
    await f.check(scopedAgain.generation, { videoIds: [f.ids[names[0]]] })
    assertGroups(f, await f.finish(), [names])
    assertNoMediaIO(f.io)
  })
})

for (const paused of [false, true]) {
  test(`empty scope cancels a ${paused ? 'paused' : 'running'} partial full-library stream before explicit resume`, async t => {
    const bytes = Buffer.alloc(2 * 1024 * 1024, 0x61)
    const files = { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/c.mp4': bytes }
    const f = await fixture(t, { ...files, ...remainingBucket })
    const ordered = Object.keys(files).sort((a, b) => f.ids[a].localeCompare(f.ids[b]))
    const target = f.paths[ordered.at(-1)]
    await f.readOnly(async () => {
      const indexed = await f.snapshot()
      const hold = await holdNextDuplicateRead(f, target, 'full',
        () => f.check(indexed.generation, { all: true }))
      try {
        const partial = f.io.hashes.at(-1)
        if (paused) {
          await f.setPaused(true)
          hold.release()
          await assertPausedStable(f, await f.snapshot())
        }
        const started = readStarts(f.io)
        const opens = [...f.io.opens]
        const unrelated = f.io.reads.filter(read => read.file !== target)
        const empty = await f.setScope(indexed.generation, [], true)
        assert.notEqual(empty.generation, indexed.generation)
        assert.equal(empty.paused, false)
        assertIdleFiltered(await f.snapshot(), 5)
        hold.release()
        await until(() => f.io.activeReads === 0 && f.io.openFiles.length === 0, 'old full queue to close')
        assert.ok(readStarts(f.io) - started <= (paused ? 0 : 1), 'cancellation permits only one bounded in-flight read')
        assert.equal(partial.digest, null)
        assert.deepEqual(f.io.opens, opens, 'resume:true must not reopen old queue entries')
        assert.deepEqual(f.io.reads.filter(read => read.file !== target), unrelated)
        const reads = [...f.io.reads]
        await assertStaleDuplicateControls(f, indexed.generation, f.ids[ordered[0]])
        await f.check(empty.generation, { videoIds: Object.values(f.ids) })
        await f.setPaused(false)
        for (let i = 0; i < 4; i++) assertIdleFiltered(await f.finish(), 5)
        assert.deepEqual(f.io.reads, reads)
        assert.equal(f.io.peakOpenFiles, 1)
        assert.equal(f.io.peakActiveReads, 1)
      } finally { hold.release() }
    })
  })
}

test('scope accepts 100000 IDs and more than 100 active files while check still limits requests to 100', async t => {
  const files = Object.fromEntries(Array.from({ length: 102 }, (_, i) => [`library/copy-${i}.mp4`, 'same bytes']))
  const f = await fixture(t, { ...files, 'library/outside.mp4': 'same bytes' }, { paused: true })
  const indexed = await f.snapshot()
  await f.readOnly(async () => {
    const ids = Object.keys(files).map(name => f.ids[name])
    const scoped = await f.setScope(indexed.generation,
      [...ids, ...Array(100000 - ids.length).fill('v_unknown')])
    assert.equal(scoped.paused, true)
    assertIdleFiltered(await f.snapshot(), 103, true)
    assert.equal((await f.request('POST', duplicateCheckRoute,
      { generation: scoped.generation, videoIds: ids })).status, 400)
    assert.equal((await f.request('POST', duplicateScopeRoute,
      { generation: scoped.generation, videoIds: Array(100001).fill('v_a'), resume: true })).status, 400)
    assertIdleFiltered(await f.snapshot(), 103, true)
    assertNoMediaIO(f.io)
    await f.check(scoped.generation, { videoIds: ids.slice(0, 100) })
    const queued = await f.snapshot()
    assert.equal(queued.total, 102, 'scope bounds, not the check batch limit, determine same-size candidates')
    assert.equal(queued.paused, true)
    assertNoMediaIO(f.io)
    assert.deepEqual(await f.setScope(scoped.generation, [...ids].reverse(), true),
      { generation: scoped.generation, paused: false })
    const complete = await f.finish()
    assert.equal(complete.total, 102)
    assert.equal(complete.libraryTotal, 103)
    assertGroups(f, complete, [Object.keys(files)])
    assertSmallFileHashes(f, files)
    assert.equal(f.io.peakOpenFiles, 1)
  })
})

test('filtered metadata generations inherit only exact allowed IDs and requested buckets, with valid hashes cached', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  const selected = visibleCopies.slice(0, 2)
  const scoped = await f.setScope(indexed.generation, [...selected, ...remainingCopies].map(name => f.ids[name]))
  await f.check(scoped.generation, { videoIds: [f.ids[selected[0]]] })
  assertGroups(f, await f.finish(), [selected])
  await f.setPaused(true)
  const name = 'left/new-outside-copy.mp4'
  f.paths[name] = path.join(f.root, name)
  fs.writeFileSync(f.paths[name], scopedFiles[selected[0]])
  const catalog = await f.api('GET', '/api/videos')
  f.ids[name] = catalog.videos.find(video => video.path === f.paths[name]).id
  await f.readOnly(async () => {
    // POST still uses the original metadata snapshot, even though the catalog saw the addition.
    assert.deepEqual(await f.setScope(scoped.generation, [...selected, ...remainingCopies].map(name => f.ids[name])),
      { generation: scoped.generation, paused: true })
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false)
    const replacement = await f.snapshot()
    assert.notEqual(replacement.generation, scoped.generation)
    assert.deepEqual(replacement, { generation: replacement.generation, scope: 'filtered', libraryTotal: 8,
      groups: [], running: false, paused: true, prefixMb: 0, processed: 0, total: 2, failed: 0, deferred: 0 })
    await assertStaleDuplicateControls(f, scoped.generation, f.ids[selected[0]])
    await f.check(replacement.generation, { videoIds: [f.ids[name]] })
    assert.deepEqual(await f.snapshot(), replacement, 'new same-size files do not enter the old exact range')
    assertNoMediaIO(f.io)
    await f.setPaused(false)
    const complete = await f.finish()
    assert.equal(complete.generation, replacement.generation)
    assert.equal(complete.total, 2)
    assertGroups(f, complete, [selected])
    assertNoMediaIO(f.io)
  })
  // Only the changed allowed file loses its stat-keyed confirmation.
  const target = f.paths[selected[1]]
  const before = fs.statSync(target)
  const changed = 'Z'.repeat(Buffer.byteLength(scopedFiles[selected[1]]))
  fs.writeFileSync(target, changed)
  fs.utimesSync(target, before.atime, before.mtime)
  await f.readOnly(async () => {
    const complete = await f.finish()
    assert.equal(complete.scope, 'filtered')
    assert.equal(complete.total, 2)
    assertGroups(f, complete, [])
    assertSmallFileHashes(f, { [selected[1]]: changed })
  })
  const generation = (await f.snapshot()).generation
  fs.unlinkSync(f.paths[selected[0]])
  await f.readOnly(async () => {
    const replacement = await f.finish()
    assert.notEqual(replacement.generation, generation)
    assertIdleFiltered(replacement, 7)
    assertNoMediaIO(f.io)
    await f.check(replacement.generation, { videoIds: [f.ids[selected[1]]] })
    const complete = await f.finish()
    assert.equal(complete.total, 1)
    assertGroups(f, complete, [])
    assertNoMediaIO(f.io)
  })
})

for (const paused of [false, true]) {
  test(`removing roots resets filtered bounds and intent to legacy visible idle (paused=${paused})`, async t => {
    const f = await fixture(t, scopedFiles)
    const indexed = await f.snapshot()
    const scoped = await f.setScope(indexed.generation, visibleCopies.map(name => f.ids[name]))
    await f.check(scoped.generation, { videoIds: [f.ids[visibleCopies[0]]] })
    assertGroups(f, await f.finish(), [visibleCopies])
    await f.setPaused(paused)
    const { scanPaths: previousPaths, ...history } = f.readData()
    await f.remove('other')
    await f.readOnly(async () => {
      await assertStaleDuplicateControls(f, scoped.generation, f.ids['other/renamed.mov'])
      assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false)
      const replacement = await f.snapshot()
      assert.notEqual(replacement.generation, scoped.generation)
      assertIdleVisible(replacement, 4, paused)
      await f.check(replacement.generation, { videoIds: [f.ids['other/renamed.mov']] })
      assert.deepEqual(await f.snapshot(), replacement)
      await f.setPaused(false)
      await f.check(replacement.generation, { videoIds: [f.ids[visibleCopies[0]]] })
      const complete = await f.finish()
      assert.equal(complete.scope, 'visible')
      assert.equal(complete.total, 2)
      assertGroups(f, complete, [visibleCopies.slice(0, 2)])
      assertNoMediaIO(f.io)
      const inactive = await f.setScope(replacement.generation, [f.ids['other/renamed.mov']], true)
      assert.notEqual(inactive.generation, replacement.generation)
      assertIdleFiltered(await f.finish(), 4)
      assertNoMediaIO(f.io)
    })
    await f.add('other')
    await f.readOnly(async () => {
      assertIdleVisible(await f.snapshot(), 7)
      assertNoMediaIO(f.io)
      const { scanPaths: currentPaths, ...retained } = f.readData()
      assert.deepEqual(retained, history, 'scope changes and root removal preserve historical app data')
    })
  })
}

test('a refresh held while validating old groups cannot publish them after the scope generation changes', async t => {
  const f = await fixture(t, scopedFiles)
  const indexed = await f.snapshot()
  await f.check(indexed.generation, { videoIds: [f.ids[visibleCopies[0]]] })
  const complete = await f.finish()
  assertGroups(f, complete, [visibleCopies])
  await f.readOnly(async () => {
    const groupIds = new Set(complete.groups.flat())
    const hold = f.io.holdMetadata((file, method) => method === 'realpath'
      && visibleCopies.some(name => f.paths[name] === file))
    const pending = f.request('POST', duplicateRefreshRoute, {})
    let scoped
    try {
      await until(() => hold.hits > 0, 'refresh validating the old completed group')
      scoped = await f.setScope(indexed.generation, remainingCopies.map(name => f.ids[name]), true)
      assert.notEqual(scoped.generation, indexed.generation)
    } finally { hold.release() }
    const response = await pending
    assert.equal(response.status, 200)
    assert.equal(response.body.success, true)
    const stale = response.body.data
    assertDuplicateShape(stale)
    assert.equal(stale.groups.flat().some(id => groupIds.has(id)), false)
    assert.equal(stale.generation, '', 'an invalidated in-flight refresh returns a temporary empty generation')
    assert.deepEqual(stale.groups, [])
    assert.equal(stale.total, 0)
    assert.equal(stale.processed, 0)
    assert.equal(stale.scope, 'filtered')
    const idle = await f.snapshot()
    assert.equal(idle.generation, scoped.generation)
    assertIdleFiltered(idle, 7)
    assertNoMediaIO(f.io)
  })
})

test('scope before indexing and after restart rejects old generations without a metadata walk or data creation', async t => {
  const f = await fixture(t)
  const generation = crypto.randomUUID()
  await f.readOnly(async () => {
    await assertStaleDuplicateControls(f, generation, 'v_unknown')
    assert.equal(f.io.metadata.some(entry => /^readdir/.test(entry.method)), false)
    assertNoMediaIO(f.io)
  })
  assert.ok(fs.existsSync(path.join(f.root, 'data', 'videovault.db')), 'the startup database exists')
  const indexed = await f.snapshot()
  const scoped = await f.setScope(indexed.generation, [], true)
  assert.notEqual(scoped.generation, indexed.generation)
  await f.restart()
  await f.readOnly(async () => {
    await assertStaleDuplicateControls(f, scoped.generation, 'v_unknown')
    const replacement = await f.snapshot()
    assertIdleVisible(replacement, 0)
    assert.notEqual(replacement.generation, scoped.generation)
    await assertStaleDuplicateControls(f, scoped.generation, 'v_unknown')
    assert.deepEqual(await f.snapshot(), replacement)
    assertNoMediaIO(f.io)
  })
  assert.ok(fs.existsSync(path.join(f.root, 'data', 'videovault.db')), 'the startup database exists')
})

test('scope strictly validates IDs, fields, JSON and local guards without mutating a paused filtered queue', async t => {
  const f = await fixture(t, scopedFiles, { paused: true })
  const indexed = await f.snapshot()
  const ids = visibleCopies.slice(0, 2).map(name => f.ids[name])
  const scoped = await f.setScope(indexed.generation, ids)
  await f.check(scoped.generation, { videoIds: [ids[0]] })
  const expected = await f.snapshot()
  await f.readOnly(async () => {
    const generation = scoped.generation
    const valid = { generation, videoIds: ids }
    const outside = path.resolve(f.root, '..', 'not-a-scanned-video.mp4')
    const reject = async (status, body, options) => {
      const response = await f.request('POST', duplicateScopeRoute, body, options)
      assert.equal(response.status, status, `scope rejection: ${JSON.stringify(response.body).slice(0, 300)}`)
      assert.deepEqual(await f.snapshot(), expected, 'rejected scope cannot replace intent, reset progress or resume')
      assertNoMediaIO(f.io)
      assert.deepEqual(f.io.violations, [])
    }
    for (const body of [
      {}, [], [valid], null, { generation }, { videoIds: ids },
      { ...valid, generation: null }, { ...valid, generation: 1 }, { ...valid, generation: [] },
      { ...valid, generation: '' }, { ...valid, generation: 'g'.repeat(65) },
      { generation, all: true }, { generation, videoIds: null }, { generation, videoIds: ids[0] },
      { generation, videoIds: {} }, { generation, path: outside }, { generation, paths: [outside] },
      { ...valid, all: true }, { ...valid, all: false }, { ...valid, paused: false }, { ...valid, extra: true },
      { ...valid, resume: false }, { ...valid, resume: 'true' }, { ...valid, resume: 1 },
      { ...valid, resume: null }, { ...valid, resume: {} }, { ...valid, resume: [] },
      { ...valid, resume: true, extra: true }, { ...valid, resume: true, paused: false },
      { ...valid, path: outside }, { ...valid, resume: true, videoIds: Array(100001).fill('v_a') },
    ]) await reject(400, body)
    for (const invalidId of [null, false, 1, {}, [], '', 'bad-id', 'v_', 'v_UPPER',
      `v_${'a'.repeat(17)}`, 'v_bad.id', 'v_bad id', '视频', 'v_\u0000',
      '../outside.mp4', '..\\outside.mp4', '/etc/passwd', 'C:\\Windows\\calc.exe',
      outside, f.paths[visibleCopies[0]], 'file:///C:/Windows/calc.exe']) {
      await reject(400, { generation, videoIds: [f.ids[remainingCopies[0]], invalidId], resume: true })
    }
    await reject(409, { ...valid, generation: crypto.randomUUID(), resume: true })
    await reject(409, { ...valid, generation: indexed.generation, resume: true })
    for (const origin of ['https://attacker.example', 'http://localhost.attacker.example',
      'http://127.0.0.1.attacker.example', 'http://localhost@attacker.example',
      'null', 'not a URL', `${f.origin}/`, 'file://localhost']) {
      await reject(403, { ...valid, resume: true }, { headers: { Origin: origin } })
    }
    // Same-origin LAN clients may set this very scope; only cross-origin or
    // host-mismatched requests are refused (covered by the loops above).
    for (const remoteAddress of ['192.0.2.15', '::ffff:192.0.2.15', '2001:db8::15']) {
      const response = await f.request('POST', duplicateScopeRoute, valid,
        { remoteAddress, headers: { Origin: f.origin,
          'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' } })
      assert.equal(response.status, 200, `same-origin LAN scope from ${remoteAddress}: ${JSON.stringify(response.body).slice(0, 300)}`)
      assert.deepEqual(await f.snapshot(), expected, 'an unchanged scope cannot replace intent or resume')
      assertNoMediaIO(f.io)
    }
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', '']) {
      await reject(415, { ...valid, resume: true }, { headers: { 'Content-Type': contentType } })
    }
    for (const rawBody of ['{"generation":', 'false', 'null', '']) {
      await reject(400, undefined, { rawBody })
    }
    await reject(413, undefined, { rawBody: JSON.stringify({ ...valid, padding: 'x'.repeat(2 * 1024 * 1024) }) })
    // Valid loopback variants do not require an Origin, and never resume without the flag.
    for (const options of [
      {},
      { remoteAddress: '127.0.0.2', headers: { Origin: f.origin } },
      { remoteAddress: '::ffff:127.0.0.1', headers: { Origin: 'http://localhost:5173' } },
      { remoteAddress: '::1', headers: { Origin: 'https://[::1]:5173', 'Content-Type': 'application/json; charset=utf-8' } },
    ]) {
      assert.deepEqual(await f.setScope(generation, [...ids].reverse(), false, options), scoped)
      assert.deepEqual(await f.snapshot(), expected)
      assertNoMediaIO(f.io)
    }
    const response = await f.request('POST', `${duplicateScopeRoute}?all=true&resume=true&path=${encodeURIComponent(outside)}`, valid)
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.data, scoped, 'query parameters cannot broaden a bound or resume it')
    assert.deepEqual(await f.snapshot(), expected)
    assertNoMediaIO(f.io)
    assert.deepEqual(f.launches, [])
  })
})

test('cold empty duplicates return an empty completed snapshot without creating data', async t => {
  const f = await fixture(t)
  await f.readOnly(async () => {
    const indexed = await f.finish()
    assertIdleVisible(indexed, 0)
    for (let i = 0; i < 4; i++) assert.deepEqual(await f.snapshot(), indexed)
    await f.check(indexed.generation, { videoIds: ['v_unknown'] })
    assert.deepEqual(await f.finish(), indexed)
    await f.check(indexed.generation, { all: true })
    assert.deepEqual(await f.finish(), { ...indexed, scope: 'all' })
    assertNoMediaIO(f.io)
  })
  assert.ok(fs.existsSync(path.join(f.root, 'data', 'videovault.db')), 'the startup database exists')
})

test('paused startup and repeated polls read no media; resume completes with real hashes', async t => {
  const f = await fixture(t, { ...pair, 'library/singleton.mp4': 'one' }, { paused: true })
  assert.deepEqual(f.io.reads, [], 'startup and catalog access do not start binary IO')
  await f.readOnly(async () => {
    const paused = await f.fullSnapshot()
    assert.deepEqual(paused, { generation: paused.generation, scope: 'all', libraryTotal: 3,
      groups: [], running: false, paused: true, prefixMb: 0, processed: 0, total: 3, failed: 0, deferred: 0 })
    const polls = await Promise.all(Array.from({ length: 8 }, () => f.fullSnapshot()))
    for (const poll of polls) assert.deepEqual(poll, paused)
    assert.equal((await f.api('GET', '/api/videos')).total, 3)
    await assertPausedStable(f, paused)
    assert.deepEqual(f.io.reads, [])
    assert.deepEqual(f.io.opens, [])
    assert.deepEqual(f.io.hashes, [])
    await f.setPaused(false)
    const result = await f.finishAll()
    assertGroups(f, result, [Object.keys(pair)])
    assert.equal(result.processed, 3)
    assert.equal(result.failed, 0)
    assert.ok(f.io.hashes.some(hash => hash.algorithm === 'sha256' && hash.digest === sha256(pair['library/first.mp4'])))
    assert.equal(f.io.reads.some(read => read.file === f.paths['library/singleton.mp4']), false)
    assert.deepEqual(f.launches, [])
  })
})

test('cold pause/resume control is memory-only and never creates app data', async t => {
  const f = await fixture(t)
  await f.readOnly(async () => {
    for (const paused of [true, true, false, false, true]) {
      await f.setPaused(paused)
      assertIdleVisible(await f.snapshot(), 0, paused)
    }
    assert.deepEqual(f.io.reads, [])
    assert.deepEqual(f.io.hashes, [])
    assert.deepEqual(f.launches, [])
  })
  assert.ok(fs.existsSync(path.join(f.root, 'data', 'videovault.db')), 'the startup database exists')
  // Deliberately leave it paused: stop must resume/drain before deleting the fixture.
})

test('fixture restart drains a held paused worker before replacing its server', async t => {
  const f = await fixture(t, pair)
  const oldIO = f.io
  await f.readOnly(async () => {
    f.io.hold(() => true) // Intentionally leave both the IO hold and worker paused for stop().
    await f.fullSnapshot()
    await until(() => f.io.activeReads > 0, 'held worker before fixture restart')
    await f.setPaused(true)
    assert.equal((await f.fullSnapshot()).paused, true)
    assert.equal(f.io.openFiles.length, 1)
  })
  const before = withoutDbFiles(diskState(f.root))
  await f.restart()
  assert.equal(oldIO.activeReads, 0)
  assert.deepEqual(oldIO.openFiles, [])
  assert.equal(oldIO.holds.size, 0)
  assert.equal(oldIO.hashes.filter(hash => hash.digest === sha256(pair['library/first.mp4'])).length, 2,
    'stop resumes and finishes the worker instead of treating paused as completed')
  assert.deepEqual(oldIO.writes, [])
  assert.deepEqual(withoutDbFiles(diskState(f.root)), before, 'cleanup controls do not persist the paused state')
  const reads = [...oldIO.reads]
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
  assert.deepEqual(oldIO.reads, reads, 'the stopped server cannot leak reads into its replacement')
})

test('repeated and concurrent pause/resume requests retain one worker and completed hashes', async t => {
  const f = await fixture(t, pair, { paused: true })
  await f.readOnly(async () => {
    const hold = f.io.hold(() => true)
    try {
      const initial = await f.fullSnapshot()
      await Promise.all(Array.from({ length: 6 }, () => f.setPaused(true)))
      assert.deepEqual(await f.fullSnapshot(), initial)
      assert.equal(readStarts(f.io), 0)
      await Promise.all(Array.from({ length: 8 }, () => f.setPaused(false)))
      await until(() => hold.hits > 0, 'one resumed worker at held IO')
      assert.equal(hold.hits, 1)
      const reads = readStarts(f.io)
      const hashes = f.io.hashes.length
      const opens = f.io.opens.length
      await Promise.all(Array.from({ length: 12 }, (_, i) => i % 3 === 0 ? f.fullSnapshot() : f.setPaused(i % 2 === 0)))
      await Promise.all(Array.from({ length: 6 }, () => f.setPaused(true)))
      const paused = await f.fullSnapshot()
      assert.deepEqual(paused, initial)
      assert.equal(readStarts(f.io), reads, 'concurrent state changes do not spawn additional readers')
      assert.equal(f.io.hashes.length, hashes)
      assert.equal(f.io.opens.length, opens)
      await Promise.all(Array.from({ length: 6 }, () => f.setPaused(false)))
      assert.equal((await f.fullSnapshot()).running, true)
      assert.equal(hold.hits, 1)
    } finally { hold.release() }
    assertGroups(f, await f.finishAll(), [Object.keys(pair)])
    assert.equal(f.io.opens.length, 2, 'each small copy is opened once, not once per resume')
    assert.equal(f.io.hashes.filter(hash => hash.algorithm === 'sha256' && hash.digest).length, 2)
  })
  await f.readOnly(async () => {
    const completed = await f.finishAll()
    for (const paused of [true, true, false, false]) {
      await f.setPaused(paused)
      assert.deepEqual(await f.fullSnapshot(), { ...completed, paused, running: false })
    }
    assert.deepEqual(f.io.reads, [], 'completed hashes survive idempotent controls')
    assert.deepEqual(f.io.hashes, [])
    assert.deepEqual(f.io.opens, [])
  })
})

for (const stage of ['full', 'sample']) {
  test(`pause during ${stage} IO drains bounded prefetch and resumes the same handle/hash/progress`, async t => {
    const size = 2 * 1024 * 1024
    const bytes = Buffer.alloc(size, 0x61)
    const f = await fixture(t, { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/c.mp4': bytes })
    const ordered = Object.keys(f.ids).sort((a, b) => f.ids[a].localeCompare(f.ids[b]))
    const target = f.paths[ordered.at(-1)]
    await f.readOnly(async () => {
      const hold = await holdNextDuplicateRead(f, target, stage)
      try {
        const progress = await f.fullSnapshot()
        assert.equal(progress.running, true)
        assert.equal(progress.processed, stage === 'full' ? 2 : 0)
        assertGroups(f, progress, stage === 'full' ? [ordered.slice(0, -1)] : [])
        const confirmed = f.io.hashes.filter(hash => hash.digest !== null)
        const partial = f.io.hashes.at(-1)
        assert.equal(confirmed.length, stage === 'full' ? 5 : 2)
        assert.equal(partial.bytes, stage === 'full' ? fullChunkBytes : sampleBytes)
        assert.equal(partial.digest, null)
        const opens = [...f.io.opens]
        const otherReads = f.io.reads.filter(read => read.file !== target)
        const started = readStarts(f.io)
        await f.setPaused(true)
        const paused = await f.fullSnapshot()
        assert.deepEqual(paused, { ...progress, paused: true, running: false })
        hold.release()
        await assertPausedStable(f, paused)
        assert.ok(readStarts(f.io) - started <= (stage === 'full' ? 2 : 0),
          'only bounded stream prefetch, never another sample read, may follow the held read')
        assert.equal(partial.bytes, stage === 'full' ? fullChunkBytes : sampleBytes * 2)
        assert.equal(partial.digest, null, 'an incomplete paused hash is never confirmed')
        assert.deepEqual(f.io.opens, opens, 'pause retains rather than reopens the handle')
        assert.deepEqual(f.io.openFiles, [target], 'the paused handle stays open for resume')
        assert.deepEqual(f.io.reads.filter(read => read.file !== target), otherReads)
        await f.setPaused(false)
        assert.ok((await f.fullSnapshot()).processed >= progress.processed, 'resume never resets confirmed progress')
        const result = await f.finishAll()
        assertGroups(f, result, [ordered])
        assert.equal(result.failed, 0)
        assert.equal(partial.digest, stage === 'full' ? sha256(bytes) : sha256(Buffer.alloc(sampleBytes * 3, 0x61)),
          'the same partial hash is finished, not discarded on resume')
        for (const hash of confirmed) assert.ok(f.io.hashes.includes(hash), 'confirmed hash objects are retained')
        assert.equal(f.io.hashes.length, 6, 'exactly one sample and one full hash per candidate')
        for (const file of Object.values(f.paths)) {
          assert.equal(f.io.opens.filter(open => open.file === file).length, 2)
          assert.equal(f.io.reads.filter(read => read.file === file).reduce((sum, read) => sum + read.bytes, 0),
            size + sampleBytes * 3, 'resume does not reread either completed or partially hashed bytes')
        }
      } finally { hold.release() }
    })
  })
}

test('different filenames and extensions form one group of three; same names/sizes are not proof', async t => {
  const f = await fixture(t, {
    ...pair, 'other/third.mov': 'equal fixture bytes',
    'left/same.mp4': 'A'.repeat(31), 'right/same.mp4': 'B'.repeat(31),
    'library/unique.mp4': 'only one of this size',
  })
  await f.readOnly(async () => {
    const result = await f.finishAll()
    assertGroups(f, result, [['library/first.mp4', 'library/renamed.mkv', 'other/third.mov']])
    assert.equal(result.failed, 0)
    assert.ok(f.io.hashes.some(hash => hash.algorithm === 'sha256' && hash.digest === sha256(pair['library/first.mp4'])),
      'confirmation uses real SHA256 bytes')
  })
})

for (const count of [1, 3]) {
  test(`${count} size singletons cause zero video reads or hashes`, async t => {
    const files = Object.fromEntries(Array.from({ length: count }, (_, i) => [`library/${i}.mp4`, 'a'.repeat(i + 1)]))
    const f = await fixture(t, files)
    await f.readOnly(async () => {
      assertGroups(f, await f.finishAll(), [])
      assert.deepEqual(f.io.reads, [], 'size-only exclusions do not open/read video content')
      assert.deepEqual(f.io.hashes, [])
    })
  })
}

test('zero-byte copies form a SHA256-confirmed group without a failing empty read stream', async t => {
  const f = await fixture(t, { 'library/a.mp4': '', 'library/b.mp4': '' })
  await f.readOnly(async () => {
    const result = await f.finishAll()
    assertGroups(f, result, [['library/a.mp4', 'library/b.mp4']])
    assert.equal(result.failed, 0)
    assert.ok(f.io.hashes.some(hash => hash.algorithm === 'sha256' && hash.digest === sha256('')))
  })
})

test('sample mismatches avoid full reads and full SHA256 confirmation', async t => {
  const size = 8 * 1024 * 1024
  const f = await fixture(t, { 'library/a.mp4': Buffer.alloc(size, 0x41), 'library/b.mp4': Buffer.alloc(size, 0x42) })
  await f.readOnly(async () => {
    assertGroups(f, await f.finishAll(), [])
    for (const file of Object.values(f.paths)) {
      const bytes = f.io.reads.filter(read => read.file === file).reduce((sum, read) => sum + read.bytes, 0)
      assert.ok(bytes > 0 && bytes < size, 'sample prefilter reads less than the complete file')
    }
    assert.equal(f.io.hashes.some(hash => hash.bytes >= size), false)
  })
})

test('identical beginning/middle/end samples still require full SHA256 for unsampled differences', async t => {
  const size = 8 * 1024 * 1024
  const original = Buffer.alloc(size, 0x61)
  const changed = Buffer.from(original)
  changed[size / 4 + 123] = 0x62
  const f = await fixture(t, { 'library/a.mp4': original, 'library/b.mp4': original, 'library/c.mp4': changed })
  await f.readOnly(async () => {
    assertGroups(f, await f.finishAll(), [['library/a.mp4', 'library/b.mp4']])
    const full = f.io.hashes.filter(hash => hash.algorithm === 'sha256' && hash.bytes === size)
    assert.ok(full.some(hash => hash.digest === sha256(original)))
    assert.ok(full.some(hash => hash.digest === sha256(changed)), 'the differing unsampled byte reaches full confirmation')
    const samples = f.io.hashes.filter(hash => hash.bytes > 0 && hash.bytes < size && hash.digest)
    assert.ok(samples.length >= 3, 'all three candidates pass through a sample stage')
    assert.equal(new Set(samples.map(hash => hash.digest)).size, 1, 'fixture samples really are identical')
  })
})

test('pending requests stay responsive, publish only confirmed groups, and share one worker', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => {
    const hold = f.io.hold(() => true)
    try {
      const first = await f.fullSnapshot()
      assert.equal(first.running, true)
      assertGroups(f, first, [])
      await until(() => hold.hits > 0, 'held binary IO')
      const initialReads = f.io.reads.length
      const snapshots = await Promise.all(Array.from({ length: 8 }, () => f.fullSnapshot()))
      for (const result of snapshots) {
        assert.equal(result.running, true)
        assertGroups(f, result, [])
        assert.equal(result.processed, first.processed)
        assert.equal(result.total, first.total)
      }
      assert.equal(f.io.reads.length, initialReads, 'polls do not start extra readers while the job is held')
      assert.equal((await f.api('GET', '/api/videos')).total, 2, 'unrelated HTTP is responsive')
    } finally { hold.release() }
    const complete = await f.finishAll()
    assertGroups(f, complete, [Object.keys(pair)])
    assert.equal(complete.failed, 0)
    assert.ok(complete.processed > 0)
  })
})

test('processed progress advances before a held final copy finishes, without exposing that copy', async t => {
  const f = await fixture(t, { ...pair, 'library/third.mp4': pair['library/first.mp4'] })
  const ordered = Object.keys(f.ids).sort((a, b) => f.ids[a].localeCompare(f.ids[b]))
  const last = ordered.at(-1)
  await f.readOnly(async () => {
    const hold = f.io.hold(file => file === f.paths[last])
    try {
      await f.fullSnapshot()
      await until(() => hold.hits > 0, 'last copy to reach full read')
      const progress = await f.fullSnapshot()
      assert.equal(progress.running, true)
      assert.equal(progress.total, 3)
      assert.equal(progress.processed, 2)
      assert.equal(progress.failed, 0)
      assertGroups(f, progress, [ordered.slice(0, -1)])
      assert.equal(progress.groups.flat().includes(f.ids[last]), false, 'unread copy is not confirmed')
    } finally { hold.release() }
    assertGroups(f, await f.finishAll(), [Object.keys(f.ids)])
  })
})

test('completed repeated requests reuse in-memory hashes with zero binary reads and no saves', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
  await f.readOnly(async () => {
    const first = await f.finishAll()
    assertGroups(f, first, [Object.keys(pair)])
    for (let i = 0; i < 4; i++) assert.deepEqual(await f.fullSnapshot(), first)
    assert.deepEqual(f.io.reads, [])
    assert.deepEqual(f.io.hashes, [])
  })
})

test('adding a candidate starts a new snapshot but reuses unchanged file hashes', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
  const file = path.join(f.root, 'library', 'third.mp4')
  fs.writeFileSync(file, pair['library/first.mp4'])
  const catalog = await f.api('GET', '/api/videos')
  f.ids['library/third.mp4'] = catalog.videos.find(video => video.path === file).id
  await f.readOnly(async () => {
    assertGroups(f, await f.finishAll(), [[...Object.keys(pair), 'library/third.mp4']])
    assert.ok(f.io.reads.some(read => read.file === file))
    for (const old of Object.values(f.paths)) assert.equal(f.io.reads.some(read => read.file === old), false,
      'unchanged candidates retain their confirmed hashes across snapshot changes')
  })
})

test('same-size mutation with restored mtime invalidates cached groups through ctime', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
  const file = f.paths['library/renamed.mkv']
  const before = fs.statSync(file)
  // Poll the actual stat condition, not an assumed filesystem clock resolution.
  await until(() => {
    fs.writeFileSync(file, 'X'.repeat(before.size))
    fs.utimesSync(file, before.atime, before.mtime)
    return fs.statSync(file).ctimeMs !== before.ctimeMs
  }, 'filesystem ctime to change')
  const after = fs.statSync(file)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs)
  await f.readOnly(async () => {
    const first = await f.fullSnapshot()
    assertGroups(f, first, [], 'stale confirmation must disappear immediately')
    assertGroups(f, await f.finishAll(), [])
    assert.ok(f.io.reads.some(read => read.file === file), 'changed ctime forces content revalidation')
  })
})

test('deleting and restoring a video invalidates membership live without warming the catalog', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
  const file = f.paths['library/renamed.mkv']
  fs.unlinkSync(file)
  await f.readOnly(async () => { assertGroups(f, await f.fullSnapshot(), []); assertGroups(f, await f.finishAll(), []) })
  fs.writeFileSync(file, pair['library/renamed.mkv'])
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
})

test('disappearing and restored configured directories are observed without a catalog refresh', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
  const library = path.join(f.root, 'library')
  const parked = path.join(f.root, 'temporarily-unconfigured')
  fs.renameSync(library, parked)
  await f.readOnly(async () => { assertGroups(f, await f.fullSnapshot(), []); assertGroups(f, await f.finishAll(), []) })
  fs.renameSync(parked, library)
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
})

test('removed/readded directories preserve history; cold start, prefix siblings and overlap stay isolated', async t => {
  const content = 'identical retained fixture'
  const f = await fixture(t, {
    'current/a.mp4': content, 'current/nested/b.mp4': content,
    'current/nested/c.mp4': content, 'current-extra/sibling.mp4': content,
    'old/archived.mp4': content, 'gone/missing.mp4': content,
  })
  const data = f.readData()
  data.videoMeta[f.ids['old/archived.mp4']] = { rating: 5, person: 'Retained label', country: '', scene: '', history: ['keep'] }
  data.videoTags[f.ids['old/archived.mp4']] = ['retained-tag']
  data.faceProcessed[f.ids['old/archived.mp4']] = true
  f.state.setState(data)
  for (const dir of ['current-extra', 'old']) await f.remove(dir)
  fs.rmSync(path.join(f.root, 'gone'), { recursive: true })
  await f.add('current/nested')
  await f.restart()
  const active = ['current/a.mp4', 'current/nested/b.mp4', 'current/nested/c.mp4']
  await f.readOnly(async () => {
    assertGroups(f, await f.finishAll(), [active]) // First request on the cold app.
    for (const hidden of ['current-extra/sibling.mp4', 'old/archived.mp4', 'gone/missing.mp4']) {
      assert.equal(f.io.reads.some(read => read.file === f.paths[hidden]), false)
    }
  })
  await f.remove('current')
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [active.slice(1)]) })
  await f.remove('current/nested')
  await f.restart()
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), []); assert.deepEqual(f.io.reads, []) })
  await f.add('current')
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [active]) })
  const { scanPaths: ignoredBefore, ...before } = data
  const { scanPaths: ignoredAfter, ...after } = f.readData()
  assert.deepEqual(after, before, 'duplicate visibility must never erase historical records')
})

for (const stage of ['full', 'sample']) {
  test(`${stage} read failures are deferred for the next run, never confirmed or reported failed`, async t => {
    const bytes = stage === 'sample' ? Buffer.alloc(1024 * 1024, 0x41) : Buffer.from('identical small fixture')
    const f = await fixture(t, { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/unreadable.mp4': bytes })
    f.io.failReads.add(f.paths['library/unreadable.mp4'])
    await f.readOnly(async () => {
      const result = await f.finishAll()
      assertGroups(f, result, [['library/a.mp4', 'library/b.mp4']])
      assert.equal(result.failed, 0, 'a transient read failure is not a permanent failure')
      assert.equal(result.deferred, 1, 'the unreadable copy is retried on the next run')
      assert.equal(result.running, false)
    })
  })
}

for (const stage of ['full', 'sample']) {
  test(`removing a root while ${stage} hashing is paused cancels and closes the old worker`, async t => {
    const bytes = Buffer.alloc(2 * 1024 * 1024, 0x61)
    const f = await fixture(t, { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/c.mp4': bytes })
    const ordered = Object.keys(f.ids).sort((a, b) => f.ids[a].localeCompare(f.ids[b]))
    const target = f.paths[ordered.at(-1)]
    await f.readOnly(async () => {
      const hold = await holdNextDuplicateRead(f, target, stage)
      try {
        await f.setPaused(true)
        hold.release()
        const paused = await f.fullSnapshot()
        assertGroups(f, paused, stage === 'full' ? [ordered.slice(0, -1)] : [])
        await assertPausedStable(f, paused)
        assert.deepEqual(f.io.openFiles, [target])
      } finally { hold.release() }
    })
    await f.remove('library') // The explicit scan-path edit, not control, is allowed to save.
    await f.readOnly(async () => {
      const empty = await f.fullSnapshot()
      assert.deepEqual(empty, { generation: empty.generation, scope: 'all', libraryTotal: 0,
        groups: [], running: false, paused: true, prefixMb: 0, processed: 0, total: 0, failed: 0, deferred: 0 })
      await until(() => f.io.openFiles.length === 0 && f.io.activeReads === 0,
        'cancelled paused worker to close without needing resume')
      await assertPausedStable(f, empty)
      await f.setPaused(false)
      assertGroups(f, await f.finishAll(), [])
      assert.deepEqual(f.io.reads, [], 'cancelled roots never continue reading or publish old groups')
      assert.deepEqual(f.io.opens, [])
    })
    await f.add('library')
    await f.readOnly(async () => {
      const result = await f.finishAll()
      assertGroups(f, result, [ordered])
      assert.equal(result.failed, 0, 'cancelled worker does not block a replacement')
    })
  })

  test(`modifying a file while ${stage} hashing is paused invalidates old results without deadlock`, async t => {
    const size = 2 * 1024 * 1024
    const bytes = Buffer.alloc(size, 0x61)
    const f = await fixture(t, { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/c.mp4': bytes })
    const ordered = Object.keys(f.ids).sort((a, b) => f.ids[a].localeCompare(f.ids[b]))
    const name = ordered.at(-1)
    const target = f.paths[name]
    const unchanged = ordered.slice(0, -1)
    await f.readOnly(async () => {
      const hold = await holdNextDuplicateRead(f, target, stage)
      try {
        await f.setPaused(true)
        hold.release()
        await assertPausedStable(f, await f.fullSnapshot())
        assert.deepEqual(f.io.openFiles, [target])
      } finally { hold.release() }
    })
    const before = fs.statSync(target)
    const changed = Buffer.from(bytes)
    changed[size / 4 + 123] = 0x62 // Outside the sample regions; full SHA256 is still required.
    await until(() => {
      fs.writeFileSync(target, changed)
      fs.utimesSync(target, before.atime, before.mtime)
      return fs.statSync(target).ctimeMs !== before.ctimeMs
    }, 'paused fixture mutation to change ctime while preserving size/mtime')
    await f.readOnly(async () => {
      const replacement = await f.fullSnapshot()
      assert.deepEqual(replacement, { generation: replacement.generation, scope: 'all', libraryTotal: 3,
        groups: [], running: false, paused: true, prefixMb: 0, processed: 0, total: 3, failed: 0, deferred: 0 })
      await until(() => f.io.openFiles.length === 0 && f.io.activeReads === 0,
        'changed snapshot to cancel the paused handle before resume')
      await assertPausedStable(f, replacement)
      assert.deepEqual(f.io.reads, [], 'replacement stays paused after cancellation')
      await f.setPaused(false)
      const result = await until(async () => {
        const snapshot = await f.fullSnapshot()
        assert.equal(snapshot.groups.flat().includes(f.ids[name]), false, 'no poll may expose the old confirmation')
        return !snapshot.running && !snapshot.paused && snapshot
      }, 'replacement hashes to finish after paused mutation')
      assertGroups(f, result, [unchanged])
      assert.equal(result.failed, 0)
      assert.ok(f.io.hashes.some(hash => hash.bytes === size && hash.digest === sha256(changed)))
      if (stage === 'full') for (const file of unchanged) {
        assert.equal(f.io.reads.some(read => read.file === f.paths[file]), false,
          'already confirmed unchanged files keep their cached full hashes')
      }
    })
    await f.readOnly(async () => {
      assertGroups(f, await f.finishAll(), [unchanged])
      assert.deepEqual(f.io.reads, [], 'only the new confirmation is cached')
    })
  })
}

test('mutation racing a full read cannot publish or cache an obsolete confirmation', async t => {
  const size = 8 * 1024 * 1024
  const original = Buffer.alloc(size, 0x61)
  const f = await fixture(t, { 'library/a.mp4': original, 'library/b.mp4': original, 'library/c.mp4': original })
  const target = f.paths['library/c.mp4']
  let bytesRead = 0
  let mutated = false
  const dataBefore = withoutDbFiles(diskState(path.join(f.root, 'data')))
  f.io.reset()
  f.io.afterRead = event => {
    if (event.file !== target || mutated) return
    bytesRead += event.bytes
    if (bytesRead >= size && event.position + event.bytes === size) {
      mutated = true
      const fd = fs.openSync(target, 'r+')
      try { fs.writeSync(fd, Buffer.from('z'), 0, 1, size / 4 + 123) } finally { fs.closeSync(fd) }
    }
  }
  try {
    const result = await f.finishAll()
    assert.equal(mutated, true, 'mutation occurred after real full-read bytes, before final stat validation')
    assertGroups(f, result, [['library/a.mp4', 'library/b.mp4']])
    assertGroups(f, await f.finishAll(), [['library/a.mp4', 'library/b.mp4']])
    assert.deepEqual(f.io.writes, [], 'only the fixture mutator writes; the backend remains read-only')
    assert.deepEqual(withoutDbFiles(diskState(path.join(f.root, 'data'))), dataBefore)
  } finally { f.io.afterRead = null }
})

test('removing a scan path while hashing cannot publish the obsolete active snapshot', async t => {
  const f = await fixture(t, pair)
  const hold = f.io.hold(() => true)
  try {
    assert.equal((await f.fullSnapshot()).running, true)
    await until(() => hold.hits > 0, 'held old-snapshot read')
    await f.remove('library')
    const empty = await f.fullSnapshot()
    assertGroups(f, empty, [])
  } finally { hold.release() }
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), []) })
  await f.add('library')
  await f.readOnly(async () => { assertGroups(f, await f.finishAll(), [Object.keys(pair)]) })
})

test('unauthorized and invalid state requests cannot pause or resume a worker', async t => {
  const f = await fixture(t, pair, { paused: true })
  await f.readOnly(async () => {
    const hold = f.io.hold(() => true)
    try {
      for (const paused of [true, false]) {
        await f.setPaused(paused)
        const expected = await f.fullSnapshot()
        if (!paused) await until(() => hold.hits > 0, 'running worker held during rejected controls')
        const started = readStarts(f.io)
        const reject = async (status, body = { paused: !paused }, options) => {
          const response = await f.request('POST', duplicateStateRoute, body, options)
          assert.equal(response.status, status, JSON.stringify({ body, options, response }))
          assert.deepEqual(await f.fullSnapshot(), expected, 'rejected control leaves the complete state unchanged')
          assert.equal(readStarts(f.io), started, 'rejected controls never start another reader')
        }
        for (const origin of ['https://attacker.example', 'http://localhost.attacker.example',
          'http://127.0.0.1.attacker.example', 'http://localhost@attacker.example',
          'null', 'not a URL', `${f.origin}/`, 'file://localhost']) {
          await reject(403, { paused: !paused }, { headers: { Origin: origin } })
        }
        for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', '']) {
          await reject(415, { paused: !paused }, { headers: { 'Content-Type': contentType } })
        }
        for (const body of [{}, [], [{ paused: !paused }], { paused: 'false' }, { paused: 0 },
          { paused: null }, { running: !paused }, { paused: !paused, extra: true }]) {
          await reject(400, body)
        }
        for (const rawBody of ['{"paused":', 'false', 'null', '']) {
          // Parser errors may be Express HTML; only the HTTP status and unchanged
          // worker state are contractual, not a route-level JSON error envelope.
          await reject(400, undefined, { rawBody })
        }
        // Same-origin LAN clients are the normal operators on a phone; a Host
        // that does not match the Origin is what gets refused above.
        for (const remoteAddress of ['192.0.2.15', '::ffff:192.0.2.15', '2001:db8::15']) {
          const options = { remoteAddress, headers: { Origin: f.origin,
            'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' } }
          await f.setPaused(!paused, options)
          assert.equal((await f.fullSnapshot()).paused, !paused, `same-origin LAN control from ${remoteAddress}`)
          await f.setPaused(paused, options)
          assert.deepEqual(await f.fullSnapshot(), expected, 'restoring the pause leaves the state unchanged')
        }
      }
      assert.deepEqual(f.launches, [], 'scan controls never launch Explorer or another process')
    } finally { hold.release() }
    assertGroups(f, await f.finishAll(), [Object.keys(pair)])
  })
})

test('state control accepts local sockets and local Origins without reading paused media', async t => {
  const f = await fixture(t, pair, { paused: true })
  await f.readOnly(async () => {
    const hold = f.io.hold(() => true)
    try {
      for (const options of [
        {},
        { remoteAddress: '127.0.0.2', headers: { Origin: f.origin } },
        { remoteAddress: '::ffff:127.0.0.1', headers: { Origin: 'http://localhost:5173' } },
        { remoteAddress: '::1', headers: { Origin: 'https://[::1]:5173' } },
      ]) {
        await f.setPaused(true, options)
        assert.equal((await f.fullSnapshot()).paused, true)
        await f.setPaused(false, options)
        assert.equal((await f.fullSnapshot()).paused, false)
      }
      await until(() => hold.hits > 0, 'single local-control worker')
      assert.equal(hold.hits, 1)
      await f.setPaused(true)
    } finally { hold.release() }
    await assertPausedStable(f, await f.fullSnapshot())
    await f.setPaused(false)
    assertGroups(f, await f.finishAll(), [Object.keys(pair)])
  })
})

test('cold unknown reveal returns 404 without creating a data directory', async t => {
  const f = await fixture(t)
  await rejectReveal(f, 'v_unknown', 404)
  assert.ok(fs.existsSync(path.join(f.root, 'data', 'videovault.db')), 'the startup database exists')
})

test('Windows reveal selects a server-resolved filename with spaces, ampersands, commas and Unicode', async t => {
  const name = 'library/folder & spaced/片段, final & copy.mp4'
  const f = await fixture(t, { [name]: 'fixture media, never an executable' })
  await f.restart() // Reveal is the first request: no warm catalog dependency.
  await f.readOnly(async () => {
    assert.equal(await f.api('POST', revealRoute(f.ids[name]), {}), null)
    assert.equal(f.launches.length, 1)
    assertExplorer(f.launches[0], f.paths[name])
    assert.deepEqual(f.io.reads, [], 'reveal resolves/stats a source without opening media bytes')
  })
})

test('reveal waits for the spawn event rather than treating an unstarted child as success', async t => {
  const f = await fixture(t, pair)
  f.launcher.hold = true
  let responded = false
  const request = f.request('POST', revealRoute(f.ids['library/first.mp4']), {}).then(response => {
    responded = true
    return response
  })
  try {
    await until(() => f.launcher.pending.length > 0, 'recorded spawn')
    // A separate HTTP round-trip provides a deterministic opportunity to answer.
    await f.api('GET', '/api/videos')
    assert.equal(responded, false, 'success must wait until the child emits spawn')
  } finally {
    f.launcher.hold = false
    for (const complete of f.launcher.pending.splice(0)) complete()
  }
  const response = await request
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { success: true, data: null })
})

test('unknown and malformed reveal IDs never launch a process or accept an arbitrary input path', async t => {
  const f = await fixture(t, pair)
  await rejectReveal(f, 'v_unknown', 404)
  for (const id of ['bad-id', 'bad.id', 'bad id', '../outside', 'C:\\Windows\\calc.exe', '视频', 'v_\u0000']) {
    await rejectReveal(f, id, 400)
  }
  // Unexpected body/query path fields may be rejected or ignored, but can never
  // redirect Explorer. No assertion assumes an undocumented body schema.
  const id = f.ids['library/first.mp4']
  const injected = path.join(f.root, 'not-a-scanned-source.exe')
  for (const [route, body] of [
    [revealRoute(id), { path: injected, command: 'calc.exe', args: ['/root,'] }],
    [`${revealRoute(id)}?path=${encodeURIComponent(injected)}`, {}],
  ]) {
    await f.readOnly(async () => {
      const count = f.launches.length
      const response = await f.request('POST', route, body)
      assert.ok([200, 400].includes(response.status))
      if (response.status === 200) {
        assert.equal(f.launches.length, count + 1)
        assertExplorer(f.launches[count], f.paths['library/first.mp4'])
      } else assert.equal(f.launches.length, count)
    })
  }
})

test('cold reveal rejects retained inactive, prefix-sibling, deleted-file and deleted-folder IDs', async t => {
  const f = await fixture(t, {
    'current/a.mp4': 'a', 'current/missing.mp4': 'b',
    'current-extra/sibling.mp4': 'c', 'old/history.mp4': 'd', 'gone/removed.mp4': 'e',
  })
  await f.remove('current-extra')
  await f.remove('old')
  fs.unlinkSync(f.paths['current/missing.mp4'])
  fs.rmSync(path.join(f.root, 'gone'), { recursive: true })
  for (const cold of [false, true]) {
    if (cold) await f.restart()
    for (const key of ['current/missing.mp4', 'current-extra/sibling.mp4', 'old/history.mp4', 'gone/removed.mp4']) {
      await rejectReveal(f, f.ids[key], 404)
    }
  }
  await f.remove('current')
  await f.restart()
  await rejectReveal(f, f.ids['current/a.mp4'], 404)
  await f.add('current')
  await f.readOnly(async () => {
    assert.equal(await f.api('POST', revealRoute(f.ids['current/a.mp4']), {}), null)
    assertExplorer(f.launches[0], f.paths['current/a.mp4'])
  })
})

test('reveal immediately invalidates a previously successful path after deletion or removal', async t => {
  const f = await fixture(t, pair)
  const id = f.ids['library/first.mp4']
  await f.readOnly(() => f.api('POST', revealRoute(id), {}))
  fs.unlinkSync(f.paths['library/first.mp4'])
  await rejectReveal(f, id, 404)
  fs.writeFileSync(f.paths['library/first.mp4'], pair['library/first.mp4'])
  await f.readOnly(() => f.api('POST', revealRoute(id), {}))
  await f.remove('library')
  await rejectReveal(f, id, 404)
})

test('Linux reveal opens the containing folder instead of refusing', async t => {
  const f = await fixture(t, pair, { platform: 'linux' })
  const id = f.ids['library/first.mp4']
  await f.readOnly(async () => {
    assert.equal(await f.api('POST', revealRoute(id), {}), null)
  })
  assert.equal(f.launches.length, 1)
  assert.equal(f.launches[0].command, 'xdg-open', 'Linux uses the desktop opener, not Explorer')
  assert.deepEqual(f.launches[0].args, [path.dirname(f.paths['library/first.mp4'])])
  assert.equal(f.launches[0].options.detached, true)
})

test('foreign/null/malformed Origins and remote sockets return 403 even with spoofed local headers', async t => {
  const f = await fixture(t, pair)
  const id = f.ids['library/first.mp4']
  for (const origin of ['https://attacker.example', 'http://localhost.attacker.example',
    'http://127.0.0.1.attacker.example', 'http://localhost@attacker.example', 'null', 'not a URL']) {
    await rejectReveal(f, id, 403, { headers: { Origin: origin } })
  }
  for (const remoteAddress of ['192.0.2.15', '::ffff:192.0.2.15', '2001:db8::15']) {
    await rejectReveal(f, id, 403, {
      remoteAddress, headers: { Origin: f.origin, 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' },
    })
  }
  await f.readOnly(async () => {
    assert.equal(await f.api('POST', revealRoute(id), {}, 200, { headers: { Origin: f.origin } }), null)
    assertExplorer(f.launches[0], f.paths['library/first.mp4'])
  })
})

for (const outcome of ['error', 'throw']) {
  test(`reveal ${outcome} spawn failure returns 500 and a later explicit retry can succeed`, async t => {
    const f = await fixture(t, pair)
    const route = revealRoute(f.ids['library/first.mp4'])
    await f.readOnly(async () => {
      f.launcher.outcome = outcome
      await f.api('POST', route, {}, 500)
      assert.equal(f.launches.length, 1)
      assertExplorer(f.launches[0], f.paths['library/first.mp4'])
      f.launcher.outcome = 'spawn'
      assert.equal(await f.api('POST', route, {}), null)
      assert.equal(f.launches.length, 2)
      assertExplorer(f.launches[1], f.paths['library/first.mp4'])
    })
  })
}

test('prefix mode prefilter never confirms a prefix collision as a duplicate', async t => {
  // Three same-size files: the twins are byte-identical, the cousin differs
  // only in a middle region no 64KB sample chunk (head/mid/tail) and not the
  // 1MB prefix window covers — so all three share one sample group and one
  // truncated prefix digest, and the confirmation stage's full-file re-read
  // is the only thing that can tell them apart. Pins the regression where the
  // confirmation call returned the same truncated digest and the cousin
  // confirmed as a duplicate of the twins.
  const size = 2.5 * 1024 * 1024
  const flipAt = 1.5 * 1024 * 1024
  const flipLength = 4096
  const base = Buffer.alloc(size, 7)
  const cousin = Buffer.from(base)
  cousin.fill(9, flipAt, flipAt + flipLength)
  const f = await fixture(t, {
    'library/twin-a.mp4': base,
    'library/twin-b.mp4': base,
    'library/cousin.mp4': cousin,
  })
  await f.api('POST', duplicateStateRoute, { prefixMb: 1 })
  const data = await f.finishAll()
  assert.equal(data.prefixMb, 1)
  assert.equal(data.total, 3)
  assertGroups(f, data, [['library/twin-a.mp4', 'library/twin-b.mp4']])
  // The fixture's teardown asserts the idle state route; drop the override.
  await f.api('POST', duplicateStateRoute, { prefixMb: 0 })
})

test('a failed confirmation re-read never degrades to the prefix digest', async t => {
  // Twin files share every sample window and the 1MB prefix, so both reach the
  // confirmation stage. Every hashing phase starts with a read at position 0,
  // and the worker hashes serially: sample(a), sample(b), prefix(a), prefix(b),
  // then full(a) — so the third position-0 read on twin-a is exactly the
  // confirmation re-read's first chunk, with both prefix digests already in
  // hand. Rewriting twin-a (same bytes, fresh mtime) precisely then makes that
  // full re-read fail. The video must then land in failed — the stored prefix
  // digest must never stand in as a verdict, or the twins would confirm as
  // duplicates again.
  const size = 2.5 * 1024 * 1024
  const base = Buffer.alloc(size, 7)
  const f = await fixture(t, {
    'library/twin-a.mp4': base,
    'library/twin-b.mp4': base,
  })
  let twinAPositionZeroReads = 0
  f.io.afterRead = ({ file, position }) => {
    if (file !== f.paths['library/twin-a.mp4'] || position !== 0) return
    twinAPositionZeroReads += 1
    // Fail the re-read from its second chunk on. The file bytes on disk stay
    // untouched on purpose: a real modification would change the stat identity
    // and restart the whole run instead of exercising this failure path.
    if (twinAPositionZeroReads === 3) f.io.failReads.add(file)
  }
  await f.api('POST', duplicateStateRoute, { prefixMb: 1 })
  const data = await f.finishAll()
  assert.equal(data.failed, 0, 'a transient re-read failure is not a permanent failure')
  assert.equal(data.deferred, 1, 'twin-a is deferred, never confirmed from its prefix digest')
  assert.equal(data.processed, 1, 'only the fully readable twin completed')
  assertGroups(f, data, [])
  // The fixture's teardown asserts the idle state route; drop the override.
  await f.api('POST', duplicateStateRoute, { prefixMb: 0 })
})
