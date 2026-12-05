'use strict'

// The request counters and the latency histogram behind /api/metrics: what a
// request is filed under, where an observation lands, and the two promises
// that keep a scraper from becoming a memory leak — labels that are route
// templates, never paths, and a bounded number of series.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

const source = esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'core', 'metrics.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  write: false,
  logLevel: 'silent',
}).outputFiles[0].text

// A fresh module per test: the counters are process-wide state.
function load() {
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports })
  return module.exports
}

// Arrays the sandboxed module built belong to another realm, where
// deepStrictEqual sees "same structure but not reference-equal"; compare
// their plain content instead.
const plain = value => JSON.parse(JSON.stringify(value))

const GET_A = { method: 'GET', route: '/api/videos/:videoId', seconds: 0.002 }

test('a request is filed under the route Express matched, parameters in place', () => {
  const { routeTemplateOf } = load()
  assert.equal(routeTemplateOf({ route: { path: '/api/videos/:videoId' } }), '/api/videos/:videoId')
  // A route registered under several paths, and one registered as a pattern.
  assert.equal(routeTemplateOf({ route: { path: ['/api/a', '/api/b'] } }), '/api/a,/api/b')
  assert.equal(routeTemplateOf({ route: { path: /^\/api\/(x|y)$/ } }), '^\\/api\\/(x|y)$')
  // A router mounted under a prefix.
  assert.equal(routeTemplateOf({ baseUrl: '/api/videos', route: { path: '/:videoId/meta' } }), '/api/videos/:videoId/meta')
})

test('a request no route handled shares one label, whatever its path was', () => {
  const { routeTemplateOf, UNROUTED_LABEL } = load()
  // Turned away by the host or auth gate: Express matched nothing.
  assert.equal(routeTemplateOf({}), UNROUTED_LABEL)
  assert.equal(routeTemplateOf({ route: undefined }), UNROUTED_LABEL)
  assert.equal(routeTemplateOf({ route: { path: undefined } }), UNROUTED_LABEL)
  // The SPA catch-all: nothing specific answered, so it is not its own series.
  assert.equal(routeTemplateOf({ route: { path: '*' } }), UNROUTED_LABEL)
  assert.equal(UNROUTED_LABEL, 'unrouted')
})

test('an observation lands in every bucket at or above it, cumulatively', () => {
  const metrics = load()
  metrics.recordRequest(200, { ...GET_A, seconds: 0.002 })
  metrics.recordRequest(200, { ...GET_A, seconds: 0.3 })
  metrics.recordRequest(500, { ...GET_A, seconds: 7 })

  const series = plain(metrics.requestDurations())[0]
  assert.equal(series.method, 'GET')
  assert.equal(series.route, '/api/videos/:videoId')
  // Each finite bound holds the number of observations at or below it: the
  // 7 s one first appears at le=10, the 0.3 s one at le=0.5. +Inf is the count
  // itself, which the exposition writes as its own last bucket.
  const expected = [...metrics.DURATION_BUCKETS].map(bound => [0.002, 0.3, 7].filter(value => value <= bound).length)
  assert.deepEqual(series.buckets, expected)
  assert.equal(series.buckets[metrics.DURATION_BUCKETS.indexOf(0.25)], 1)
  assert.equal(series.buckets[metrics.DURATION_BUCKETS.indexOf(0.5)], 2)
  assert.equal(series.buckets[metrics.DURATION_BUCKETS.indexOf(5)], 2)
  assert.equal(series.buckets[metrics.DURATION_BUCKETS.indexOf(10)], 3)
  assert.equal(series.count, 3)
  assert.ok(Math.abs(series.sum - 7.302) < 1e-9)
})

test('method and template are separate series, listed in a fixed order', () => {
  const metrics = load()
  metrics.recordRequest(200, { method: 'POST', route: '/api/tags', seconds: 0.01 })
  metrics.recordRequest(200, { method: 'GET', route: '/api/videos', seconds: 0.02 })
  metrics.recordRequest(200, { method: 'GET', route: '/api/about', seconds: 0.03 })

  const series = plain(metrics.requestDurations()).map(entry => `${entry.method} ${entry.route}`)
  assert.deepEqual(series, ['GET /api/about', 'GET /api/videos', 'POST /api/tags'])
})

test('a reading that is not a duration is counted as a request and nothing else', () => {
  const metrics = load()
  for (const seconds of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    metrics.recordRequest(200, { ...GET_A, seconds })
  }
  assert.equal(metrics.requestCounters().total, 3)
  assert.deepEqual(plain(metrics.requestDurations()), [])
})

test('the number of series is bounded: past the cap everything joins one overflow series', () => {
  const metrics = load()
  for (let index = 0; index < 400; index++) {
    metrics.recordRequest(200, { method: 'GET', route: `/api/videos/v_${index}`, seconds: 0.01 })
  }
  const series = metrics.requestDurations()
  // The cap, plus the single overflow series. Never one per video id.
  assert.equal(series.length, 257)
  const overflow = series.find(entry => entry.route === 'other')
  assert.ok(overflow, 'the overflow series exists')
  assert.equal(overflow.count, 400 - 256)
  // A path that reached a label by mistake is still just text to the metric —
  // the cap is the backstop, routeTemplateOf is the real rule.
  assert.equal(series.filter(entry => entry.route.startsWith('/api/videos/v_')).length, 256)
})

test('the status-class counters still count every request, timed or not', () => {
  const metrics = load()
  metrics.recordRequest(204)
  metrics.recordRequest(404, GET_A)
  metrics.recordRequest(404, { ...GET_A, seconds: 0.5 })
  metrics.recordRequest(500, GET_A)
  assert.equal(metrics.requestCounters().total, 4)
  assert.deepEqual(plain(metrics.requestCounters().byClass), [
    { statusClass: 2, count: 1 }, { statusClass: 4, count: 2 }, { statusClass: 5, count: 1 },
  ])
})
