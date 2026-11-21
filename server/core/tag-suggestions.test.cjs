'use strict'

// Rule engine for automatic tag suggestions: thresholds, dedupe against tags
// already on the video, and stable ordering. Pure functions only.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function load() {
  const module = { exports: {} }
  const source = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'tag-suggestions.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require: projectRequire,
    process,
    console,
    Date,
  }, { filename: 'tag-suggestions.bundle.cjs' })
  return module.exports
}

const { suggestTags } = load()

// Values returned from the VM realm carry that realm's Array prototype, which
// strict deep-equality rejects; copy them into this realm first.
const plain = value => Array.from(value)

const video = (id, meta, tagNames = []) => ({ videoId: id, name: `${id}.mp4`, meta, tagNames })

test('resolution rules use height thresholds and skip unknown heights', () => {
  const rows = suggestTags([
    video('a', { height: 2160 }),
    video('b', { height: 1080 }),
    video('c', { height: 720 }),
    video('d', { height: 480 }),
    video('e', {}),
  ])
  const byTag = new Map(rows.map(row => [row.tag, row]))
  assert.deepEqual(plain(byTag.get('4K').videoIds), ['a'])
  assert.deepEqual(plain(byTag.get('1080p').videoIds), ['b'])
  assert.deepEqual(plain(byTag.get('720p').videoIds), ['c'])
  assert.equal(byTag.has('480p'), false)
  assert.equal(byTag.get('4K').rule, 'resolution')
  assert.equal(byTag.get('4K').reason, 'Resolution')
})

test('a tag already on the video is not suggested, regardless of casing', () => {
  const rows = suggestTags([
    video('a', { height: 2160 }, ['4k']),
    video('b', { height: 2160 }, ['4K']),
    video('c', { height: 2160 }, ['Other']),
  ])
  const fourK = rows.find(row => row.tag === '4K')
  assert.deepEqual(plain(fourK.videoIds), ['c'])
})

test('decade comes from the year and ignores implausible values', () => {
  const rows = suggestTags([
    video('a', { year: 1994 }),
    video('b', { year: 2021 }),
    video('c', { year: 1899 }),
    video('d', { year: null }),
  ])
  const byTag = new Map(rows.map(row => [row.tag, row]))
  assert.deepEqual(plain(byTag.get('1990s').videoIds), ['a'])
  assert.deepEqual(plain(byTag.get('2020s').videoIds), ['b'])
  assert.equal(rows.some(row => row.tag === '1890s'), false)
})

test('duration rules cover the long and short ends only', () => {
  const rows = suggestTags([
    video('long', { duration: 9000 }),
    video('movie', { duration: 7200 }),
    video('short', { duration: 600 }),
    video('normal', { duration: 1800 }),
    video('unknown', {}),
  ])
  const byTag = new Map(rows.map(row => [row.tag, row]))
  assert.deepEqual(plain(byTag.get('Long').videoIds), ['long'])
  assert.deepEqual(plain(byTag.get('Short').videoIds), ['short'])
  assert.equal(rows.length, 2)
})

test('results are counted once, capped examples, sorted by count then name', () => {
  const rows = suggestTags([
    video('a', { height: 1080, year: 2020 }),
    video('b', { height: 1080 }),
    video('c', { height: 2160 }),
    video('d', { height: 1080 }),
    video('e', { height: 1080 }),
    video('f', { height: 1080 }),
    video('g', { height: 1080 }),
  ])
  assert.equal(rows[0].tag, '1080p')
  assert.equal(rows[0].videoIds.length, 6)
  assert.equal(rows[0].examples.length, 5, 'examples are capped for the preview')
  const decades = rows.filter(row => row.rule === 'decade')
  assert.deepEqual(plain(decades.map(row => row.tag)), ['2020s'])
  // The same id repeated never inflates the count.
  const deduped = suggestTags([video('a', { height: 1080 }), video('a', { height: 1080 })])
  assert.equal(deduped[0].videoIds.length, 1)
})

