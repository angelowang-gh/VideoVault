'use strict'

// Regression tests for the background scene upgrader. Opening a video writes
// its fast random set and queues it for an upgrade to scene chapters. The
// worker used to look once, three seconds later, and drop the video for good
// whenever that set was still being captured — which, at 8–10 s a set on a
// real file, was always. Scene chapters then only ever came from a manual
// regenerate. The other suites disable the upgrader; it stays on here.

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('../test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '../..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const ffmpegPath = projectRequire('ffmpeg-static')
const { spawnSync } = projectRequire('child_process')
const sourcePath = path.join(__dirname, '..', 'index.ts')
const compiledServer = require('../server-bundle.cjs')
assert.notEqual(process.env.VIDEOVAULT_SCENE_UPGRADE, '0', 'these tests need the upgrader on')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// What a spawn is for, by the shape of its command line: the duration probe
// is a bare `-i` run, the scene detection has the select filter, and a
// capture writes frames.
const isProbe = args => args.includes('-i') && !args.includes('-frames:v') && !args.some(arg => arg.includes('select='))
const isDetection = args => args.some(arg => arg.includes('select='))
const isCapture = args => args.includes('-frames:v')

async function startServer(tempRoot) {
  let capturedApp
  const spawnCalls = []
  const running = new Set()
  const holds = new Set()
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const trackedChildProcess = {
    ...childProcess,
    spawn(command, args, options) {
      assert.equal(command, ffmpegPath, 'use the installed real FFmpeg')
      const input = args[args.indexOf('-i') + 1]
      const relative = path.relative(tempRoot, input)
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
        'FFmpeg must only read temporary fixture files')
      spawnCalls.push([...args])
      const proc = childProcess.spawn(command, args, { ...options, timeout: 60000 })
      const closed = new Promise(resolve => proc.once('close', resolve))
      running.add(closed)
      closed.then(() => running.delete(closed))
      const hold = [...holds].find(item => !item.matched && item.predicate(args))
      if (hold) {
        hold.matched = true
        const emit = proc.emit
        // Finish real FFmpeg, but hold its completion event: the server keeps
        // treating the job as in flight until the test lets it land.
        proc.emit = function (event, ...values) {
          if (event !== 'close' || hold.released) return emit.call(this, event, ...values)
          hold.resume = () => {
            proc.emit = emit
            emit.call(proc, event, ...values)
          }
          hold.arrive()
          return true
        }
      }
      return proc
    },
  }
  const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'child_process' || id === 'node:child_process') return trackedChildProcess
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname: path.dirname(sourcePath),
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
    spawnCalls,
    state: module.exports.__test,
    holdNextSpawn(predicate) {
      let arrive
      let timer
      const reached = new Promise((resolve, reject) => {
        arrive = () => { clearTimeout(timer); resolve() }
        timer = setTimeout(() => reject(new Error('Expected FFmpeg completion was not reached')), 15000)
        timer.unref()
      })
      const hold = {
        predicate, reached, arrive, matched: false, released: false,
        release() {
          clearTimeout(timer)
          hold.released = true
          hold.resume?.()
          holds.delete(hold)
        },
      }
      holds.add(hold)
      return hold
    },
    async stop() {
      for (const hold of holds) hold.release()
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })
      }
      // Let any in-flight generation finish before closing the database, so
      // no verdict lands on a closed handle.
      while (running.size) await Promise.all([...running])
      if (typeof module.exports.__closeDatabase === 'function') module.exports.__closeDatabase()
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
            resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), body: null })
          })
        })
        req.on('error', reject)
        req.setTimeout(120000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      }).then(response => ({ ...response, body: safeParse(response.text) }))
    },
  }
}

function safeParse(text) {
  try { return JSON.parse(text) } catch { return null }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-scene-upgrade-'))
  let server
  t.after(async () => {
    try {
      // Jobs first (the upgrader's pass included once it is registered), then
      // the processes, then the database.
      if (server && typeof server.state.mediaWaitIdle === 'function') await server.state.mediaWaitIdle()
      await server?.stop()
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)

  const healthy = path.join(library, 'healthy.mp4')
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=3',
    '-an', '-c:v', 'mpeg4', '-q:v', '5', healthy,
  ], { timeout: 30000 })
  assert.equal(result.status, 0, `ffmpeg fixture failed: ${result.stderr}`)
  const broken = path.join(library, 'broken.avi')
  fs.writeFileSync(broken, Buffer.alloc(65536, 7))

  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { path: library })
  assert.equal(scan.status, 200, scan.text)
  const catalog = await server.request('GET', '/api/videos')
  assert.equal(catalog.status, 200, catalog.text)
  const videos = catalog.body.data.videos
  const target = file => {
    const found = videos.find(item => item.path === file)
    assert.ok(found, `${file} must be scanned`)
    return { id: found.id, file, route: `/api/videos/${found.id}/shots`, metaPath: path.join(root, 'data', 'shots', found.id, 'meta.json') }
  }
  return {
    server,
    healthy: target(healthy),
    broken: target(broken),
    // null until a set has landed; the file is absent while one is generating.
    metaOf: video => safeParse(readOrMissing(video.metaPath)),
    spawnsFor: video => server.spawnCalls.filter(args => args.includes(video.file)),
  }
}

