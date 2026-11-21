'use strict'

// Online metadata pipeline (TMDB): ranking is explainable, matching produces
// previews only, apply fills exclusively empty fields, and posters land in both
// tiers with the screenshot fallback untouched. The provider is a scripted fake
// — no test ever reaches the network.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = require('./server-bundle.cjs')

function makeFakeSpawn() {
  return () => {
    const child = new (projectRequire('events').EventEmitter)()
    child.unref = () => {}
    return child
  }
}

async function startServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'child_process' || id === 'node:child_process') {
        return { ...projectRequire('child_process'), spawn: makeFakeSpawn() }
      }
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  const closeDatabase = typeof module.exports.__closeDatabase === 'function'
    ? module.exports.__closeDatabase
    : null
  const server = http.createServer(capturedApp)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, body) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: payload === undefined ? {} : {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const raw = Buffer.concat(chunks)
            let parsed = null
            try { parsed = JSON.parse(raw.toString('utf8')) } catch { /* binary */ }
            resolve({ status: res.statusCode, raw, body: parsed, headers: res.headers })
          })
        })
        req.on('error', reject)
        req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

const CANDIDATE = {
  providerId: '42',
  title: 'Amélie',
  originalTitle: "Le fabuleux destin d'Amélie Poulain",
  year: 2001,
  overview: 'A shy waitress changes lives.',
  cast: [],
  studio: null,
  posterPath: '/amelie.jpg',
  popularity: 42,
  runtimeMinutes: null,
}

function fakeProvider() {
  return {
    id: 'fake',
    async search(query) {
      return query.title.toLowerCase().includes('amelie') ? [CANDIDATE] : []
    },
    async details(candidate) {
      return { ...candidate, cast: ['Audrey Tautou', 'Mathieu Kassovitz'], studio: 'UGC', runtimeMinutes: 122 }
    },
    posterUrl: (candidate, size) => `https://poster.test/${size}${candidate.posterPath}`,
  }
}

test('query parsing, ranking and empty-field merging are the only rules', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-online-pure-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  server = await startServer(root)
  const online = server.state.metadataOnlineTest

  const movieQuery = online.deriveQuery('Some.Movie.2019.1080p.WEB-DL.mkv', 7200)
  assert.equal(movieQuery.title, 'Some Movie')
  assert.equal(movieQuery.year, 2019)
  assert.equal(movieQuery.durationSeconds, 7200)
  const seriesQuery = online.deriveQuery('Show.S01E02.2160p.mkv', null)
  assert.equal(seriesQuery.title, 'Show')
  assert.equal(seriesQuery.year, null)
  assert.equal(seriesQuery.durationSeconds, null)

  const query = { title: 'Amelie', year: 2001, durationSeconds: 7200 }
  const exact = online.score(query, { ...CANDIDATE, runtimeMinutes: 122 })
  assert.ok(exact.score >= 0.95, `an exact title + year + runtime scores high (${exact.score})`)
  assert.ok(exact.reasons.includes('year 2001'))
  const wrongYear = online.score(query, { ...CANDIDATE, year: 2015, runtimeMinutes: 122 })
  assert.ok(wrongYear.score < exact.score, 'a mismatched year must rank lower')
  const ranked = online.rank(query, [{ ...CANDIDATE, year: 2015 }, { ...CANDIDATE, year: 2001 }], 5)
  assert.equal(ranked[0].candidate.year, 2001)

  const meta = { rating: 0, country: '', scene: '', person: '', title: 'Keep Me', year: null }
  const changed = online.mergeFields(meta, {
    ...CANDIDATE, year: 2001, cast: ['Audrey Tautou'], studio: 'UGC', overview: 'Plot',
  })
  assert.equal(changed.join(','), 'year,cast,studio,synopsis')
  assert.equal(meta.title, 'Keep Me', 'a hand-typed title is never replaced')
  assert.equal(meta.year, 2001)

  // TMDB adapter: mapping, the exact-year retry, details enrichment and the
  // short-lived failure cache. A fake fetch keeps the test offline.
  const calls = []
  const fetchImpl = async url => {
    calls.push(url)
    if (calls.length === 1) return { ok: true, status: 200, json: async () => ({ results: [] }) }
    if (calls.length === 2) {
      return {
        ok: true, status: 200, json: async () => ({
          results: [{
            id: 7, title: 'Amélie', original_title: 'Le fabuleux destin', release_date: '2001-04-25',
            overview: 'A shy waitress', poster_path: '/a.jpg', popularity: 12.5,
          }],
        }),
      }
    }
    if (calls.length === 3) {
      return {
        ok: true, status: 200, json: async () => ({
          id: 7, title: 'Amélie', original_title: 'Le fabuleux destin', release_date: '2001-04-25',
          overview: 'A shy waitress', runtime: 122, production_companies: [{ name: 'UGC' }],
          poster_path: '/a.jpg', credits: { cast: [{ name: 'Audrey Tautou' }] },
        }),
      }
    }
    return { ok: false, status: 500, json: async () => ({}) }
  }
  const provider = online.createProvider({ apiKey: 'test-key', language: 'en-US', fetchImpl, minIntervalMs: 0 })
  const found = await provider.search({ title: 'Amelie', year: 2001, durationSeconds: null })
  assert.equal(found.length, 1)
  assert.equal(found[0].title, 'Amélie')
  assert.equal(found[0].year, 2001)
  assert.ok(calls[0].includes('year=2001'), 'the first search filters by year')
  assert.ok(calls[1].includes('language=en-US'), 'the retry carries the configured language')
  const enriched = await provider.details(found[0])
  assert.equal(enriched.runtimeMinutes, 122)
  assert.equal(enriched.studio, 'UGC')
  assert.equal(enriched.cast.join(','), 'Audrey Tautou')
  assert.equal(provider.posterUrl(found[0], 1280), 'https://image.tmdb.org/t/p/w1280/a.jpg')

  const missing = { title: 'Nothing Here', year: null, durationSeconds: null }
  await assert.rejects(() => provider.search(missing), /TMDB answered 500/)
  const beforeRetry = calls.length
  await assert.rejects(() => provider.search(missing), /TMDB answered 500/)
  assert.equal(calls.length, beforeRetry, 'a cached failure is not retried inside the TTL')
})

