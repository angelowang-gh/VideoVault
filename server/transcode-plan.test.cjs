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
const { makeIsolatedProcess } = require('./test-process.cjs')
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
function bootSandbox({ spawnDelayMs = 0, seedAvailable, seedProbedAt, probeExitCode = 0, filterProbeRetryTtlMs, filterProbeCloses = false } = {}) {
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
        setTimeout(() => child.emit('close', probeExitCode), spawnDelayMs)
        return child
      }
      if (Array.isArray(args) && args.includes('-filters')) {
        // A `-filters` child that streams its listing and either closes (a
        // complete listing) or never closes (a wedged child whose timeout
        // answer must settle the probe from the accumulated output).
        const child = new events.EventEmitter()
        child.unref = () => {}
        child.kill = () => {}
        child.stdout = new events.EventEmitter()
        setTimeout(() => {
          child.stdout.emit('data', Buffer.from(' ... zscale ... tonemap ...'))
          if (filterProbeCloses) child.emit('close', 0)
        }, 40)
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
    process: makeIsolatedProcess( {
      cwd: { value: () => root },
      env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
    }),
    Buffer, TextDecoder, TextEncoder, console,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
  }, { filename: sourcePath, timeout: 15000 })
  assert.equal(typeof capturedApp, 'function', 'the server must register its app')
  if (filterProbeRetryTtlMs !== undefined) {
    module.exports.__test.encoderProbeTest.setFilterProbeRetryTtl(filterProbeRetryTtlMs)
  }
  const hooks = {
    root, spawnCalls,
    probe: force => module.exports.__test.encoderProbeTest.probe(force),
    reset: () => module.exports.__test.encoderProbeTest.reset(),
    cached: () => module.exports.__test.encoderProbeTest.cached(),
    settled: () => module.exports.__test.encoderProbeTest.settled(),
    probeFilters: timeoutMs => module.exports.__test.encoderProbeTest.probeFilters(timeoutMs),
    close: () => module.exports.__closeDatabase?.(),
  }
  return hooks
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function teardown(t, hooks) {
  t.after(async () => {
    try { hooks.close() } catch { /* already closed */ }
    fs.rmSync(hooks.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
}

test('candidates probe two at a time, the result lands in memory and on disk', async t => {
  const hooks = bootSandbox({ spawnDelayMs: 700 })
  teardown(t, hooks)
  assert.equal(hooks.settled(), false, 'no persisted seed: nothing is settled at boot')

  const started = Date.now()
  const available = await hooks.probe(true)
  const elapsed = Date.now() - started
  assert.deepEqual(Array.from(available).sort(), HW_CANDIDATE_IDS.sort(), 'every candidate answers')
  assert.ok(elapsed >= 1200, `two-lane probing should take both batches (${elapsed}ms)`)
  assert.ok(elapsed < 2200, `two-lane probing must stay far below the serial bound (${elapsed}ms; serial would be ≥2800ms)`)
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

test('an all-fail probe is not persisted and re-probes instead of locking hardware out', async t => {
  const hooks = bootSandbox({ spawnDelayMs: 30, probeExitCode: 1 })
  teardown(t, hooks)
  const available = await hooks.probe(true)
  assert.deepEqual(Array.from(available), [], 'no candidate survives a failing probe')
  assert.equal(fs.existsSync(path.join(hooks.root, 'data', 'encoder-probe.json')), false,
    'an empty result must not be persisted — a transient failure must not disable hardware for a day')
  assert.equal(hooks.settled(), false, 'an empty answer reads as unsettled so the play path re-probes')

  // The 5-minute in-memory freshness bounds the re-probe: an immediate
  // low-effort probe answers from the cache without spawning again.
  const spawnedBefore = hooks.spawnCalls.length
  await hooks.probe(false)
  assert.equal(hooks.spawnCalls.length, spawnedBefore, 'the freshness window prevents a probe storm')
})

test('a persisted seed with unknown encoder ids is rejected', async t => {
  const hooks = bootSandbox({ seedAvailable: ['h264_superGPU', 'h264_nvenc'] })
  teardown(t, hooks)
  // The bogus id is filtered, leaving the known one — partial seeds stay valid,
  // fully-unknown seeds behave like no seed at all.
  assert.deepEqual(Array.from(hooks.cached()), ['h264_nvenc'])
  assert.equal(hooks.settled(), true)

  const allBogus = bootSandbox({ seedAvailable: ['h264_superGPU'] })
  teardown(t, allBogus)
  assert.equal(allBogus.settled(), false, 'a seed with no known id must not settle the probe')
})

test('probeFilterSupport settles on the timeout with the output it already saw', async t => {
  const hooks = bootSandbox({})
  teardown(t, hooks)
  const started = Date.now()
  const filters = await hooks.probeFilters(200)
  const elapsed = Date.now() - started
  assert.equal(filters.zscale, true, 'zscale must be parsed from the accumulated output')
  assert.equal(filters.tonemap, true, 'tonemap must be parsed from the accumulated output')
  assert.ok(elapsed < 5000, `the timeout must settle the probe (${elapsed}ms), never leave it pending`)
  // Settled once: an immediate second call answers from the short-TTL cache
  // without spawning — the truncated listing still serves the current play.
  const before = hooks.spawnCalls.length
  await hooks.probeFilters(200)
  assert.equal(hooks.spawnCalls.length, before, 'an immediate re-probe is answered from the timeout cache')
})

test('a timeout filter answer expires and re-probes instead of persisting for the session', async t => {
  const hooks = bootSandbox({ filterProbeRetryTtlMs: 100 })
  teardown(t, hooks)
  await hooks.probeFilters(150)
  const afterFirst = hooks.spawnCalls.length
  // Inside the TTL: cached. After it: a wedged -filters child must not poison
  // the module-level answer forever — the retry spawns again.
  await hooks.probeFilters(150)
  assert.equal(hooks.spawnCalls.length, afterFirst, 'the short TTL serves immediate repeats from cache')
  await sleep(120)
  await hooks.probeFilters(150)
  assert.equal(hooks.spawnCalls.length, afterFirst + 1, 'an expired timeout answer must re-probe, not stick for the session')
})

test('a clean -filters exit is cached for the life of the process', async t => {
  const hooks = bootSandbox({ filterProbeRetryTtlMs: 100, filterProbeCloses: true })
  teardown(t, hooks)
  const filters = await hooks.probeFilters(1000)
  assert.equal(filters.zscale, true)
  assert.equal(filters.tonemap, true)
  const afterFirst = hooks.spawnCalls.length
  // Well past any TTL a complete listing must keep answering from cache: the
  // completeness is proven by the child exiting 0, not by the clock.
  await sleep(150)
  await hooks.probeFilters(1000)
  assert.equal(hooks.spawnCalls.length, afterFirst, 'a complete answer is permanent — no re-probe after the retry TTL')
})
