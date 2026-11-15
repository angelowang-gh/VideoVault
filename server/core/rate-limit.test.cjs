'use strict'

// Direct coverage for the shared token bucket. Route-level suites only ever
// exercise the burst path; the eviction branch needs 4096 tracked clients, so it
// is compiled on demand with esbuild and driven by a controllable clock —
// the same harness security.test.cjs uses for access.ts.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function compile(entry) {
  return esbuild.buildSync({
    entryPoints: [path.join(__dirname, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
}

function load(entry, { now }) {
  const module = { exports: {} }
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(now())
      else super(...args)
    }
    static now() { return now() }
  }
  vm.runInNewContext(compile(entry), {
    module,
    exports: module.exports,
    require: projectRequire,
    process,
    console,
    Date: FakeDate,
    URL,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  })
  return module.exports
}

test('the burst is spent, then refills at the sustained rate without exceeding capacity', () => {
  let clock = 1_700_000_000_000
  const { createRateLimiter } = load('rate-limit.ts', { now: () => clock })
  const limiter = createRateLimiter({ capacity: 2, refillPerSecond: 0.5 })

  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('a'), false, 'the burst is spent')

  clock += 2000
  assert.equal(limiter.take('a'), true, '2s at 0.5/s restores one token')

  clock += 60_000
  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('a'), false, 'a long idle period must not bank more than capacity')
})

test('a full table evicts the oldest bucket so a new client is still served', () => {
  let clock = 1_700_000_000_000
  const { createRateLimiter } = load('rate-limit.ts', { now: () => clock })
  const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0 })

  for (let i = 0; i < 4096; i++) assert.equal(limiter.take(`k${i}`), true)
  assert.equal(limiter.take('k0'), false, 'an existing bucket still enforces its burst')

  assert.equal(limiter.take('fresh'), true, 'the 4097th client is admitted')

  assert.equal(limiter.take('k1'), false, 'only as many buckets as needed are dropped')
  assert.equal(limiter.take('k0'), true, 'the oldest-inserted bucket was the one evicted')
  assert.equal(limiter.take('k2'), false, 'the next-oldest bucket survives')
})

test('idle buckets are swept before any live bucket is evicted', () => {
  let clock = 1_700_000_000_000
  const { createRateLimiter } = load('rate-limit.ts', { now: () => clock })
  const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0 })

  for (let i = 0; i < 4096; i++) limiter.take(`k${i}`)
  clock += 11 * 60 * 1000

  assert.equal(limiter.take('fresh'), true)
  assert.equal(limiter.take('k5'), true, 'the idle table was swept, not just its head')
})

test('clients are tracked independently', () => {
  const clock = 1_700_000_000_000
  const { createRateLimiter } = load('rate-limit.ts', { now: () => clock })
  const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0 })

  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('b'), true, 'one exhausted client must not spend another client\'s token')
  assert.equal(limiter.take('a'), false)
})