test('match produces previews, apply fills empty fields and stores both poster tiers', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-online-'))
  const dir = path.join(root, 'library')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'Amelie.2001.1080p.mkv'), Buffer.alloc(128, 1))
  fs.writeFileSync(path.join(dir, 'Already.There.1999.mp4'), Buffer.alloc(64, 2))

  let server
  t.after(async () => {
    try {
      server?.state.metadataOnlineTest.reset()
      server?.state.metadataOnlineTest.resetProvider()
      await server?.stop()
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  server = await startServer(root)
  const online = server.state.metadataOnlineTest
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`)
    return response.body.data
  }

  await api('POST', '/api/scan-paths', { path: dir })
  const videos = (await api('GET', '/api/videos')).videos
  const amelie = videos.find(video => video.name === 'Amelie.2001.1080p.mkv')
  const already = videos.find(video => video.name === 'Already.There.1999.mp4')
  assert.ok(amelie && already)

  // Manual values and a downloaded poster on the second video make it wholly
  // complete: the matcher must leave it alone.
  await api('PUT', `/api/videos/${amelie.id}/meta`, { title: 'My Own Title' })
  await api('PUT', `/api/videos/${already.id}/meta`, {
    title: 'Already There', year: 1999, cast: ['Someone'],
  })
  fs.mkdirSync(path.join(root, 'data', 'metadata', already.id), { recursive: true })
  fs.writeFileSync(path.join(root, 'data', 'metadata', already.id, 'poster-320.jpg'), Buffer.from('existing'))

  online.setProvider(fakeProvider())
  const started = await api('POST', '/api/library/metadata/online/match')
  assert.equal(started.started, true)
  assert.equal(started.total, 1, 'only the incomplete video is searched')
  await online.runMatch()

  const status = await api('GET', '/api/library/metadata/online/status')
  assert.equal(status.configured, true)
  assert.equal(status.match.matched, 1)
  assert.equal(status.match.skipped, 1, 'a complete video with artwork is skipped, not re-matched')

  const proposals = (await api('GET', '/api/library/metadata/online/proposals')).proposals
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0].videoId, amelie.id)
  assert.equal(proposals[0].currentTitle, 'My Own Title')
  assert.equal(proposals[0].candidateTitle, 'Amélie')
  assert.ok(proposals[0].score >= 0.9)
  assert.equal(proposals[0].hasPoster, true)

  online.setPosterFetcher(url => Promise.resolve(Buffer.from(`bytes:${url}`)))
  const apply = await api('POST', '/api/library/metadata/online/apply', { videoIds: [amelie.id] })
  assert.equal(apply.started, true)
  await online.runApply()

  const after = (await api('GET', '/api/videos')).videos.find(video => video.id === amelie.id)
  assert.equal(after.meta.title, 'My Own Title', 'the hand-typed title survives')
  assert.equal(after.meta.year, 2001)
  assert.deepEqual(after.meta.cast, ['Audrey Tautou', 'Mathieu Kassovitz'])
  assert.equal(after.meta.studio, 'UGC')
  assert.equal(after.meta.synopsis, 'A shy waitress changes lives.')
  assert.ok(after.meta.cover.version > 0, 'the poster claims the cover slot')

  const small = await server.request('GET', `/api/thumbnails/${amelie.id}`)
  assert.equal(small.status, 200)
  assert.deepEqual(small.raw, Buffer.from('bytes:https://poster.test/320/amelie.jpg'))
  const large = await server.request('GET', `/api/thumbnails/${amelie.id}?size=1280`)
  assert.equal(large.status, 200)
  assert.deepEqual(large.raw, Buffer.from('bytes:https://poster.test/1280/amelie.jpg'))

  const applyStatus = (await api('GET', '/api/library/metadata/online/status')).apply
  assert.equal(applyStatus.applied, 1)
  assert.equal(applyStatus.posters, 1)
  assert.equal(applyStatus.failed, 0)

  // The census and the orphan sweep know about the poster tree.
  server.state.resetCacheStatsMemo()
  assert.ok(server.state.collectCacheStats().metadata.files >= 2)

  // Nothing is left to apply: the proposal was consumed.
  const repeat = await server.request('POST', '/api/library/metadata/online/apply', { videoIds: [amelie.id] })
  assert.equal(repeat.status, 409)
  assert.equal(repeat.body.code, 'metadata-no-proposals')

  // Without a provider the feature is hidden and the write is refused.
  online.setProvider(null)
  assert.equal((await api('GET', '/api/library/metadata/online/status')).configured, false)
  const notConfigured = await server.request('POST', '/api/library/metadata/online/match', {})
  assert.equal(notConfigured.status, 409)
  assert.equal(notConfigured.body.code, 'metadata-not-configured')
})
