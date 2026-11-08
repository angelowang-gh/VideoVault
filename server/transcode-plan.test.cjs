'use strict'

// Encoder-probe acceptance: the candidates probe in parallel (the serial loop
// burned up to 40s while the HLS first-segment window is 30s — first-play 503s
// on GPU-less machines), and a fresh persisted result seeds the second cold
// start so it plays without probing at all.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const { createRequire } = require('node:module')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = require('./server-bundle.cjs')

const HW_CANDIDATE_IDS = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf']

// Compiles the bundle in a VM whose cwd is a fresh temp root (DATA_DIR).
// Probe-shaped spawns (`testsrc=`) resolve close(0) after spawnDelayMs so the
// parallel/serial difference is measurable; anything else refuses to spawn.
function bootSandbox({ spawnDelayMs = 0, seedAvailable, seedProbedAt } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-encprobe-'))
  if (seedAvailable !== undefined) {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true })
    fs.writeFileSync(path.join(root, 'data', 'encoder-probe.json'), JSON.stringify({
      probedAt: seedProbedAt ?? Date.now(),
      available: seedAvailable,
    }))
  }
  const spawnCalls = []
  const events = projectRequire('events')
  const trackedChildProcess = {
    ...projectRequire('child_process'),
    spawn: (command, args, options) => {
      spawnCalls.push([...args])
      if (Array.isArray(args) && args.some(arg => String(arg).startsWith('testsrc='))) {
        const child = new events.EventEmitter()
        child.unref = () => {}
        child.kill = () => {}
        setTimeout(() => child.emit('close', 0), spawnDelayMs)
        return child
      }
      throw new Error('unexpected spawn in encoder-probe test: ' + args.join(' '))
    },
  }
  const module = { exports: {} }
  // express.listen must be stubbed or the bundle binds port 3001 for real and
  // the runner never exits (and a second boot lands on EADDRINUSE).
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    capturedApp = projectRequire('express')(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, projectRequire('express'))
  vm.runInNewContext(compiledServer, {
    require: id => id === 'child_process' || id === 'node:child_process' ? trackedChildProcess
      : id === 'express' ? wrappedExpress : projectRequire(id),
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    process: Object.create(process, {
      cwd: { value: () => root },
      env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
    }),
    Buffer, TextDecoder, TextEncoder, console,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
  }, { filename: sourcePath, timeout: 15000 })
  assert.equal(typeof capturedApp, 'function', 'the server must register its app')
  const hooks = {
    root, spawnCalls,
    probe: force => module.exports.__test.encoderProbeTest.probe(force),
    reset: () => module.exports.__test.encoderProbeTest.reset(),
    cached: () => module.exports.__test.encoderProbeTest.cached(),
    settled: () => module.exports.__test.encoderProbeTest.settled(),
    close: () => module.exports.__closeDatabase?.(),
  }
  return hooks
}

function teardown(t, hooks) {
  t.after(async () => {
    try { hooks.close() } catch { /* already closed */ }
    fs.rmSync(hooks.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
}

test('candidates probe in parallel, the result lands in memory and on disk', async t => {
  const hooks = bootSandbox({ spawnDelayMs: 700 })
  teardown(t, hooks)
  assert.equal(hooks.settled(), false, 'no persisted seed: nothing is settled at boot')

  const started = Date.now()
  const available = await hooks.probe(true)
  const elapsed = Date.now() - started
  assert.deepEqual(Array.from(available).sort(), HW_CANDIDATE_IDS.sort(), 'every candidate answers')
  assert.ok(elapsed < 2200, `parallel probing must not serialize (${elapsed}ms; serial would be ≥2800ms)`)
  assert.equal(hooks.spawnCalls.length, HW_CANDIDATE_IDS.length, 'one spawn per candidate')
  assert.equal(hooks.settled(), true)

  const persisted = JSON.parse(fs.readFileSync(path.join(hooks.root, 'data', 'encoder-probe.json'), 'utf8'))
  assert.deepEqual(persisted.available.sort(), HW_CANDIDATE_IDS.sort(), 'the result is persisted for the next boot')
})

test('a fresh persisted seed answers at boot without any probe spawn', async t => {
  const hooks = bootSandbox({ seedAvailable: ['h264_nvenc'] })
  teardown(t, hooks)
  assert.equal(hooks.settled(), true, 'the persisted seed settles the probe at module load')
  assert.deepEqual(Array.from(hooks.cached()), ['h264_nvenc'])
  assert.equal(hooks.spawnCalls.length, 0, 'booting must not probe when a fresh seed exists')

  // The 5-minute in-memory freshness keeps the seed authoritative without
  // spawning; the transcode path reads exactly this cache.
  const again = await hooks.probe(false)
  assert.deepEqual(Array.from(again), ['h264_nvenc'])
  assert.equal(hooks.spawnCalls.length, 0)
})

test('a stale persisted seed is ignored and force-probing rewrites the file', async t => {
  const hooks = bootSandbox({
    seedAvailable: ['h264_nvenc'],
    seedProbedAt: Date.now() - 25 * 60 * 60 * 1000,
  })
  teardown(t, hooks)
  assert.equal(hooks.settled(), false, 'a seed older than a day must not be trusted')

  const available = await hooks.probe(true)
  assert.deepEqual(Array.from(available).sort(), HW_CANDIDATE_IDS.sort())
  const persisted = JSON.parse(fs.readFileSync(path.join(hooks.root, 'data', 'encoder-probe.json'), 'utf8'))
  assert.deepEqual(persisted.available.sort(), HW_CANDIDATE_IDS.sort(), 'the rewritten seed carries the fresh result')
  assert.ok(Date.now() - persisted.probedAt < 60_000, 'the rewritten seed carries a fresh timestamp')
})
