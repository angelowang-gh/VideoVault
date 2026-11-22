'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')

// Query-mode tests for /api/videos: filters, search (incl. pinyin), structured
// predicates, sort+dir keyset cursors and the filtered-total vs whole-library-
// counts split. Harness identical to videos-pagination.test.cjs (same VM
// bundle, real routes).
const { startServer } = (() => {
  const http = require('node:http')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const projectRoot = path.resolve(__dirname, '..')
  const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
  const express = projectRequire('express')
  const sourcePath = path.join(__dirname, 'index.ts')
  const compiledServer = require('./server-bundle.cjs')

  async function startServer(tempRoot) {
    let capturedApp
    const timers = new Set()
    let requestNumber = 0
    const wrappedExpress = Object.assign(function (...args) {
      assert.equal(capturedApp, undefined)
      capturedApp = express(...args)
      capturedApp.listen = () => capturedApp
      return capturedApp
    }, express)
    const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
    const module = { exports: {} }
    const instrumentation = `
      module.exports.__query = {
        enableProduction: markProductionListening,
        invalidate: invalidateScanCache,
        settle: () => Promise.all([...scanRevalidateInFlight.values()]),
      }
    `
    vm.runInNewContext(compiledServer + instrumentation, {
      require: id => {
        if (id === 'express') return wrappedExpress
        if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
        if (id === 'child_process' || id === 'node:child_process') {
          return { ...projectRequire('child_process'), spawn: () => { throw new Error('no spawn in query tests') } }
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
      setTimeout: (callback, delay, ...args) => {
        const timer = setTimeout(callback, delay, ...args)
        timers.add(timer)
        return timer
      },
      clearTimeout,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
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
      scan: module.exports.__query,
      async stop() {
        for (const timer of timers) clearTimeout(timer)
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
              const text = Buffer.concat(chunks).toString('utf8')
              let parsed = null
              try { parsed = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
              resolve({ status: res.statusCode, text, body: parsed })
            })
          })
          req.on('error', reject)
          req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
          req.end(payload)
        })
      },
    }
  }
  return { startServer }
})()

const descriptor = basis => {
  const raw = new Array(512).fill(0)
  raw[basis] = 1
  return raw
}
const fakeThumb = seed => ({ data: new Uint8Array([seed, 0, 0, 255]), width: 1, height: 1 })

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-query-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library, { recursive: true })
  const base = Date.UTC(2024, 0, 1)
  // Names drive the search/series/pinyin fixtures; mtimes drive the year
  // filter (two 2023 files, the rest 2024).
  const files = [
    'clip-alpha.mp4', 'clip-beta.mp4', 'clip-gamma.mp4', '中文预告.mp4',
    'Show S01E01.mp4', 'Show S01E02.mp4', 'solo-movie.mp4', 'clip-delta.mp4',
  ]
  files.forEach((name, i) => {
    const filePath = path.join(library, name)
    fs.writeFileSync(filePath, Buffer.alloc(1024, i))
    const mtime = new Date(base + (i === 6 || i === 7 ? -365 * 86_400_000 : i * 60_000))
    fs.utimesSync(filePath, mtime, mtime)
  })
  server = await startServer(root)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: library })
  const videos = (await api('GET', '/api/videos')).videos
  const byName = new Map(videos.map(v => [v.name.replace(/\.[^.]+$/, ''), v]))
  const f = {
    root, library, server, api, videos, byName,
    state: server.state,
    id: name => byName.get(name).id,
    async setMeta(name, meta) {
      return api('PUT', `/api/videos/${f.id(name)}/meta`, meta)
    },
  }
  return f
}

const q = params => new URLSearchParams(params).toString()

test('no-match search returns total 0 with an empty page; counts stay whole-library', async t => {
  const f = await fixture(t)
  const data = await f.api('GET', `/api/videos?${q({ limit: 5, searchQuery: 'zzz-no-such-clip' })}`)
  assert.equal(data.total, 0)
  assert.deepEqual(data.videos, [])
  assert.equal(data.nextCursor, null)
  // The sidebar census describes the library, not the (empty) result window.
  assert.equal(data.counts.total, 8)
})

