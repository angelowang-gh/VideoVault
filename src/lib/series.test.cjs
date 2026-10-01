'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const sourcePath = path.join(__dirname, 'series.ts')
const compiled = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  fileName: sourcePath,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText

const sandbox = { exports: {}, module: { exports: {} }, require, console }
vm.runInNewContext(compiled, sandbox, { filename: sourcePath })
const { parseSeriesInfo, buildSeriesIndex } = sandbox.exports

const video = (id, name, path) => ({ id, name, path: path ?? `D:\\lib\\${name}`, tagIds: [], meta: {}, watch: null })

// The parser runs in a VM realm; spreading into a local object keeps deepEqual
// from comparing cross-realm prototypes.
const parse = (...args) => parseSeriesInfo(...args) && { ...parseSeriesInfo(...args) }

test('SxxEyy filenames parse with season, episode and series name', () => {
  assert.deepEqual(parse('Friends S01E02.mkv'), { key: 'friends', name: 'Friends', season: 1, episode: 2 })
  assert.deepEqual(parse('show.s02e10.mp4'), { key: 'show', name: 'show', season: 2, episode: 10 })
  assert.deepEqual(parse('Show - S01 E03.mp4'), { key: 'show', name: 'Show', season: 1, episode: 3 })
})

test('Chinese season/episode markers parse, with the folder naming the show', () => {
  assert.deepEqual(
    parse('某剧第2季第5集.mkv', 'D:\\剧\\某剧\\某剧第2季第5集.mkv'),
    { key: '某剧', name: '某剧', season: 2, episode: 5 },
  )
  // Filename carries only markers → the parent folder names the show.
  assert.deepEqual(
    parse('第2季 第05集.mkv', 'D:\\剧\\某剧\\第2季 第05集.mkv'),
    { key: '某剧', name: '某剧', season: 2, episode: 5 },
  )
  assert.deepEqual(
    parse('动画 第05话.mp4', 'D:\\lib\\动画\\动画 第05话.mp4'),
    { key: '动画', name: '动画', season: 1, episode: 5 },
  )
})

test('standalone EP markers default to season 1', () => {
  assert.deepEqual(
    parse('EP03.mkv', 'D:\\lib\\Show\\EP03.mkv'),
    { key: 'show', name: 'Show', season: 1, episode: 3 },
  )
  assert.deepEqual(
    parse('some file Ep1.mp4', 'D:\\lib\\some file Ep1.mp4'),
    { key: 'some file', name: 'some file', season: 1, episode: 1 },
  )
})

test('ordinary filenames never match', () => {
  assert.equal(parseSeriesInfo('GOPR7381.MP4'), null)
  assert.equal(parseSeriesInfo('movie 2020.mkv'), null)
  assert.equal(parseSeriesInfo('Keep1.mp4'), null, 'letters directly before EP/E block the marker')
  assert.equal(parseSeriesInfo('Deep05.mp4'), null)
  assert.equal(parseSeriesInfo('holiday.mp4'), null)
})

test('malformed numbers are rejected instead of mis-grouping', () => {
  assert.equal(parseSeriesInfo('show s0e1.mkv'), null, 'season 0 is not a season')
  assert.equal(parseSeriesInfo('show S01E0.mkv'), null, 'episode 0 is not an episode')
  assert.equal(parseSeriesInfo('show S01E1234.mkv'), null, 'overlong episode numbers are not truncated silently')
})

test('buildSeriesIndex groups ≥2 episodes in episode order and drops singles', () => {
  const videos = [
    video('a', 'Show S01E02.mkv'),
    video('b', 'Show S01E01.mkv'),
    video('c', 'Show S02E01.mkv'),
    video('d', 'Lone S01E01.mkv'),
    video('e', 'movie.mp4'),
  ]
  const { groups, infoByVideoId } = buildSeriesIndex(videos)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].name, 'Show')
  assert.deepEqual(Array.from(groups[0].episodes.map(ep => ep.video.id)), ['b', 'a', 'c'],
    'episodes sort by season, then episode')
  assert.equal(infoByVideoId.get('d').key, 'lone', 'single episodes stay parseable for badges')
  assert.equal(infoByVideoId.get('e'), undefined)
})

test('same show name in different letter cases shares one group', () => {
  const { groups } = buildSeriesIndex([
    video('a', 'Friends S01E01.mkv'),
    video('b', 'friends S01E02.mkv'),
  ])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].key, 'friends')
  assert.equal(groups[0].episodes.length, 2)
})
