import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filtersToSearchParams, searchParamsToFilters, hasQueryCriteria, queryCriteriaToParams } from './filters-query.ts'

// A full, explicit Filters object: every field present so round-trips prove
// the mapping covers the whole surface.
function fullFilters() {
  return {
    searchQuery: 'gopro 2024',
    selectedTagIds: ['t_a', 't_b'],
    tagMatch: 'all',
    selectedPath: 'D:\\Videos',
    year: '2024',
    duplicateYear: '2023',
    watchFilter: 'continue',
    resolution: '1080p',
    orientation: 'portrait',
    rating: 0,
    duration: '10-30min',
    country: 'Japan',
    scene: 'Travel',
    person: 'Alice',
    faceClusterId: 'cluster-9',
    collectionId: 'c-123',
    seriesKey: 'show::s1',
    codec: 'hevc',
    favorite: true,
  }
}

function emptyFilters() {
  return {
    searchQuery: '',
    selectedTagIds: [],
    tagMatch: 'any',
    selectedPath: null,
    year: null,
    duplicateYear: null,
    watchFilter: null,
    resolution: null,
    orientation: null,
    rating: null,
    duration: null,
    country: null,
    scene: null,
    person: null,
    faceClusterId: null,
    collectionId: null,
    seriesKey: null,
    codec: null,
    favorite: null,
  }
}

test('default filters serialize to an empty query string', () => {
  assert.equal(filtersToSearchParams(emptyFilters()).toString(), '')
})

// The settings deep link (`?settings=<id>`) is written by the settings panel,
// not by the filter state. Rebuilding the query from the filters would drop
// it on the first filter edit, so the current value is passed through.
test('a carried parameter survives the rebuild and is not parsed as a filter', () => {
  const carry = new URLSearchParams([['settings', 'transcoding']])
  const params = filtersToSearchParams(fullFilters(), undefined, carry)
  assert.equal(params.get('settings'), 'transcoding')
  // Still a complete filter query.
  assert.equal(params.get('searchQuery'), 'gopro 2024')
  // And the parser does not mistake it for filter state.
  assert.deepEqual(searchParamsToFilters(params), fullFilters())
})

test('a filter edit keeps the carried parameter and overwrites its own keys', () => {
  const carry = new URLSearchParams([['settings', 'access'], ['searchQuery', 'stale']])
  const params = filtersToSearchParams(emptyFilters(), undefined, carry)
  assert.equal(params.get('settings'), 'access')
  assert.equal(params.has('searchQuery'), false)
})

test('no filter-owned key survives a rebuild from the carry, empty or not', () => {
  // A stale copy of every owned key in the carry: an empty filter state must
  // leave none of them behind, or they would re-parse as filters on refresh.
  const carry = new URLSearchParams([
    ['searchQuery', 'stale'], ['selectedTagIds', 't_x'], ['tagMatch', 'all'], ['year', '1999'],
    ['watchFilter', 'watched'], ['rating', '5'], ['favorite', '1'], ['sort', 'date'], ['dir', 'asc'],
    ['view', 'list'], ['group', 'off'], ['shuffle', '7'], ['settings', 'about'],
  ])
  const params = filtersToSearchParams(emptyFilters(), undefined, carry)
  assert.deepEqual([...params.keys()], ['settings'])
})

test('no carry leaves the query unchanged', () => {
  assert.equal(filtersToSearchParams(emptyFilters(), undefined, new URLSearchParams()).toString(), '')
  assert.equal(filtersToSearchParams(fullFilters()).toString(), filtersToSearchParams(fullFilters(), undefined, undefined).toString())
})

test('every field survives a serialize → parse round trip', () => {
  const params = filtersToSearchParams(fullFilters())
  const parsed = searchParamsToFilters(params)
  assert.deepEqual(parsed, fullFilters())
  // Zero rating and explicit unfavorited must not be dropped as falsy.
  assert.equal(params.get('rating'), '0')
  assert.ok(params.has('favorite'))
})

test('parsing rejects unknown enum values and malformed numbers', () => {
  const patch = searchParamsToFilters(new URLSearchParams([
    ['resolution', '8K'],
    ['orientation', 'diagonal'],
    ['duration', 'hours'],
    ['watchFilter', 'someday'],
    ['rating', '9'],
    ['favorite', 'maybe'],
    ['tagMatch', 'some'],
  ]))
  assert.equal(patch.resolution, null)
  assert.equal(patch.orientation, null)
  assert.equal(patch.duration, null)
  assert.equal(patch.watchFilter, null)
  assert.equal(patch.rating, null)
  assert.equal(patch.favorite, null)
  assert.equal(patch.tagMatch, 'any')
})

test('a parameter-less URL resets every filter (back navigation)', () => {
  const patch = searchParamsToFilters(new URLSearchParams())
  assert.deepEqual(patch, {
    searchQuery: '',
    selectedTagIds: [],
    tagMatch: 'any',
    selectedPath: null,
    year: null,
    duplicateYear: null,
    watchFilter: null,
    resolution: null,
    orientation: null,
    rating: null,
    duration: null,
    country: null,
    scene: null,
    person: null,
    faceClusterId: null,
    collectionId: null,
    seriesKey: null,
    codec: null,
    favorite: null,
  })
})

test('the canonical write of a parsed link is stable (sync converges)', () => {
  const shared = new URLSearchParams('searchQuery=abc&tagMatch=all&selectedTagIds=t_a,t_b&rating=3')
  const reparsed = filtersToSearchParams(searchParamsToFilters(shared))
  assert.equal(reparsed.toString(), 'searchQuery=abc&selectedTagIds=t_a%2Ct_b&tagMatch=all&rating=3')
})

test('the shuffle seed is a query criterion of its own', () => {
  assert.equal(hasQueryCriteria(emptyFilters(), 'default'), false)
  // A seed makes the view a server query: the random order covers the whole
  // scope, which the client cannot reproduce over a loaded window.
  assert.equal(hasQueryCriteria(emptyFilters(), 'default', 1234), true)
  assert.equal(hasQueryCriteria(emptyFilters(), 'default', 0), true, 'seed 0 is a seed, not "no seed"')
})

test('the shuffle replaces the sort: the seed is sent, the sort fields are not', () => {
  const params = queryCriteriaToParams(emptyFilters(), 'size', 'desc', 1234)
  assert.equal(params.shuffle, '1234')
  assert.equal(Object.hasOwn(params, 'sort'), false, 'the random order IS the order')
  assert.equal(Object.hasOwn(params, 'dir'), false)
  // Filters still travel with the shuffle — the scope is still the scope.
  const filtered = queryCriteriaToParams({ ...emptyFilters(), year: '2024' }, 'default', 'desc', 7)
  assert.equal(filtered.year, '2024')
  assert.equal(filtered.shuffle, '7')
})

test('a seed outside the 32-bit range is normalized instead of rejected', () => {
  const seed = Date.now()
  assert.equal(queryCriteriaToParams(emptyFilters(), 'default', 'desc', seed).shuffle, String(seed >>> 0))
  assert.equal(Number(queryCriteriaToParams(emptyFilters(), 'default', 'desc', seed).shuffle) >= 0, true)
})
