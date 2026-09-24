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
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const ts = projectRequire('typescript')
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
// Exercise actual routes without starting the production listener or loading its data.
const compiledServer = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  fileName: sourcePath,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText
const duplicateRoute = '/api/video-duplicates'
const duplicateStateRoute = `${duplicateRoute}/state`
const revealRoute = id => `/api/videos/${encodeURIComponent(id)}/reveal`
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const normalizeGroups = groups => groups.map(group => [...group].sort()).sort((a, b) =>
  JSON.stringify(a).localeCompare(JSON.stringify(b)))
const turn = () => new Promise(resolve => setImmediate(resolve))

async function until(check, message, timeout = 5000) {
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
    reads: [], writes: [], hashes: [], opens: [], violations: [], holds: new Set(),
    failReads: new Set(), afterRead: null, readOnly: false, activeReads: 0,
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
        } else assert.match(String(key), metadata, `Uninstrumented promises method: ${String(key)}`)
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
        } else assert.match(String(key), metadata, `Uninstrumented fs method: ${String(key)}`)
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
  io.hold = predicate => {
    let resume
    const hold = {
      predicate, hits: 0, released: false,
      wait: new Promise(resolve => { resume = resolve }),
      release() { hold.released = true; resume(); io.holds.delete(hold) },
    }
    io.holds.add(hold)
    return hold
  }
  io.reset = () => { io.reads.length = 0; io.writes.length = 0; io.hashes.length = 0; io.opens.length = 0 }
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
  const isolatedProcess = Object.create(process, {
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
    request(method, route, body, { headers = {}, remoteAddress, rawBody } = {}) {
      if ([duplicateRoute, duplicateStateRoute].includes(route)) requestedDuplicates = true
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
        req.setTimeout(5000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
    async stop() {
      io.afterRead = null
      for (const hold of io.holds) hold.release()
      for (const complete of launcher.pending.splice(0)) complete()
      try {
        if (requestedDuplicates) {
          const resumed = await harness.request('POST', duplicateStateRoute, { paused: false })
          assert.deepEqual(resumed, { status: 200, body: { success: true, data: { paused: false } } })
          await until(async () => {
            const response = await harness.request('GET', duplicateRoute)
            assert.equal(response.status, 200)
            return !response.body.data.running && !response.body.data.paused
          }, 'unpaused duplicate worker to finish before fixture cleanup')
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

// Compare every byte and mtime, including app-data and directories, ignoring atime.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-duplicates-'))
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
  const beforeStartup = diskState(root)
  server = await startServer(root, options)
  assert.deepEqual(diskState(root), beforeStartup, 'cold startup must not write')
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
      const data = await f.api('GET', duplicateRoute)
      assertDuplicateShape(data)
      return data
    },
    async setPaused(paused, requestOptions) {
      const response = await f.request('POST', duplicateStateRoute, { paused }, requestOptions)
      assert.deepEqual(response, { status: 200, body: { success: true, data: { paused } } })
    },
    async finish() {
      return until(async () => {
        const data = await f.snapshot()
        return !data.running && !data.paused && data
      }, 'unpaused duplicate completion')
    },
    readData: () => JSON.parse(fs.readFileSync(f.dataFile, 'utf8')),
    async restart() { await server.stop(); server = await startServer(root, options) },
    async readOnly(action) {
      server.io.reset()
      const before = diskState(root)
      server.io.readOnly = true
      try { return await action() } finally {
        server.io.readOnly = false
        assert.deepEqual(server.io.writes, [], 'feature requests must make zero writes, even identical saves')
        assert.deepEqual(diskState(root), before, 'all source/data bytes and mtimes must remain stable')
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
    fs.utimesSync(f.dataFile, new Date('2001-01-01'), new Date('2001-01-01'))
  }
  return f
}

function assertDuplicateShape(data) {
  assert.deepEqual(Object.keys(data).sort(), ['failed', 'groups', 'paused', 'processed', 'running', 'total'])
  assert.equal(typeof data.running, 'boolean')
  assert.equal(typeof data.paused, 'boolean')
  assert.equal(data.running && data.paused, false, 'paused workers are not reported as running')
  for (const key of ['processed', 'total', 'failed']) assert.ok(Number.isInteger(data[key]) && data[key] >= 0, key)
  assert.ok(data.processed <= data.total)
  assert.ok(data.failed <= data.total)
  if (!data.running && !data.paused) assert.equal(data.processed, data.total, 'completed jobs account for every candidate')
  assert.ok(Array.isArray(data.groups))
  const seen = new Set()
  for (const group of data.groups) {
    assert.ok(Array.isArray(group) && group.length >= 2)
    for (const id of group) {
      assert.equal(typeof id, 'string')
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

async function holdNextDuplicateRead(f, file, stage) {
  let hold
  f.io.afterRead = event => {
    if (event.file !== file || event.bytes !== (stage === 'sample' ? sampleBytes : fullChunkBytes)) return
    // Install before the completed read returns, so the next sample/stream
    // prefetch cannot outrun the HTTP pause request.
    f.io.afterRead = null
    hold = f.io.hold(candidate => candidate === file)
  }
  try {
    await f.snapshot()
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

test('cold empty duplicates return an empty completed snapshot without creating data', async t => {
  const f = await fixture(t)
  await f.readOnly(async () => {
    assert.deepEqual(await f.finish(), { groups: [], running: false, paused: false, processed: 0, total: 0, failed: 0 })
  })
  assert.equal(fs.existsSync(path.join(f.root, 'data')), false)
})

test('paused startup and repeated polls read no media; resume completes with real hashes', async t => {
  const f = await fixture(t, { ...pair, 'library/singleton.mp4': 'one' }, { paused: true })
  assert.deepEqual(f.io.reads, [], 'startup and catalog access do not start binary IO')
  await f.readOnly(async () => {
    const paused = await f.snapshot()
    assert.deepEqual(paused, { groups: [], running: false, paused: true, processed: 0, total: 3, failed: 0 })
    const polls = await Promise.all(Array.from({ length: 8 }, () => f.snapshot()))
    for (const poll of polls) assert.deepEqual(poll, paused)
    assert.equal((await f.api('GET', '/api/videos')).total, 3)
    await assertPausedStable(f, paused)
    assert.deepEqual(f.io.reads, [])
    assert.deepEqual(f.io.opens, [])
    assert.deepEqual(f.io.hashes, [])
    await f.setPaused(false)
    const result = await f.finish()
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
      if (paused) assert.deepEqual(await f.snapshot(), {
        groups: [], running: false, paused: true, processed: 0, total: 0, failed: 0,
      })
      else assert.equal((await f.finish()).paused, false)
    }
    assert.deepEqual(f.io.reads, [])
    assert.deepEqual(f.io.hashes, [])
    assert.deepEqual(f.launches, [])
  })
  assert.equal(fs.existsSync(path.join(f.root, 'data')), false)
  // Deliberately leave it paused: stop must resume/drain before deleting the fixture.
})

test('fixture restart drains a held paused worker before replacing its server', async t => {
  const f = await fixture(t, pair)
  const oldIO = f.io
  await f.readOnly(async () => {
    f.io.hold(() => true) // Intentionally leave both the IO hold and worker paused for stop().
    await f.snapshot()
    await until(() => f.io.activeReads > 0, 'held worker before fixture restart')
    await f.setPaused(true)
    assert.equal((await f.snapshot()).paused, true)
    assert.equal(f.io.openFiles.length, 1)
  })
  const before = diskState(f.root)
  await f.restart()
  assert.equal(oldIO.activeReads, 0)
  assert.deepEqual(oldIO.openFiles, [])
  assert.equal(oldIO.holds.size, 0)
  assert.equal(oldIO.hashes.filter(hash => hash.digest === sha256(pair['library/first.mp4'])).length, 2,
    'stop resumes and finishes the worker instead of treating paused as completed')
  assert.deepEqual(oldIO.writes, [])
  assert.deepEqual(diskState(f.root), before, 'cleanup controls do not persist the paused state')
  const reads = [...oldIO.reads]
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
  assert.deepEqual(oldIO.reads, reads, 'the stopped server cannot leak reads into its replacement')
})

test('repeated and concurrent pause/resume requests retain one worker and completed hashes', async t => {
  const f = await fixture(t, pair, { paused: true })
  await f.readOnly(async () => {
    const hold = f.io.hold(() => true)
    try {
      const initial = await f.snapshot()
      await Promise.all(Array.from({ length: 6 }, () => f.setPaused(true)))
      assert.deepEqual(await f.snapshot(), initial)
      assert.equal(readStarts(f.io), 0)
      await Promise.all(Array.from({ length: 8 }, () => f.setPaused(false)))
      await until(() => hold.hits > 0, 'one resumed worker at held IO')
      assert.equal(hold.hits, 1)
      const reads = readStarts(f.io)
      const hashes = f.io.hashes.length
      const opens = f.io.opens.length
      await Promise.all(Array.from({ length: 12 }, (_, i) => i % 3 === 0 ? f.snapshot() : f.setPaused(i % 2 === 0)))
      await Promise.all(Array.from({ length: 6 }, () => f.setPaused(true)))
      const paused = await f.snapshot()
      assert.deepEqual(paused, initial)
      assert.equal(readStarts(f.io), reads, 'concurrent state changes do not spawn additional readers')
      assert.equal(f.io.hashes.length, hashes)
      assert.equal(f.io.opens.length, opens)
      await Promise.all(Array.from({ length: 6 }, () => f.setPaused(false)))
      assert.equal((await f.snapshot()).running, true)
      assert.equal(hold.hits, 1)
    } finally { hold.release() }
    assertGroups(f, await f.finish(), [Object.keys(pair)])
    assert.equal(f.io.opens.length, 2, 'each small copy is opened once, not once per resume')
    assert.equal(f.io.hashes.filter(hash => hash.algorithm === 'sha256' && hash.digest).length, 2)
  })
  await f.readOnly(async () => {
    const completed = await f.finish()
    for (const paused of [true, true, false, false]) {
      await f.setPaused(paused)
      assert.deepEqual(await f.snapshot(), { ...completed, paused, running: false })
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
        const progress = await f.snapshot()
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
        const paused = await f.snapshot()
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
        assert.ok((await f.snapshot()).processed >= progress.processed, 'resume never resets confirmed progress')
        const result = await f.finish()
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
    const result = await f.finish()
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
      assertGroups(f, await f.finish(), [])
      assert.deepEqual(f.io.reads, [], 'size-only exclusions do not open/read video content')
      assert.deepEqual(f.io.hashes, [])
    })
  })
}

test('zero-byte copies form a SHA256-confirmed group without a failing empty read stream', async t => {
  const f = await fixture(t, { 'library/a.mp4': '', 'library/b.mp4': '' })
  await f.readOnly(async () => {
    const result = await f.finish()
    assertGroups(f, result, [['library/a.mp4', 'library/b.mp4']])
    assert.equal(result.failed, 0)
    assert.ok(f.io.hashes.some(hash => hash.algorithm === 'sha256' && hash.digest === sha256('')))
  })
})

test('sample mismatches avoid full reads and full SHA256 confirmation', async t => {
  const size = 8 * 1024 * 1024
  const f = await fixture(t, { 'library/a.mp4': Buffer.alloc(size, 0x41), 'library/b.mp4': Buffer.alloc(size, 0x42) })
  await f.readOnly(async () => {
    assertGroups(f, await f.finish(), [])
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
    assertGroups(f, await f.finish(), [['library/a.mp4', 'library/b.mp4']])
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
      const first = await f.snapshot()
      assert.equal(first.running, true)
      assertGroups(f, first, [])
      await until(() => hold.hits > 0, 'held binary IO')
      const initialReads = f.io.reads.length
      const snapshots = await Promise.all(Array.from({ length: 8 }, () => f.snapshot()))
      for (const result of snapshots) {
        assert.equal(result.running, true)
        assertGroups(f, result, [])
        assert.equal(result.processed, first.processed)
        assert.equal(result.total, first.total)
      }
      assert.equal(f.io.reads.length, initialReads, 'polls do not start extra readers while the job is held')
      assert.equal((await f.api('GET', '/api/videos')).total, 2, 'unrelated HTTP is responsive')
    } finally { hold.release() }
    const complete = await f.finish()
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
      await f.snapshot()
      await until(() => hold.hits > 0, 'last copy to reach full read')
      const progress = await f.snapshot()
      assert.equal(progress.running, true)
      assert.equal(progress.total, 3)
      assert.equal(progress.processed, 2)
      assert.equal(progress.failed, 0)
      assertGroups(f, progress, [ordered.slice(0, -1)])
      assert.equal(progress.groups.flat().includes(f.ids[last]), false, 'unread copy is not confirmed')
    } finally { hold.release() }
    assertGroups(f, await f.finish(), [Object.keys(f.ids)])
  })
})

test('completed repeated requests reuse in-memory hashes with zero binary reads and no saves', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
  await f.readOnly(async () => {
    const first = await f.finish()
    assertGroups(f, first, [Object.keys(pair)])
    for (let i = 0; i < 4; i++) assert.deepEqual(await f.snapshot(), first)
    assert.deepEqual(f.io.reads, [])
    assert.deepEqual(f.io.hashes, [])
  })
})

test('adding a candidate starts a new snapshot but reuses unchanged file hashes', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
  const file = path.join(f.root, 'library', 'third.mp4')
  fs.writeFileSync(file, pair['library/first.mp4'])
  const catalog = await f.api('GET', '/api/videos')
  f.ids['library/third.mp4'] = catalog.videos.find(video => video.path === file).id
  await f.readOnly(async () => {
    assertGroups(f, await f.finish(), [[...Object.keys(pair), 'library/third.mp4']])
    assert.ok(f.io.reads.some(read => read.file === file))
    for (const old of Object.values(f.paths)) assert.equal(f.io.reads.some(read => read.file === old), false,
      'unchanged candidates retain their confirmed hashes across snapshot changes')
  })
})

test('same-size mutation with restored mtime invalidates cached groups through ctime', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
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
    const first = await f.snapshot()
    assertGroups(f, first, [], 'stale confirmation must disappear immediately')
    assertGroups(f, await f.finish(), [])
    assert.ok(f.io.reads.some(read => read.file === file), 'changed ctime forces content revalidation')
  })
})

test('deleting and restoring a video invalidates membership live without warming the catalog', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
  const file = f.paths['library/renamed.mkv']
  fs.unlinkSync(file)
  await f.readOnly(async () => { assertGroups(f, await f.snapshot(), []); assertGroups(f, await f.finish(), []) })
  fs.writeFileSync(file, pair['library/renamed.mkv'])
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
})

test('disappearing and restored configured directories are observed without a catalog refresh', async t => {
  const f = await fixture(t, pair)
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
  const library = path.join(f.root, 'library')
  const parked = path.join(f.root, 'temporarily-unconfigured')
  fs.renameSync(library, parked)
  await f.readOnly(async () => { assertGroups(f, await f.snapshot(), []); assertGroups(f, await f.finish(), []) })
  fs.renameSync(parked, library)
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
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
  fs.writeFileSync(f.dataFile, JSON.stringify(data))
  for (const dir of ['current-extra', 'old']) await f.remove(dir)
  fs.rmSync(path.join(f.root, 'gone'), { recursive: true })
  await f.add('current/nested')
  await f.restart()
  const active = ['current/a.mp4', 'current/nested/b.mp4', 'current/nested/c.mp4']
  await f.readOnly(async () => {
    assertGroups(f, await f.finish(), [active]) // First request on the cold app.
    for (const hidden of ['current-extra/sibling.mp4', 'old/archived.mp4', 'gone/missing.mp4']) {
      assert.equal(f.io.reads.some(read => read.file === f.paths[hidden]), false)
    }
  })
  await f.remove('current')
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [active.slice(1)]) })
  await f.remove('current/nested')
  await f.restart()
  await f.readOnly(async () => { assertGroups(f, await f.finish(), []); assert.deepEqual(f.io.reads, []) })
  await f.add('current')
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [active]) })
  const { scanPaths: ignoredBefore, ...before } = data
  const { scanPaths: ignoredAfter, ...after } = f.readData()
  assert.deepEqual(after, before, 'duplicate visibility must never erase historical records')
})