function readOrMissing(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

// Waits until the set's meta.json exists, then returns it.
async function awaitSet(f, video, what) {
  const deadline = Date.now() + 60000
  for (;;) {
    const meta = f.metaOf(video)
    if (meta) return meta
    assert.ok(Date.now() < deadline, `${what} did not land`)
    await sleep(25)
  }
}

// Waits until a spawn of the given kind has run for the video; returns how
// many have. A deadline with a message, so a pass that never starts fails on
// its own assertion rather than on a held completion event.
async function awaitSpawn(f, video, kind, what) {
  const deadline = Date.now() + 60000
  for (;;) {
    const count = f.spawnsFor(video).filter(kind).length
    if (count > 0) return count
    assert.ok(Date.now() < deadline, what)
    await sleep(25)
  }
}

test('a set still being captured when its turn comes is upgraded once it lands', { timeout: 120000 }, async t => {
  const f = await fixture(t)
  const fastHold = f.server.holdNextSpawn(isCapture)
  const opened = await f.server.request('POST', `${f.healthy.route}/ensure`)
  assert.equal(opened.status, 202, opened.text)
  await fastHold.reached
  // FFmpeg has written the fast set; the server is still waiting to be told.
  assert.equal(f.spawnsFor(f.healthy).length, 2, 'a duration probe and the capture, nothing else so far')

  // The worker's turn comes three seconds in and finds the job still busy.
  await sleep(4500)
  assert.equal(f.spawnsFor(f.healthy).filter(isDetection).length, 0,
    'a scene pass must not run on top of a capture that is still in flight')
  assert.equal(f.metaOf(f.healthy), null, 'nothing has landed while the capture is held')

  // The upgrade's own capture will be held in turn, to look at it mid-flight.
  const upgradeHold = f.server.holdNextSpawn(isCapture)
  // Its own deadline must not be what fails this test: the assertions below
  // say what went wrong first.
  upgradeHold.reached.catch(() => {})
  fastHold.release()
  // The fast set lands at once and is served first: the scene pass keeps its
  // grace period instead of replacing the set in the same breath.
  await sleep(1500)
  assert.equal(f.spawnsFor(f.healthy).filter(isDetection).length, 0,
    'no scene detection during the grace period after the fast capture was released')
  const fast = await awaitSet(f, f.healthy, 'the fast set')
  assert.equal(fast.mode, 'random')

  // Then the scene pass starts — detection, then a capture that is held
  // here. The worker used to drop the video when it found the capture busy.
  const detected = await awaitSpawn(f, f.healthy, isDetection,
    'the scene upgrade did not start once the fast capture landed: the worker dropped the video')
  assert.equal(detected, 1)
  await upgradeHold.reached
  // While it runs the pass is a job like any other: the read route says so,
  // and a second open joins it instead of writing the same directory from a
  // second process.
  const during = await f.server.request('GET', f.healthy.route)
  assert.equal(during.status, 202, `the read route must report the pass as pending, got ${during.status}`)
  assert.equal(during.body.data.pending, true)
  const again = await f.server.request('POST', `${f.healthy.route}/ensure`)
  assert.equal(again.status, 202, again.text)
  const spawnsBeforeRelease = f.spawnsFor(f.healthy).length

  upgradeHold.release()
  const upgraded = await awaitSet(f, f.healthy, 'the upgraded set')
  assert.ok(upgraded.generatedAt > fast.generatedAt, 'a new generation replaced the fast set')
  const settled = await f.server.request('GET', f.healthy.route)
  assert.equal(settled.status, 200, settled.text)
  assert.equal(settled.body.data.version, upgraded.generatedAt)
  assert.ok(settled.body.data.shots.length >= 1)

  const spawns = f.spawnsFor(f.healthy)
  const kinds = spawns.map(args => (isProbe(args) ? 'probe' : isDetection(args) ? 'detection' : isCapture(args) ? 'capture' : 'other'))
  assert.deepEqual(kinds.slice(0, 4), ['probe', 'capture', 'detection', 'capture'],
    'probe once, capture the fast set, detect scenes once, capture again — in that order')
  assert.equal(kinds.filter(kind => kind === 'probe').length, 1,
    'the scene pass reads the duration the fast set recorded instead of probing again')
  assert.equal(spawns.length, spawnsBeforeRelease, 'the second open added no process: it joined the running pass')
  assert.equal(kinds.filter(kind => kind === 'other').length, 0)
})

test('a fast set that failed is never upgraded and spawns nothing afterwards', { timeout: 120000 }, async t => {
  const f = await fixture(t)
  const failed = await f.server.request('POST', `${f.broken.route}/ensure`)
  assert.equal(failed.status, 202, failed.text)
  const healthy = await f.server.request('POST', `${f.healthy.route}/ensure`)
  assert.equal(healthy.status, 202, healthy.text)

  const fast = await awaitSet(f, f.healthy, 'the healthy fast set')
  // The upgrader is serial: the healthy video's upgrade (grace, detection,
  // capture) is proof that the broken video's turn — taken right before or
  // right after it — has passed too.
  const deadline = Date.now() + 60000
  while (!(f.metaOf(f.healthy)?.generatedAt > fast.generatedAt)) {
    assert.ok(Date.now() < deadline, 'the healthy video was not upgraded')
    await sleep(25)
  }
  assert.equal(f.metaOf(f.broken), null, 'an undecodable source never gains a set')

  const kinds = f.spawnsFor(f.broken).map(args => (isProbe(args) ? 'probe' : isDetection(args) ? 'detection' : isCapture(args) ? 'capture' : 'other'))
  assert.equal(kinds.filter(kind => kind === 'detection').length, 0, 'no scene detection for a source ffmpeg cannot read')
  assert.equal(kinds.filter(kind => kind === 'capture').length, 0)
  assert.equal(kinds.filter(kind => kind === 'probe').length, 1, 'its one probe is the one that proved it undecodable')
  assert.equal(f.server.state.isDecodeFailureCached(f.broken.id), true)
})