test('free text hits names raw and Chinese names via pinyin full and initials', async t => {
  const f = await fixture(t)
  const namesOf = data => data.videos.map(v => v.name).sort()

  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'clip-alpha' })}`)), ['clip-alpha.mp4'])
  // Raw CJK substring hit — must not require a pinyin conversion.
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: '中文' })}`)), ['中文预告.mp4'])
  // Pinyin full (zhongwenyugao) and initials (zwyg).
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'zhongwenyugao' })}`)), ['中文预告.mp4'])
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'zwyg' })}`)), ['中文预告.mp4'])
  // Multiple free terms AND together.
  const both = await f.api('GET', `/api/videos?${q({ searchQuery: 'show s01e01' })}`)
  assert.deepEqual(namesOf(both), ['Show S01E01.mp4'])
})

test('prefix syntax routes into structured predicates; invalid prefixes degrade to free text', async t => {
  const f = await fixture(t)
  await f.setMeta('clip-alpha', { resolution: '1080p', rating: 4, year: 2021, durationCategory: '10-30min', country: 'Japan', person: '佐藤' })
  await f.setMeta('clip-beta', { rating: 2, resolution: '4K' })
  await f.setMeta('clip-gamma', { person: 'Sato' })

  const namesOf = data => data.videos.map(v => v.name).sort()
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'res:1080p' })}`)), ['clip-alpha.mp4'])
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'rating:>=4' })}`)), ['clip-alpha.mp4'])
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'rating:2' })}`)), ['clip-beta.mp4'])
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'year:2021' })}`)), ['clip-alpha.mp4'])
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'dur:10-30min' })}`)), ['clip-alpha.mp4'])
  // @person prefix, case-insensitive substring: hits Sato, not 佐藤.
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: '@sato' })}`)), ['clip-gamma.mp4'])
  // res:otw is not a resolution — degrades to free text and matches nothing.
  const degraded = await f.api('GET', `/api/videos?${q({ searchQuery: 'res:otw' })}`)
  assert.equal(degraded.total, 0)
  // Combined: prefix + free text.
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ searchQuery: 'res:1080p alpha' })}`)), ['clip-alpha.mp4'])
})

test('structured filters: tags any/all, path, year, favorite both ways, counts untouched', async t => {
  const f = await fixture(t)
  const tag = await f.api('POST', '/api/tags', { name: 'travel', color: 'blue' })
  const tag2 = await f.api('POST', '/api/tags', { name: 'night', color: 'red' })
  await f.api('PUT', `/api/videos/${f.id('clip-alpha')}/tags`, { tagIds: [tag.id, tag2.id] })
  await f.api('PUT', `/api/videos/${f.id('clip-beta')}/tags`, { tagIds: [tag.id] })
  await f.setMeta('clip-alpha', { favorite: true })
  await f.setMeta('clip-beta', { favorite: false })

  const namesOf = data => data.videos.map(v => v.name).sort()
  const any = await f.api('GET', `/api/videos?${q({ selectedTagIds: [tag.id, tag2.id].join(','), tagMatch: 'any' })}`)
  assert.deepEqual(namesOf(any), ['clip-alpha.mp4', 'clip-beta.mp4'])
  const all = await f.api('GET', `/api/videos?${q({ selectedTagIds: [tag.id, tag2.id].join(','), tagMatch: 'all' })}`)
  assert.deepEqual(namesOf(all), ['clip-alpha.mp4'])
  assert.equal(namesOf(await f.api('GET', `/api/videos?${q({ selectedPath: f.library })}`)).length, 8)
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ year: '2023' })}`)), ['clip-delta.mp4', 'solo-movie.mp4'])
  assert.deepEqual(namesOf(await f.api('GET', `/api/videos?${q({ favorite: '1' })}`)), ['clip-alpha.mp4'])
  // favorite=0 keeps every NOT-favorite row (explicit false AND never-set).
  const notFavorite = await f.api('GET', `/api/videos?${q({ favorite: '0' })}`)
  assert.equal(notFavorite.total, 7)
  assert.equal(notFavorite.videos.some(v => v.name === 'clip-alpha.mp4'), false)
  // totals: filtered `total` vs whole-library `counts.total`.
  const fav = await f.api('GET', `/api/videos?${q({ limit: 5, favorite: '1' })}`)
  assert.equal(fav.total, 1)
  assert.equal(fav.counts.total, 8)
})

