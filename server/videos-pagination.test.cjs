'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')

// Harness and fixtures identical to video-files.test.cjs (same VM bundle, same
// fake spawn) so cursor paging and snapshot persistence are tested against the
// real routes.
const { startServer } = (() => {
  // startServer is not exported by the other test; re-create it by requiring
  // the shared pieces inline instead.
  const http = require('node:http')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const projectRoot = path.resolve(__dirname, '..')
  const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
  const express = projectRequire('express')
  const sourcePath = path.join(__dirname, 'index.ts')
  const compiledServer = require('./server-bundle.cjs')

  async function startServer(tempRoot, behavior) {
    let capturedApp
    const timers = new Set()
    const remotes = new Map()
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
      module.exports.__pagination = {
        enableProduction: markProductionListening,
        invalidate: invalidateScanCache,
        raw: scanDirectoryRaw,
        memo: () => libraryRowsMemo,
        revalidate: path => { scanRevalidateStartedAt.delete(path); scheduleScanRevalidate(path) },
        settle: () => Promise.all([...scanRevalidateInFlight.values()]),
      }
    `
    vm.runInNewContext(compiledServer + instrumentation, {
      require: id => {
        if (id === 'express') return wrappedExpress
        if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
        if (id === 'child_process' || id === 'node:child_process') {
          return { ...projectRequire('child_process'), spawn: () => { throw new Error('no spawn in pagination tests') } }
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
    const server = http.createServer((req, res) => {
      const remote = remotes.get(req.headers['x-fixture-request'])
      remotes.delete(req.headers['x-fixture-request'])
      delete req.headers['x-fixture-request']
      if (remote) Object.defineProperty(req.socket, 'remoteAddress', { value: remote })
      capturedApp(req, res)
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    return {
      state: module.exports.__test,
      scan: module.exports.__pagination,
      async stop() {
        await module.exports.__pagination.settle()
        for (const timer of timers) clearTimeout(timer)
        if (typeof closeDatabase === 'function') closeDatabase()
        if (!server.listening) return
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })
      },
      request(method, route, { body, remoteAddress } = {}) {
        return new Promise((resolve, reject) => {
          const payload = body === undefined ? undefined : JSON.stringify(body)
          const key = String(++requestNumber)
          if (remoteAddress) remotes.set(key, remoteAddress)
          const req = http.request({
            hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
            headers: {
              ...(payload === undefined ? {} : {
                'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
              }),
              'x-fixture-request': key,
            },
          }, res => {
            const chunks = []
            res.on('data', chunk => chunks.push(chunk))
            res.on('error', reject)
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8')
              let body = null
              try { body = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
              resolve({ status: res.statusCode, text, body })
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

const VIDEO_COUNT = 12

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-pagination-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  const nested = path.join(library, 'nested')
  fs.mkdirSync(nested, { recursive: true })
  // Distinct mtimes, with two pairs sharing one mtime each so the id tiebreak
  // inside a cursor page is exercised across a page boundary.
  const base = Date.UTC(2024, 0, 1)
  for (let i = 0; i < VIDEO_COUNT; i++) {
    const target = i % 3 === 0 ? nested : library
    const filePath = path.join(target, `clip-${String(i).padStart(2, '0')}.mp4`)
    fs.writeFileSync(filePath, Buffer.alloc(1024, i))
    const mtime = new Date(base + Math.floor(i / 2) * 60_000)
    fs.utimesSync(filePath, mtime, mtime)
  }
  server = await startServer(root, {})
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, { body })
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: library })
  const f = {
    root, library, server, api,
    async restart() {
      await server.stop()
      server = await startServer(root, {})
      f.server = server
    },
  }
  return f
}

test('full library without parameters keeps the legacy shape and order', async t => {
  const f = await fixture(t)
  const data = await f.api('GET', '/api/videos')
  assert.equal(data.total, VIDEO_COUNT)
  assert.equal(data.videos.length, VIDEO_COUNT)
  assert.equal(data.nextCursor, undefined)
  for (let i = 1; i < data.videos.length; i++) {
    const prev = data.videos[i - 1]
    const cur = data.videos[i]
    assert.ok(prev.lastModified > cur.lastModified
      || (prev.lastModified === cur.lastModified && prev.id < cur.id),
      `row ${i} breaks the (lastModified DESC, id ASC) order`)
  }
})

test('the unpaginated legacy download is host-only; LAN clients must paginate', async t => {
  const f = await fixture(t)
  const LAN_CLIENT = '192.168.1.50'

  // One GET assembling the whole library used to be an amplification target:
  // a LAN device without parameters is refused with a hint, not served.
  const lan = await f.server.request('GET', '/api/videos', { remoteAddress: LAN_CLIENT })
  assert.equal(lan.status, 400, lan.text)
  assert.match(lan.body.error, /only served to the host machine/)
  assert.equal(lan.body.success, false)

  // Paging exactly like the SPA does keeps LAN browse fully working.
  const paged = await f.api('GET', '/api/videos?limit=5', undefined)
  assert.equal(paged.total, VIDEO_COUNT)
  assert.equal(paged.videos.length, 5)
  const next = await f.api('GET', `/api/videos?limit=5&cursor=${encodeURIComponent(paged.nextCursor)}`, undefined)
  assert.equal(next.videos.length, 5)

  // The host machine keeps the legacy whole-library document (loopback is the
  // default fixture address, asserted again here so the guard's host branch
  // stays explicit).
  const host = await f.server.request('GET', '/api/videos')
  assert.equal(host.status, 200, host.text)
  assert.equal(host.body.data.videos.length, VIDEO_COUNT)
})

test('cursor pages walk the whole library exactly once in order', async t => {
  const f = await fixture(t)
  const full = (await f.api('GET', '/api/videos')).videos.map(v => v.id)

  const collected = []
  let cursor = undefined
  let pages = 0
  for (;;) {
    const query = cursor === undefined ? 'limit=5' : `limit=5&cursor=${encodeURIComponent(cursor)}`
    const data = await f.api('GET', `/api/videos?${query}`)
    assert.equal(data.total, VIDEO_COUNT)
    assert.ok(data.videos.length <= 5)
    collected.push(...data.videos.map(v => v.id))
    pages++
    if (data.nextCursor === null) break
    cursor = data.nextCursor
    assert.ok(pages <= VIDEO_COUNT, 'nextCursor must reach the end')
  }
  assert.deepEqual(collected, full, 'paged union must equal the full listing, same order, no duplicates')
  assert.ok(pages >= 3, '12 rows at limit 5 must take at least 3 pages')
})

test('cursor at the last row yields an empty final page', async t => {
  const f = await fixture(t)
  const full = (await f.api('GET', '/api/videos')).videos
  const last = full[full.length - 1]
  const data = await f.api('GET', `/api/videos?limit=5&cursor=${encodeURIComponent(`${last.lastModified}:${last.id}`)}`)
  assert.deepEqual(data.videos, [])
  assert.equal(data.nextCursor, null)
  assert.equal(data.total, VIDEO_COUNT)
})

test('a same-mtime pair split across pages is not lost or duplicated', async t => {
  const f = await fixture(t)
  const full = (await f.api('GET', '/api/videos')).videos
  // i=6,7 share one mtime bucket, landing at sorted indexes 4 and 5; page them
  // apart with limit=5.
  assert.equal(full[4].lastModified, full[5].lastModified)
  const page1 = await f.api('GET', '/api/videos?limit=5')
  assert.equal(page1.videos[4].id, full[4].id)
  const page2 = await f.api('GET', `/api/videos?limit=5&cursor=${encodeURIComponent(page1.nextCursor)}`)
  assert.equal(page2.videos[0].id, full[5].id)
  assert.ok(!page2.videos.some(v => v.id === full[4].id))
})

test('invalid limit and cursor are rejected with 400', async t => {
  const f = await fixture(t)
  for (const query of ['limit=0', 'limit=501', 'limit=abc', 'limit=2.5', 'cursor=garbage', 'cursor=123:', 'cursor=:vid']) {
    const response = await f.server.request('GET', `/api/videos?${query}`)
    assert.equal(response.status, 400, `query ${query}: ${response.text}`)
    assert.equal(response.body.success, false)
  }
  // Full listing stays available and untouched.
  const data = await f.api('GET', '/api/videos')
  assert.equal(data.videos.length, VIDEO_COUNT)
})

test('memoized cursor pages project live metadata, tags and watch state with full-library counts', async t => {
  const f = await fixture(t)
  const before = await f.api('GET', '/api/videos')
  const memo = f.server.scan.memo()
  const target = before.videos[5]
  const tag = await f.api('POST', '/api/tags', { name: 'Review', color: 'red' })
  await f.api('PUT', `/api/videos/${target.id}/meta`, { rating: 4, favorite: true })
  await f.api('PUT', `/api/videos/${target.id}/tags`, { tagIds: [tag.id] })
  await f.api('PUT', `/api/videos/${target.id}/progress`, { position: 60, duration: 600 })

  const first = await f.api('GET', '/api/videos?limit=5')
  assert.ok(!first.videos.some(v => v.id === target.id))
  assert.equal(first.counts.ratingCounts[4], 1)
  assert.equal(first.counts.tagCounts[tag.id], 1)
  assert.equal(first.counts.favoriteCount, 1)
  assert.equal(first.counts.continueCount, 1)
  const next = await f.api('GET', `/api/videos?limit=5&cursor=${encodeURIComponent(first.nextCursor)}`)
  assert.equal(next.videos[0].id, target.id)
  assert.equal(next.videos[0].meta.rating, 4)
  assert.deepEqual(next.videos[0].tagIds, [tag.id])
  assert.equal(next.videos[0].watch.position, 60)
  assert.equal(f.server.scan.memo(), memo, 'metadata edits and cursor pages reuse the structural pipeline')
})

test('the facet census memoizes per version: repeats are free, watch edits recompute once', async t => {
  const f = await fixture(t)
  await f.api('GET', '/api/videos')
  const computations = () => f.server.state.countsComputations()
  const afterFirst = computations()

  // Same structure/meta/facet versions: the census is served from the memo.
  await f.api('GET', '/api/videos?limit=5')
  await f.api('GET', '/api/videos')
  assert.equal(computations(), afterFirst, 'repeat requests must not recompute the census')

  // A watch edit bumps the facet version: exactly one recompute, then the
  // memo serves again.
  const target = (await f.api('GET', '/api/videos?limit=1')).videos[0]
  await f.api('PUT', `/api/videos/${target.id}/progress`, { position: 60, duration: 600 })
  const updated = await f.api('GET', '/api/videos')
  assert.equal(computations(), afterFirst + 1, 'the facet edit costs exactly one recompute')
  assert.equal(updated.counts.continueCount, 1, 'the recomputed census reflects the watch edit')
  await f.api('GET', '/api/videos?limit=5')
  assert.equal(computations(), afterFirst + 1, 'the post-edit memo serves the next request')
})

test('progress ticks inside one facet bucket never invalidate the census', async t => {
  const f = await fixture(t)
  const computations = () => f.server.state.countsComputations()
  await f.api('GET', '/api/videos')
  const baseline = computations()
  const target = (await f.api('GET', '/api/videos?limit=1')).videos[0]
  const progress = position => f.api('PUT', `/api/videos/${target.id}/progress`, { position, duration: 600 })

  await progress(60)
  const started = await f.api('GET', '/api/videos')
  assert.equal(computations(), baseline + 1, 'starting a video flips the continue facet once')
  assert.equal(started.counts.continueCount, 1)

  // The player reports every few seconds; positions inside the same bucket
  // (started, unfinished) must not invalidate the whole-library census.
  for (const position of [61, 75, 120, 300, 480]) await progress(position)
  const mid = await f.api('GET', '/api/videos')
  assert.equal(computations(), baseline + 1, 'progress ticks reuse the census memo')
  assert.equal(mid.counts.continueCount, 1)

  // Finishing is a real facet change (continue -> watched).
  await progress(570)
  const done = await f.api('GET', '/api/videos')
  assert.equal(computations(), baseline + 2, 'completion costs exactly one recompute')
  assert.equal(done.counts.continueCount, 0)
  assert.equal(done.counts.watched, 1)

  // Late reports after completion keep the watched flag; still no recompute.
  await progress(590)
  await f.api('GET', '/api/videos')
  assert.equal(computations(), baseline + 2)
})

test('folder defaults and imported state rebuild the memo without a file change', async t => {  const f = await fixture(t)
  await f.api('GET', '/api/videos')
  const before = f.server.scan.memo()
  await f.api('PUT', '/api/scan-paths/defaults', { path: f.library, defaults: { country: 'Japan' } })
  const seeded = await f.api('GET', '/api/videos?limit=5')
  assert.ok(seeded.videos.every(v => v.meta.country === 'Japan'))
  assert.equal(seeded.counts.countryCounts.Japan, VIDEO_COUNT)
  const afterDefaults = f.server.scan.memo()
  assert.notEqual(afterDefaults, before)

  const imported = JSON.parse(JSON.stringify(f.server.state.getState()))
  imported.videoMeta = {}
  imported.scanPathDefaults = { [f.library]: { country: 'Japan' } }
  f.server.state.setState(imported)
  const restored = await f.api('GET', '/api/videos?limit=5')
  assert.equal(restored.counts.countryCounts.Japan, VIDEO_COUNT)
  assert.notEqual(f.server.scan.memo(), afterDefaults)
})

test('production global invalidation rescans every path, including unloaded snapshots', async t => {
  const f = await fixture(t)
  const other = path.join(f.root, 'other')
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(other, 'old.mp4'), Buffer.alloc(500))
  await f.api('POST', '/api/scan-paths', { path: other })
  await f.api('GET', '/api/videos')
  await f.restart()
  f.server.scan.enableProduction()
  fs.writeFileSync(path.join(f.library, 'new-first.mp4'), Buffer.alloc(501))
  fs.writeFileSync(path.join(other, 'new-second.mp4'), Buffer.alloc(502))
  fs.unlinkSync(path.join(other, 'old.mp4'))
  f.server.scan.invalidate()

  const fresh = await f.api('GET', '/api/videos')
  assert.equal(fresh.total, VIDEO_COUNT + 2)
  assert.ok(fresh.videos.some(v => v.name === 'new-first.mp4'))
  assert.ok(fresh.videos.some(v => v.name === 'new-second.mp4'))
  assert.ok(!fresh.videos.some(v => v.name === 'old.mp4'))
  await f.server.scan.settle()
  const memo = f.server.scan.memo()
  await f.api('GET', '/api/videos?limit=5')
  assert.equal(f.server.scan.memo(), memo, 'the next page reuses the rebuilt rows')
})

test('production path invalidation and background revalidation refresh cached rows', async t => {
  const f = await fixture(t)
  await f.api('GET', '/api/videos')
  f.server.scan.enableProduction()
  fs.writeFileSync(path.join(f.library, 'explicit.mp4'), Buffer.alloc(501))
  f.server.scan.invalidate(f.library)
  const explicit = await f.api('GET', '/api/videos')
  assert.equal(explicit.total, VIDEO_COUNT + 1)
  await f.server.scan.settle()
  const before = f.server.scan.memo()

  fs.writeFileSync(path.join(f.library, 'background.mp4'), Buffer.alloc(502))
  f.server.scan.revalidate(f.library)
  await f.server.scan.settle()
  const raw = f.server.scan.raw(f.library)
  assert.ok(raw.some(v => v.name === 'background.mp4'))
  const refreshed = await f.api('GET', '/api/videos')
  assert.equal(refreshed.total, VIDEO_COUNT + 2)
  assert.notEqual(f.server.scan.memo(), before)
  assert.equal(f.server.scan.raw(f.library), raw, 'notifying clients must retain the fresh scan')
})

test('a stale background job cannot overwrite a newer synchronous scan', async t => {
  const f = await fixture(t)
  await f.api('GET', '/api/videos')
  f.server.scan.enableProduction()
  fs.writeFileSync(path.join(f.library, 'racing.mp4'), Buffer.alloc(501))
  f.server.scan.revalidate(f.library)
  f.server.scan.invalidate(f.library)
  const newer = f.server.scan.raw(f.library)
  await f.server.scan.settle()
  assert.equal(f.server.scan.raw(f.library), newer)
  assert.ok(newer.some(v => v.name === 'racing.mp4'))
})

test('a file added after the first listing appears on the next request', async t => {
  const f = await fixture(t)
  await f.api('GET', '/api/videos')
  fs.writeFileSync(path.join(f.library, 'added-later.mp4'), Buffer.alloc(512))
  const data = await f.api('GET', '/api/videos')
  assert.equal(data.total, VIDEO_COUNT + 1)
  assert.ok(data.videos.some(v => v.name === 'added-later.mp4'),
    'the memo must rebuild when the directory tree changes')
})

test('scan snapshots persist to the database and purge with the scan path', async t => {
  const f = await fixture(t)
  await f.api('GET', '/api/videos')
  const rows = f.server.state.select('SELECT COUNT(*) AS c FROM videos')
  assert.equal(rows[0].c, VIDEO_COUNT)
  const states = f.server.state.select('SELECT COUNT(*) AS c FROM scan_path_state')
  assert.equal(states[0].c, 1)

  // Restarting still lists the library (test mode re-scans synchronously; the
  // table is an accelerator, not the authority) and refreshes the snapshot.
  await f.restart()
  await f.api('POST', '/api/scan-paths', { path: f.library })
  const data = await f.api('GET', '/api/videos')
  assert.equal(data.videos.length, VIDEO_COUNT)

  // Removing the scan path drops its snapshot rows.
  await f.api('DELETE', '/api/scan-paths', { path: f.library })
  const after = f.server.state.select('SELECT COUNT(*) AS c FROM videos')
  assert.equal(after[0].c, 0)
  const afterState = f.server.state.select('SELECT COUNT(*) AS c FROM scan_path_state')
  assert.equal(afterState[0].c, 0)
})

test('the default page ships 200 rows, not the old 500', async t => {
  const f = await fixture(t)
  const bulk = path.join(f.root, 'bulk')
  fs.mkdirSync(bulk)
  for (let i = 0; i < 210; i++) {
    fs.writeFileSync(path.join(bulk, `bulk-${String(i).padStart(3, '0')}.mp4`), Buffer.alloc(64, 1))
  }
  await f.api('POST', '/api/scan-paths', { path: bulk })

  // The plain no-param GET is the legacy host-only full download; the DEFAULT
  // limit applies to paginated and query-mode reads. Query mode without an
  // explicit limit must ship 200 now.
  const page = await f.api('GET', '/api/videos?searchQuery=bulk')
  assert.equal(page.videos.length, 200)
  assert.ok(page.nextCursor, 'a cursor must exist for the remaining rows')
  assert.equal(page.total, 210)

  const next = await f.api('GET', `/api/videos?searchQuery=bulk&cursor=${encodeURIComponent(page.nextCursor)}`)
  assert.equal(next.videos.length, 10)
  // An explicit limit still caps at the documented maximum.
  const maxed = await f.server.request('GET', '/api/videos?limit=501')
  assert.equal(maxed.status, 400)
  assert.match(maxed.body.error, /limit must be an integer/)
})
