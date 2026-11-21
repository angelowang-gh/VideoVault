'use strict'

// OpenSubtitles client: query shape, response parsing, quota/error mapping and
// gzip unwrapping. fetch is injected, so no network is involved.

const assert = require('node:assert/strict')
const path = require('node:path')
const zlib = require('node:zlib')
const { createRequire } = require('node:module')
const { test, afterEach } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function load(fetchImpl) {
  const module = { exports: {} }
  const source = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'opensubtitles.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  vm.runInNewContext(source, {
    module, exports: module.exports, require: projectRequire, process, console, Buffer,
    fetch: fetchImpl, AbortSignal, URLSearchParams, setTimeout, clearTimeout,
  })
  return module.exports
}

const KEY = 'test-key'
process.env.VIDEOVAULT_OPENSUBTITLES_API_KEY = KEY
afterEach(() => {
  process.env.VIDEOVAULT_OPENSUBTITLES_API_KEY = KEY
  delete process.env.VIDEOVAULT_OPENSUBTITLES_BASE_URL
})

test('search sends the parsed query and keeps the top candidates', async () => {
  let requested = null
  const api = load(async (url, init) => {
    requested = { url: String(url), init }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { attributes: { language: 'zh-cn', release: 'Movie.2020.1080p.WEB-DL', download_count: 42, files: [{ file_id: 11 }] } },
          { attributes: { language: 'zh-cn', release: 'duplicate', download_count: 1, files: [{ file_id: 11 }] } },
          { attributes: { language: 'zh-cn', release: 'Second', download_count: 7, hearing_impaired: true, files: [{ file_id: 12 }] } },
          { attributes: { release: 'broken', files: [] } },
        ],
      }),
    }
  })

  const results = await api.searchOpenSubtitles({
    title: 'The Movie', year: 2020, season: 2, episode: 5, language: 'zh-cn',
  })
  // Objects created inside the VM realm do not share this realm's prototypes,
  // so compare their plain JSON form.
  assert.deepEqual(JSON.parse(JSON.stringify(results)), [
    { fileId: 11, language: 'zh-cn', release: 'Movie.2020.1080p.WEB-DL', downloads: 42, hearingImpaired: false },
    { fileId: 12, language: 'zh-cn', release: 'Second', downloads: 7, hearingImpaired: true },
  ])

  const url = new URL(requested.url)
  assert.equal(url.pathname.endsWith('/subtitles'), true)
  assert.equal(url.searchParams.get('query'), 'The Movie')
  assert.equal(url.searchParams.get('year'), '2020')
  assert.equal(url.searchParams.get('season_number'), '2')
  assert.equal(url.searchParams.get('episode_number'), '5')
  assert.equal(url.searchParams.get('languages'), 'zh-cn')
  assert.equal(url.searchParams.get('order_by'), 'download_count')
  assert.equal(requested.init.headers['Api-Key'], KEY)
})

test('a missing key is reported as not configured, and 429 keeps its status', async () => {
  delete process.env.VIDEOVAULT_OPENSUBTITLES_API_KEY
  let called = false
  const api = load(async () => { called = true; return { ok: true, status: 200, json: async () => ({}) } })
  await assert.rejects(api.searchOpenSubtitles({ title: 'x', language: 'en' }), err => err.status === 503 && /not configured/.test(err.message))
  assert.equal(called, false, 'no request without a key')

  process.env.VIDEOVAULT_OPENSUBTITLES_API_KEY = KEY
  const limited = load(async () => ({ ok: false, status: 429, json: async () => ({}) }))
  await assert.rejects(limited.searchOpenSubtitles({ title: 'x', language: 'en' }),
    err => err.status === 429 && /rate limit/.test(err.message))
})

test('download follows the issued link and unwraps gzip payloads', async () => {
  const plain = Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello\n', 'utf8')
  const calls = []
  const api = load(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' })
    if (String(url).endsWith('/download')) {
      return { ok: true, status: 200, json: async () => ({ link: 'https://cdn.example/sub.srt', file_name: 'Movie.zh-cn.srt' }) }
    }
    return {
      ok: true, status: 200,
      headers: { get: name => (name.toLowerCase() === 'content-length' ? String(zlib.gzipSync(plain).length) : null) },
      arrayBuffer: async () => zlib.gzipSync(plain),
    }
  })

  const file = await api.downloadOpenSubtitles(11, 'zh-cn')
  assert.equal(Buffer.compare(file.bytes, plain), 0)
  assert.equal(file.fileName, 'Movie.zh-cn.srt')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url.endsWith('/download'), true)
  assert.equal(calls[1].url, 'https://cdn.example/sub.srt')
})