test('faceClusterId, collectionId, seriesKey and watchFilter restrict the window', async t => {
  const f = await fixture(t)
  // Faces: one cluster spanning two videos.
  f.state.faceTest.analyze(f.id('clip-alpha'), [{ descriptor: descriptor(5), thumbRgba: fakeThumb(1).data, thumbSize: 1 }])
  f.state.faceTest.analyze(f.id('clip-beta'), [{ descriptor: descriptor(5), thumbRgba: fakeThumb(2).data, thumbSize: 1 }])
  const faces = await f.api('GET', '/api/faces')
  assert.equal(faces.clusters.length, 1)
  const clusterId = faces.clusters[0].id

  const namesOf = data => data.videos.map(v => v.name).sort()
  const clusterData = await f.api('GET', `/api/videos?${q({ faceClusterId: clusterId })}`)
  assert.deepEqual(namesOf(clusterData), ['clip-alpha.mp4', 'clip-beta.mp4'])

  const collection = await f.api('POST', '/api/collections', { name: 'Best of' })
  await f.api('POST', `/api/collections/${collection.id}/videos`, { videoIds: [f.id('Show S01E01'), f.id('clip-gamma')] })
  const collectionData = await f.api('GET', `/api/videos?${q({ collectionId: collection.id })}`)
  assert.deepEqual(namesOf(collectionData), ['Show S01E01.mp4', 'clip-gamma.mp4'])

  const seriesData = await f.api('GET', `/api/videos?${q({ seriesKey: 'show' })}`)
  assert.deepEqual(namesOf(seriesData), ['Show S01E01.mp4', 'Show S01E02.mp4'])

  await f.api('PUT', `/api/videos/${f.id('clip-gamma')}/progress`, { position: 30, duration: 100 })
  await f.api('PUT', `/api/videos/${f.id('clip-alpha')}/progress`, { position: 99, duration: 100 })
  const continueData = await f.api('GET', `/api/videos?${q({ watchFilter: 'continue' })}`)
  assert.deepEqual(namesOf(continueData), ['clip-gamma.mp4'])
  const recentData = await f.api('GET', `/api/videos?${q({ watchFilter: 'recent' })}`)
  assert.deepEqual(namesOf(recentData), ['clip-alpha.mp4', 'clip-gamma.mp4'])
  await f.api('PUT', `/api/videos/${f.id('clip-alpha')}/watched`, { watched: true })
  const watchedData = await f.api('GET', `/api/videos?${q({ watchFilter: 'watched' })}`)
  assert.deepEqual(namesOf(watchedData), ['clip-alpha.mp4'])
})

