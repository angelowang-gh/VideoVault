'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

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
    const isolatedProcess = Object.create(process, { cwd: { value: () => tempRoot } })
    const module = { exports: {} }
    vm.runInNewContext(compiledServer, {
      require: id => {
        if (id === 'express') return wrappedExpress
        if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
        if (id === 'child_process' || id === 'node:child_process') {
          return { ...projectRequire('child_process'), spawn: () => { throw new Error('no spawn in backup tests') } }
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

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-dbrestore-'))
  let server = await startServer(root)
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
    thumbPath: name => path.join(root, 'data', 'thumbnails', name),
    async restart() {
      await server.stop()
      server = await startServer(root)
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
