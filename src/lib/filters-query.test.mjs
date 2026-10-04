import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filtersToSearchParams, searchParamsToFilters } from './filters-query.ts'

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