test('sort+dir keyset cursors walk the filtered set stably', async t => {
  const f = await fixture(t)
  const ratings = { 'clip-alpha': 1, 'clip-beta': 5, 'clip-gamma': 3, '中文预告': 4, 'Show S01E01': 2, 'Show S01E02': 2 }
  for (const [name, rating] of Object.entries(ratings)) await f.setMeta(name, { rating })

  const walk = async (sort, dir) => {
    const collected = []
    let cursor
    for (let guard = 0; guard < 20; guard++) {
      const params = { limit: 2, sort, dir }
      if (cursor !== undefined) params.cursor = cursor
      const data = await f.api('GET', `/api/videos?${q(params)}`)
      assert.equal(data.total, 8, 'total is the filtered count in every page')
      collected.push(...data.videos.map(v => v.name.replace(/\.[^.]+$/, '')))
      if (data.nextCursor === null) break
      cursor = data.nextCursor
    }
    return collected
  }

  const fullNameOrder = async (sort, dir) =>
    (await f.api('GET', `/api/videos?${q({ sort, dir })}`)).videos.map(v => v.name.replace(/\.[^.]+$/, ''))

  // The paginated walk must reproduce the full sorted order exactly (the id
  // tiebreak makes the order total, so cursors cannot reorder ties).
  const expectedAsc = await fullNameOrder('rating', 'asc')
  assert.deepEqual(await walk('rating', 'asc'), expectedAsc)
  const expectedDesc = await fullNameOrder('rating', 'desc')
  assert.deepEqual(await walk('rating', 'desc'), expectedDesc)
  // The two rating-2 episodes sit adjacent in both directions (id tiebreak —
  // note reversal does NOT simply invert the order, ties keep id-asc).
  assert.equal(Math.abs(expectedAsc.indexOf('Show S01E01') - expectedAsc.indexOf('Show S01E02')), 1)
  assert.equal(Math.abs(expectedDesc.indexOf('Show S01E01') - expectedDesc.indexOf('Show S01E02')), 1)

  // Paging into the rating-2 tie: the cursor lands inside the tie and page 2
  // resumes with its second member, not the next rating.
  const page1 = await f.api('GET', `/api/videos?${q({ limit: 4, sort: 'rating', dir: 'asc' })}`)
  const last = page1.videos[page1.videos.length - 1]
  const page2 = await f.api('GET', `/api/videos?${q({ limit: 4, sort: 'rating', dir: 'asc', cursor: `${last.meta.rating}:${last.id}` })}`)
  assert.equal(page2.videos[0].meta.rating, 2)
  assert.equal(page2.videos[0].id, expectedAsc[4] && f.id(expectedAsc[4].replace(/\.[^.]+$/, '')))
})

test('a meta edit changes query results without touching the counts memo shape', async t => {
  const f = await fixture(t)
  const before = await f.api('GET', `/api/videos?${q({ country: 'Iceland' })}`)
  assert.equal(before.total, 0)
  await f.setMeta('solo-movie', { country: 'Iceland' })
  const after = await f.api('GET', `/api/videos?${q({ country: 'Iceland' })}`)
  assert.equal(after.total, 1)
  assert.equal(after.counts.total, 8)
  // seriesCounts rides the census for query-mode sidebar navigation.
  const group = after.counts.seriesCounts.find(g => g.key === 'show')
  assert.ok(group, 'the two-episode show must appear in seriesCounts')
  assert.equal(group.count, 2)
})

test('invalid query values are a 400, not a silent match-everything', async t => {
  const f = await fixture(t)
  await f.api('GET', `/api/videos?${q({ limit: 5, resolution: '720p' })}`, undefined, 200)
  await f.api('GET', `/api/videos?${q({ limit: 5, resolution: 'not-a-res' })}`, undefined, 400)
  await f.api('GET', `/api/videos?${q({ limit: 5, rating: '9' })}`, undefined, 400)
  await f.api('GET', `/api/videos?${q({ limit: 5, sort: 'bogus' })}`, undefined, 400)
  await f.api('GET', `/api/videos?${q({ limit: 5, watchFilter: 'someday' })}`, undefined, 400)
})

test('shuffle: the same seed always yields the same order, a different seed another', async t => {
  const f = await fixture(t)
  const order = async seed => (await f.api('GET', `/api/videos?${q({ limit: 50, shuffle: seed })}`)).videos.map(v => v.id)
  const first = await order(1234)
  assert.equal(first.length, 8, 'the shuffle covers the whole scope, not one page')
  assert.deepEqual(await order(1234), first, 'the same seed must reproduce the same order')
  const second = await order(5678)
  assert.notDeepEqual(second, first, 'a different seed must produce a different order')
  // The random order is not the library order in disguise.
  const libraryOrder = (await f.api('GET', `/api/videos?${q({ limit: 50 })}`)).videos.map(v => v.id)
  assert.notDeepEqual(first, libraryOrder)
})

