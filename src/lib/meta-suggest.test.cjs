'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

// meta-suggest imports series.ts; bundle both into one sandbox.
const compile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  fileName: file,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

const seriesSandbox = { exports: {}, module: { exports: {} }, require: () => { throw new Error('series.ts must stay import-free') }, console }
vm.runInNewContext(compile(path.join(__dirname, 'series.ts')), seriesSandbox, { filename: 'series.ts' })

const sandbox = {
  exports: {}, module: { exports: {} }, console,
  require: name => {
    assert.equal(name, './series', 'meta-suggest must only import ./series')
    return seriesSandbox.exports
  },
}
vm.runInNewContext(compile(path.join(__dirname, 'meta-suggest.ts')), sandbox, { filename: 'meta-suggest.ts' })
const { parseTitleInfo } = sandbox.exports

// The parser runs in a VM realm; spread into a local object for deepEqual.
const parse = (...args) => parseTitleInfo(...args) && { ...parseTitleInfo(...args) }

test('plain names pass through with separators cleaned', () => {
  assert.deepEqual(parse('My.Home.Video.mp4'), { title: 'My Home Video', year: null })
  assert.deepEqual(parse('旅行日记 - 巴黎.mkv'), { title: '旅行日记 - 巴黎', year: null })
})

test('years are lifted out, preferring the last occurrence', () => {
  assert.deepEqual(parse('Movie 2019.mp4'), { title: 'Movie', year: 2019 })
  assert.deepEqual(parse('1941 (2019).mkv'), { title: '1941', year: 2019 })
  assert.deepEqual(parse('Blade.Runner.2049.2017.1080p.mkv'), { title: 'Blade Runner 2049', year: 2017 })
})

test('technical tags are stripped', () => {
  assert.deepEqual(parse('great.trip.1080p.x264.mkv'), { title: 'great trip', year: null })
  assert.deepEqual(parse('show.S01E05.WEB-DL.H264.mp4'), { title: 'show', year: null })
})

test('series markers are removed and bare markers fall back to the show name', () => {
  assert.deepEqual(parse('Friends S01E02.mkv'), { title: 'Friends', year: null })
  assert.deepEqual(
    parse('第2季 第05集.mkv', 'D:\\剧\\某剧\\第2季 第05集.mkv'),
    { title: '某剧', year: null },
  )
})

test('nothing to suggest stays null', () => {
  assert.deepEqual(parse('GOPR7381.MP4'), { title: 'GOPR7381', year: null })
  const parsed = parseTitleInfo('GOPR7381.MP4')
  assert.equal(parsed.title, 'GOPR7381', 'the raw name is a valid fallback title')
})
