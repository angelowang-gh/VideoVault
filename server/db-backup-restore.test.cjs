'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')

// Disaster-recovery acceptance: list backups, restore against the live server
// with the manifest cache diff, and the wiped-database boot (deleted
// videovault.db) recovering from the newest backup instead of seeding fresh.
const { startServer } = (() => {
  const http = require('node:http')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const projectRoot = path.resolve(__dirname, '..')
  const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
  const express = projectRequire('express')
  const sourcePath = path.join(__dirname, 'index.ts')
  const compiledServer = require('./server-bundle.cjs')

  async function startServer(tempRoot, { fsOverride } = {}) {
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
    vm.runInNewContext(compiledServer, {
      require: id => {
        if (id === 'express') return wrappedExpress
        if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
        if (id === 'child_process' || id === 'node:child_process') {
          const events = projectRequire('events')
          return {
            ...projectRequire('child_process'),
            spawn: (command, args, options) => {
              // The health route's cached `ffmpeg -version` probe is allowed:
              // it must succeed deterministically without a real binary.
              if (Array.isArray(args) && args.includes('-version')) {
                const child = new events.EventEmitter()
                child.unref = () => {}
                child.kill = () => {}
                setImmediate(() => child.emit('close', 0))
                return child
              }
              throw new Error('no spawn in backup tests')
            },
          }
        }
        if (id === 'fs' && fsOverride) return fsOverride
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
      console: { ...console, error: () => {} },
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

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-dbrestore-'))
  let server = await startServer(root, options)
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library, { recursive: true })
  fs.writeFileSync(path.join(library, 'clip-one.mp4'), Buffer.alloc(1024, 1))
  fs.writeFileSync(path.join(library, 'clip-two.mp4'), Buffer.alloc(1024, 2))
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  await api('POST', '/api/scan-paths', { path: library })
  const f = {
    root, library, server, api,
    state: server.state,
    DB_FILE: server.state?.DB_FILE,
    dataDir: path.join(root, 'data'),
    thumbPath: name => path.join(root, 'data', 'thumbnails', name),
    async restart() {
      await server.stop()
      server = await startServer(root, options)
      f.server = server
    },
  }
  return f
}

test('restore pays out: list, restore with cache diff, and a safety backup', async t => {
  const f = await fixture(t)

  // State at backup time: two videos, one tag, one cached thumbnail. The
  // videos listing also fills the scan table the restore's counts report from.
  const videoCount = (await f.api('GET', '/api/videos')).total
  assert.equal(videoCount, 2)
  const tag = await f.api('POST', '/api/tags', { name: 'backup-era', color: 'blue' })
  fs.mkdirSync(path.dirname(f.thumbPath('cached-thumb.jpg')), { recursive: true })
  fs.writeFileSync(f.thumbPath('cached-thumb.jpg'), 'jpeg-bytes')

  const backupName = path.basename(f.state.backupDatabaseFile())
  assert.match(backupName, /^videovault\.db\.bak-/)

  // After the backup: the thumbnail is lost and a new tag exists. A restore
  // must roll the data back and report exactly the thumbnail loss.
  fs.unlinkSync(f.thumbPath('cached-thumb.jpg'))
  await f.api('POST', '/api/tags', { name: 'post-backup', color: 'red' })

  const list = await f.api('GET', '/api/library/db-backups')
  assert.ok(list.backups.some(entry => entry.name === backupName && entry.manifest !== null),
    'the backup entry must carry its cache manifest')

  const result = await f.api('POST', '/api/library/db-backups/restore', {})
  assert.equal(result.restoredFrom, backupName)
  assert.ok(result.safetyBackup, 'the pre-restore state must be backed up first')
  assert.equal(result.counts.videos, 2)
  assert.equal(typeof result.counts.tags, 'number')
  assert.equal(result.missingTiers.includes('thumbnails'), true,
    'the deleted thumbnail tier must be reported missing')
  assert.equal(result.cacheDiff.thumbnails.missingFiles, 1)
  assert.equal(result.cacheDiff.thumbnails.filesAtBackup, 1)
  assert.equal(result.cacheDiff.thumbnails.filesNow, 0)

  // The rollback is real: the post-backup tag is gone from the live API, the
  // backup-era tag is back.
  const tags = await f.api('GET', '/api/tags')
  const names = tags.map(entry => entry.name)
  assert.ok(names.includes('backup-era'), 'the backup-era tag must be restored')
  assert.ok(!names.includes('post-backup'), 'the post-backup tag must be rolled back')

  // Restoring a specific unknown name is a clean 404, not a crash.
  await f.api('POST', '/api/library/db-backups/restore', { name: 'videovault.db.bak-nope' }, 404)
})

test('backup timestamps are read as UTC, and a manifest wins over the file name', async t => {
  const f = await fixture(t)
  // The stamp is written with toISOString(), i.e. UTC. Parsing it as local time
  // reported a wrong creation time (8 hours off in UTC+8) and aged the 7-day
  // retention tier early.
  const plain = 'videovault.db.bak-2021-06-07-08-09-10'
  fs.copyFileSync(f.DB_FILE, path.join(f.dataDir, plain))
  const withManifest = 'videovault.db.bak-2022-01-02-03-04-05'
  fs.copyFileSync(f.DB_FILE, path.join(f.dataDir, withManifest))
  fs.writeFileSync(path.join(f.dataDir, `${withManifest}.manifest.json`),
    JSON.stringify({ createdAt: 1234567890, caches: {} }))

  const list = await f.api('GET', '/api/library/db-backups')
  const byName = new Map(list.backups.map(entry => [entry.name, entry]))
  assert.equal(byName.get(plain).createdAtMs, Date.UTC(2021, 5, 7, 8, 9, 10),
    'the name carries a UTC timestamp and must be reported as such')
  assert.equal(byName.get(withManifest).createdAtMs, 1234567890,
    'the manifest createdAt is authoritative when present')
})

test('a deleted database file restores from the newest backup at boot', async t => {
  const f = await fixture(t)
  const tag = await f.api('POST', '/api/tags', { name: 'survivor', color: 'blue' })
  f.state.backupDatabaseFile()
  const videoCount = (await f.api('GET', '/api/videos')).total
  assert.equal(videoCount, 2)

  // The disaster: the database file disappears. The next server start must
  // detect the freshly-seeded empty database beside existing backups and
  // restore, instead of serving a factory-fresh library.
  await f.server.stop()
  fs.rmSync(f.DB_FILE, { force: true })
  fs.rmSync(`${f.DB_FILE}-wal`, { force: true })
  fs.rmSync(`${f.DB_FILE}-shm`, { force: true })

  await f.restart()
  const tags = await f.api('GET', '/api/tags')
  assert.ok(tags.some(entry => entry.id === tag.id && entry.name === 'survivor'),
    'the boot after a wiped database must restore the newest backup')
  assert.equal((await f.api('GET', '/api/videos')).total, 2, 'library rows must survive the wipe')
})

test('a same-second second backup disambiguates instead of overwriting', async t => {
  const f = await fixture(t)
  const first = f.state.backupDatabaseFile()
  assert.ok(first, 'the first backup must publish')
  const firstBytes = fs.readFileSync(first)
  const second = f.state.backupDatabaseFile()
  assert.ok(second && path.basename(second) !== path.basename(first),
    'the same-second backup must publish under a distinct name')
  assert.match(path.basename(second), /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d{3})?$/)
  assert.deepEqual(fs.readFileSync(first), firstBytes, 'the first backup must be byte-identical afterwards')
  assert.equal(f.state.listDbBackups().length, 2, 'both backups stay listed for restore')
})

test('a failed publish never overwrites the existing backup', async t => {
  const f = await fixture(t)
  const first = f.state.backupDatabaseFile()
  const firstBytes = fs.readFileSync(first)
  const firstMtime = fs.statSync(first).mtimeMs
  await f.server.stop()

  // Windows EPERM/EBUSY (antivirus, an open handle) makes renameSync fail even
  // with a fresh destination name. The old code answered that by copying over
  // the existing backup — turning a rename hiccup into potential truncation of
  // the one file known to be good. The publish must abort instead.
  const realFs = fs
  const fsOverride = {
    ...realFs,
    renameSync(from, to) {
      if (/\.bak-/.test(String(to))) throw Object.assign(new Error('EPERM: injected rename failure'), { code: 'EPERM' })
      return realFs.renameSync(from, to)
    },
  }
  const overrideServer = await startServer(f.root, { fsOverride })
  try {
    assert.equal(overrideServer.state.backupDatabaseFile(), null, 'the failed publish must abort, not fall back')
    assert.deepEqual(fs.readdirSync(f.dataDir).filter(name => /\.tmp/.test(name)), [],
      'the aborted attempt must leave no staging file behind')
    assert.deepEqual(fs.readFileSync(first), firstBytes, 'the good backup must be byte-identical')
    assert.equal(fs.statSync(first).mtimeMs, firstMtime, 'the good backup must not even be touched')
  } finally {
    await overrideServer.stop()
  }
})

test('a staging copy that fails its integrity check is never published', async t => {
  const f = await fixture(t)
  const first = f.state.backupDatabaseFile()
  const firstBytes = fs.readFileSync(first)
  await f.server.stop()

  const realFs = fs
  const fsOverride = {
    ...realFs,
    copyFileSync(source, dest) {
      realFs.copyFileSync(source, dest)
      // Trash the copy's header: the post-copy quick_check probe must refuse
      // it, so a truncated or corrupt snapshot can never pose as a backup.
      if (/\.tmp-/.test(String(dest))) {
        const fd = realFs.openSync(dest, 'r+')
        try { realFs.writeSync(fd, Buffer.from('NOPE'), 0, 4, 0) } finally { realFs.closeSync(fd) }
      }
    },
  }
  const overrideServer = await startServer(f.root, { fsOverride })
  try {
    assert.equal(overrideServer.state.backupDatabaseFile(), null, 'the corrupt copy must be rejected')
    assert.deepEqual(fs.readdirSync(f.dataDir).filter(name => /\.tmp/.test(name)), [],
      'the rejected copy must be cleaned up')
    assert.deepEqual(fs.readFileSync(first), firstBytes, 'the good backup must be untouched')
  } finally {
    await overrideServer.stop()
  }
})

test('startup sweeps aged-out backup artifacts but keeps fresh ones and real backups', async t => {
  const f = await fixture(t)
  const old = '2020-01-01-00-00-00'
  const fresh = '2021-06-01-00-00-00'
  const plant = [
    `videovault.db.bak-${old}`, // a real backup name: never a sweep target
    `videovault.db.bak-${old}.tmp`, // legacy fixed staging name
    `videovault.db.bak-${old}.tmp-4242-abc`, // unique staging name
    `videovault.db.bak-${old}.staged-restore`,
    `videovault.db-wal.pre-restore-${old}`,
    `videovault.db.corrupt-${old}`,
    `videovault.db.bak-${fresh}.tmp`,
    `videovault.db.bak-${fresh}.tmp-4242-abc`,
    `videovault.db.bak-${fresh}.staged-restore`,
    `videovault.db-wal.pre-restore-${fresh}`,
    `videovault.db.corrupt-${fresh}`,
  ]
  for (const name of plant) fs.writeFileSync(path.join(f.dataDir, name), 'x')
  // Every sweepable shape planted twice: an old copy (beyond every tier's age
  // limit) must be swept, a fresh copy must survive its grace period.
  const stale = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
  const now = new Date()
  for (const name of plant) {
    const stamp = name.includes(old) ? stale : now
    fs.utimesSync(path.join(f.dataDir, name), stamp, stamp)
  }
  await f.restart()
  const names = new Set(fs.readdirSync(f.dataDir))
  for (const name of plant) {
    const swept = name.includes(old) && name !== `videovault.db.bak-${old}`
    assert.equal(names.has(name), !swept, `${name} must ${swept ? 'be swept' : 'stay'}`)
  }
})

test('/api/health reports backup freshness timestamps', async t => {
  const f = await fixture(t)
  const before = await f.api('GET', '/api/health')
  assert.equal(before.backups.lastBackupAt, 0, 'no backup has run yet in this process')
  f.state.backupDatabaseFile()
  const after = await f.api('GET', '/api/health')
  assert.ok(after.backups.lastBackupAt > 0, 'the published backup time must surface')
  assert.ok(after.backups.lastBackupVerifiedAt > 0, 'the verification time must surface')
  assert.ok(after.backups.lastBackupVerifiedAt >= after.backups.lastBackupAt,
    'verification happens at publish time, never before it')
  // The shallow `!!ffmpegPath` check became a real probe plus workload counts.
  assert.equal(after.ffmpeg.available, true)
  assert.equal(after.ffmpeg.versionCheck, 'ok', 'a working ffmpeg must pass its -version probe')
  assert.ok(Number.isInteger(after.ffmpeg.checkedAt) && after.ffmpeg.checkedAt > 0)
  assert.equal(typeof after.ffmpegActive, 'number')
  assert.equal(typeof after.decodeFailures, 'number')
  assert.ok(after.status === 'ok' || after.status === 'degraded')

  // A restart used to read "never backed up" until the next snapshot — a day
  // away on an idle library. The newest backup file answers now: its name
  // carries the publish time, and nothing is published without quick_check.
  const newest = f.state.listDbBackups().at(-1)
  const [, y, mo, d, h, mi, s] = /(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})/.exec(newest).map(Number)
  const published = Date.UTC(y, mo - 1, d, h, mi, s)
  // An older database backup and a legacy JSON one must not win, in either direction.
  fs.writeFileSync(path.join(f.dataDir, 'videovault.db.bak-2020-01-01-00-00-00'), 'older')
  fs.writeFileSync(path.join(f.dataDir, 'app-data.json.bak-2099-01-01-00-00-00'), 'legacy')
  await f.restart()
  const restarted = await f.api('GET', '/api/health')
  assert.equal(restarted.backups.lastBackupAt, published, 'the newest backup on disk answers after a restart')
  assert.equal(restarted.backups.lastBackupVerifiedAt, published)
})