test('shuffle: the cursor walks the shuffled order without dropping or repeating a row', async t => {
  const f = await fixture(t)
  const seen = []
  let cursor
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ limit: '3', shuffle: '42' })
    if (cursor) params.set('cursor', cursor)
    const data = await f.api('GET', `/api/videos?${params.toString()}`)
    seen.push(...data.videos.map(v => v.id))
    if (!data.nextCursor) break
    cursor = data.nextCursor
  }
  assert.equal(seen.length, 8)
  assert.equal(new Set(seen).size, 8, 'no row may appear twice')
  const full = (await f.api('GET', `/api/videos?${q({ limit: 50, shuffle: 42 })}`)).videos.map(v => v.id)
  assert.deepEqual(seen, full, 'the paged walk must reproduce the shuffled order exactly')
})

test('shuffle: filters still bound the scope and the total is the filtered count', async t => {
  const f = await fixture(t)
  const data = await f.api('GET', `/api/videos?${q({ limit: 50, shuffle: 7, year: 2023 })}`)
  assert.equal(data.total, 2)
  assert.deepEqual(data.videos.map(v => v.name.replace(/\.[^.]+$/, '')).sort(), ['clip-delta', 'solo-movie'])
  assert.equal(data.counts.total, 8, 'the census stays whole-library')
})

test('an invalid shuffle seed is a 400, not a silent match-everything', async t => {
  const f = await fixture(t)
  await f.api('GET', `/api/videos?${q({ limit: 5, shuffle: 'abc' })}`, undefined, 400)
  await f.api('GET', `/api/videos?${q({ limit: 5, shuffle: '-1' })}`, undefined, 400)
  await f.api('GET', `/api/videos?${q({ limit: 5, shuffle: '4294967296' })}`, undefined, 400)
})

test('the ids lookup returns exactly the requested videos, in the requested order', async t => {
  const f = await fixture(t)
  const ids = [f.id('solo-movie'), f.id('clip-alpha'), f.id('clip-beta')]
  const data = await f.api('GET', `/api/videos/ids?${q({ ids: ids.join(',') })}`)
  assert.deepEqual(data.map(v => v.id), ids, 'the answer keeps the requested order')
  // An unknown id is skipped, not fatal.
  const withGhost = await f.api('GET', `/api/videos/ids?${q({ ids: [ids[0], 'no-such-id', ids[1]].join(',') })}`)
  assert.deepEqual(withGhost.map(v => v.id), [ids[0], ids[1]])
  // An empty list is a 400 rather than an empty success.
  await f.api('GET', `/api/videos/ids?${q({ ids: '' })}`, undefined, 400)
})

test('a collection view pages through the stored order without repeating a row', async t => {
  const f = await fixture(t)
  const collection = await f.api('POST', '/api/collections', { name: 'Best of' })
  await f.api('POST', `/api/collections/${collection.id}/videos`, { videoIds: [f.id('solo-movie'), f.id('clip-alpha'), f.id('clip-beta')] })
  const seen = []
  let cursor
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ limit: '2', collectionId: collection.id })
    if (cursor) params.set('cursor', cursor)
    const data = await f.api('GET', `/api/videos?${params.toString()}`)
    seen.push(...data.videos.map(v => v.id))
    if (!data.nextCursor) break
    cursor = data.nextCursor
  }
  assert.equal(seen.length, 3, 'every member appears exactly once')
  assert.equal(new Set(seen).size, 3)
  assert.deepEqual(seen, [f.id('solo-movie'), f.id('clip-alpha'), f.id('clip-beta')], 'the stored order is kept')
})

test('a series view pages through the episode order without repeating a row', async t => {
  const f = await fixture(t)
  const seen = []
  let cursor
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ limit: '1', seriesKey: 'show' })
    if (cursor) params.set('cursor', cursor)
    const data = await f.api('GET', `/api/videos?${params.toString()}`)
    seen.push(...data.videos.map(v => v.id))
    if (!data.nextCursor) break
    cursor = data.nextCursor
  }
  assert.deepEqual(seen, [f.id('Show S01E01'), f.id('Show S01E02')], 'episodes come in episode order')
})
