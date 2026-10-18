'use strict'

// Search DSL: parseSearchQuery turns the search box's raw text into structured
// predicates; these tests pin the grammar (prefixes, comparisons, degradation
// to free text) without touching React.

const assert = require('node:assert/strict')
const path = require('node:path')
const { test } = require('node:test')
const esbuild = require('esbuild')

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'search-query.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  packages: 'external',
  write: false,
}).outputFiles[0].text

const moduleExports = { exports: {} }
new Function('module', 'exports', 'require', compiled)(moduleExports, moduleExports.exports, require)
const { parseSearchQuery, ratingMatches } = moduleExports.exports

test('bare words and unknown prefixes stay free text', () => {
  const p = parseSearchQuery('smith 1080p nonsense:foo')
  assert.deepEqual(p.freeText.sort(), ['1080p', 'nonsense:foo', 'smith'])
  assert.equal(p.resolutions.length, 0)
})

test('res: parses known resolutions and upper-cases 4k/2k', () => {
  const p = parseSearchQuery('res:4k res:2k res:1080p res:9999')
  assert.deepEqual(p.resolutions, ['4K', '2K', '1080p'])
  assert.deepEqual(p.freeText, ['res:9999'])
})

test('dur: accepts bucket values and >Nmin spans', () => {
  const bucket = parseSearchQuery('dur:10-30min')
  assert.deepEqual(bucket.durations, ['10-30min'])
  const span = parseSearchQuery('dur:>10min')
  assert.deepEqual(span.durations, ['10-30min', '30-60min', '>60min'])
  assert.deepEqual(parseSearchQuery('dur:>90min').durations, ['>60min'])
  assert.deepEqual(parseSearchQuery('dur:junk').freeText, ['dur:junk'])
})

test('rating: supports exact and comparison forms', () => {
  assert.deepEqual(parseSearchQuery('rating:4').ratings, [{ exact: 4 }])
  assert.deepEqual(parseSearchQuery('rating:>=3').ratings, [{ op: '>=', exact: 3 }])
  assert.deepEqual(parseSearchQuery('rating:<2').ratings, [{ op: '<', exact: 2 }])
  assert.deepEqual(parseSearchQuery('rating:9').freeText, ['rating:9'])
})

test('ratingMatches implements every operator', () => {
  const video = { meta: { rating: 3 } }
  assert.equal(ratingMatches(video, { exact: 3 }), true)
  assert.equal(ratingMatches(video, { exact: 4 }), false)
  assert.equal(ratingMatches(video, { op: '>=', exact: 3 }), true)
  assert.equal(ratingMatches(video, { op: '>', exact: 3 }), false)
  assert.equal(ratingMatches(video, { op: '<=', exact: 3 }), true)
  assert.equal(ratingMatches(video, { op: '<', exact: 3 }), false)
})

test('year:, country:, scene:, person: and #tag / @person', () => {
  const p = parseSearchQuery('year:2012 country:Japan scene:Beach person:smith #classic @Maria')
  assert.deepEqual(p.years, [2012])
  assert.deepEqual(p.countries, ['japan'])
  assert.deepEqual(p.scenes, ['beach'])
  assert.deepEqual(p.persons, ['smith', 'maria'])
  assert.deepEqual(p.tagNames, ['classic'])
  assert.deepEqual(parseSearchQuery('year:3000').freeText, ['year:3000'])
})

test('empty query parses to nothing', () => {
  const p = parseSearchQuery('   ')
  assert.equal(p.freeText.length, 0)
  assert.equal(p.ratings.length, 0)
})

test('a full query mixes free text with predicates', () => {
  const p = parseSearchQuery('smith res:1080p dur:>10min rating:>=4 #classic')
  assert.deepEqual(p.freeText, ['smith'])
  assert.deepEqual(p.resolutions, ['1080p'])
  assert.equal(p.durations.length, 3)
  assert.deepEqual(p.ratings, [{ op: '>=', exact: 4 }])
  assert.deepEqual(p.tagNames, ['classic'])
})