for (const stage of ['full', 'sample']) {
  test(`${stage} read failures finish with failed progress and retain only readable copies`, async t => {
    const bytes = stage === 'sample' ? Buffer.alloc(1024 * 1024, 0x41) : Buffer.from('identical small fixture')
    const f = await fixture(t, { 'library/a.mp4': bytes, 'library/b.mp4': bytes, 'library/unreadable.mp4': bytes })
    f.io.failReads.add(f.paths['library/unreadable.mp4'])
    await f.readOnly(async () => {
      const result = await f.finish()
      assertGroups(f, result, [['library/a.mp4', 'library/b.mp4']])
      assert.equal(result.failed, 1)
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
        const paused = await f.snapshot()
        assertGroups(f, paused, stage === 'full' ? [ordered.slice(0, -1)] : [])
        await assertPausedStable(f, paused)
        assert.deepEqual(f.io.openFiles, [target])
      } finally { hold.release() }
    })
    await f.remove('library') // The explicit scan-path edit, not control, is allowed to save.
    await f.readOnly(async () => {
      const empty = await f.snapshot()
      assert.deepEqual(empty, { groups: [], running: false, paused: true, processed: 0, total: 0, failed: 0 })
      await until(() => f.io.openFiles.length === 0 && f.io.activeReads === 0,
        'cancelled paused worker to close without needing resume')
      await assertPausedStable(f, empty)
      await f.setPaused(false)
      assertGroups(f, await f.finish(), [])
      assert.deepEqual(f.io.reads, [], 'cancelled roots never continue reading or publish old groups')
      assert.deepEqual(f.io.opens, [])
    })
    await f.add('library')
    await f.readOnly(async () => {
      const result = await f.finish()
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
        await assertPausedStable(f, await f.snapshot())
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
      const replacement = await f.snapshot()
      assert.deepEqual(replacement, { groups: [], running: false, paused: true, processed: 0, total: 3, failed: 0 })
      await until(() => f.io.openFiles.length === 0 && f.io.activeReads === 0,
        'changed snapshot to cancel the paused handle before resume')
      await assertPausedStable(f, replacement)
      assert.deepEqual(f.io.reads, [], 'replacement stays paused after cancellation')
      await f.setPaused(false)
      const result = await until(async () => {
        const snapshot = await f.snapshot()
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
      assertGroups(f, await f.finish(), [unchanged])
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
  const dataBefore = diskState(path.join(f.root, 'data'))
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
    const result = await f.finish()
    assert.equal(mutated, true, 'mutation occurred after real full-read bytes, before final stat validation')
    assertGroups(f, result, [['library/a.mp4', 'library/b.mp4']])
    assertGroups(f, await f.finish(), [['library/a.mp4', 'library/b.mp4']])
    assert.deepEqual(f.io.writes, [], 'only the fixture mutator writes; the backend remains read-only')
    assert.deepEqual(diskState(path.join(f.root, 'data')), dataBefore)
  } finally { f.io.afterRead = null }
})

test('removing a scan path while hashing cannot publish the obsolete active snapshot', async t => {
  const f = await fixture(t, pair)
  const hold = f.io.hold(() => true)
  try {
    assert.equal((await f.snapshot()).running, true)
    await until(() => hold.hits > 0, 'held old-snapshot read')
    await f.remove('library')
    const empty = await f.snapshot()
    assertGroups(f, empty, [])
  } finally { hold.release() }
  await f.readOnly(async () => { assertGroups(f, await f.finish(), []) })
  await f.add('library')
  await f.readOnly(async () => { assertGroups(f, await f.finish(), [Object.keys(pair)]) })
})

test('unauthorized and invalid state requests cannot pause or resume a worker', async t => {
  const f = await fixture(t, pair, { paused: true })
  await f.readOnly(async () => {
    const hold = f.io.hold(() => true)
    try {
      for (const paused of [true, false]) {
        await f.setPaused(paused)
        const expected = await f.snapshot()
        if (!paused) await until(() => hold.hits > 0, 'running worker held during rejected controls')
        const started = readStarts(f.io)
        const reject = async (status, body = { paused: !paused }, options) => {
          const response = await f.request('POST', duplicateStateRoute, body, options)
          assert.equal(response.status, status, JSON.stringify({ body, options, response }))
          assert.deepEqual(await f.snapshot(), expected, 'rejected control leaves the complete state unchanged')
          assert.equal(readStarts(f.io), started, 'rejected controls never start another reader')
        }
        for (const origin of ['https://attacker.example', 'http://localhost.attacker.example',
          'http://127.0.0.1.attacker.example', 'http://localhost@attacker.example',
          'null', 'not a URL', `${f.origin}/`, 'file://localhost']) {
          await reject(403, { paused: !paused }, { headers: { Origin: origin } })
        }
        for (const remoteAddress of ['192.0.2.15', '::ffff:192.0.2.15', '2001:db8::15']) {
          await reject(403, { paused: !paused }, {
            remoteAddress, headers: { Origin: f.origin, Host: 'localhost',
              'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' },
          })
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
      }
      assert.deepEqual(f.launches, [], 'scan controls never launch Explorer or another process')
    } finally { hold.release() }
    assertGroups(f, await f.finish(), [Object.keys(pair)])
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
        assert.equal((await f.snapshot()).paused, true)
        await f.setPaused(false, options)
        assert.equal((await f.snapshot()).paused, false)
      }
      await until(() => hold.hits > 0, 'single local-control worker')
      assert.equal(hold.hits, 1)
      await f.setPaused(true)
    } finally { hold.release() }
    await assertPausedStable(f, await f.snapshot())
    await f.setPaused(false)
    assertGroups(f, await f.finish(), [Object.keys(pair)])
  })
})

test('cold unknown reveal returns 404 without creating a data directory', async t => {
  const f = await fixture(t)
  await rejectReveal(f, 'v_unknown', 404)
  assert.equal(fs.existsSync(path.join(f.root, 'data')), false)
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

test('non-Windows reveal returns 501 without attempting any process API', async t => {
  const f = await fixture(t, pair, { platform: 'linux' })
  await rejectReveal(f, f.ids['library/first.mp4'], 501)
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
