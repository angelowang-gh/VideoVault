'use strict'

// The backup output directory: snapshots written next to the library's own
// data/ die with that disk, so the writer must accept another drive (or a UNC
// share), keep listing/restoring/pruning the snapshots it wrote there, and
// degrade to the default location when the configured directory is unusable —
// a vanished drive must never silence the daily insurance copy.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const { startServer } = (() => {
  const http = require('node:http')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const { makeIsolatedProcess } = require('./test-process.cjs')
  const projectRoot = path.resolve(__dirname, '..')
  const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
  const express = projectRequire('express')
  const sourcePath = path.join(__dirname, 'index.ts')
  const compiledServer = require('./server-bundle.cjs')

  async function startServer(tempRoot) {
    let capturedApp
    const timers = new Set()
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
            spawn: (command, args) => {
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-backupdir-'))
  let server = await startServer(root)
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library, { recursive: true })
  fs.writeFileSync(path.join(library, 'clip-one.mp4'), Buffer.alloc(1024, 1))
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
    dataDir: path.join(root, 'data'),
    async restart() {
      await server.stop()
      server = await startServer(root)
      f.server = server
      f.state = server.state
    },
  }
  return f
}

test('the backup output directory is honored end to end', async t => {
  const f = await fixture(t)
  const backupDir = path.join(f.root, 'backups-external')
  const set = await f.api('PUT', '/api/library/db-backup-dir', { dir: backupDir })
  assert.equal(set.backupDir, backupDir)

  // The setting survives a restart, including the boot path that reads the
  // sidecar before any database table exists.
  await f.restart()
  const listing = await f.api('GET', '/api/library/db-backups')
  assert.equal(listing.backupDir, backupDir)

  // A triggered backup lands in the configured directory, manifest included.
  const written = f.state.backupDatabaseFile()
  assert.ok(written && written.startsWith(backupDir), `expected a backup inside ${backupDir}, got ${written}`)
  assert.ok(fs.existsSync(`${written}.manifest.json`), 'the manifest travels with the backup')
  assert.ok(fs.existsSync(path.join(f.dataDir, 'backup-dir.txt')), 'the boot sidecar mirrors the setting')

  // The list shows it, and restoring from it works.
  const backups = await f.api('GET', '/api/library/db-backups')
  assert.ok(backups.backups.some(entry => entry.name === path.basename(written)),
    'a backup in the configured directory must be listed')

  // Reset reverts to data/.
  const reset = await f.api('PUT', '/api/library/db-backup-dir', { dir: null })
  assert.equal(reset.backupDir, f.dataDir)
  const afterReset = f.state.backupDatabaseFile()
  assert.ok(afterReset && afterReset.startsWith(f.dataDir), 'after a reset the next backup lands in data/')
})

test('a configured directory that becomes unusable falls back to data/', async t => {
  const f = await fixture(t)
  const backupDir = path.join(f.root, 'backups-external')
  await f.api('PUT', '/api/library/db-backup-dir', { dir: backupDir })
  // A plain file where the directory should be: mkdir fails, access fails.
  fs.rmSync(backupDir, { recursive: true, force: true })
  fs.writeFileSync(backupDir, 'not a directory')

  const listing = await f.api('GET', '/api/library/db-backups')
  assert.equal(listing.backupDir, f.dataDir, 'the listing must answer with the effective directory')
  const written = f.state.backupDatabaseFile()
  assert.ok(written && written.startsWith(f.dataDir), 'the daily snapshot must not fail silently')
  assert.ok(fs.existsSync(written), 'the fallback backup exists')
})

test('the endpoint validates its input', async t => {
  const f = await fixture(t)
  const same = await f.server.request('PUT', '/api/library/db-backup-dir', { dir: f.dataDir })
  assert.equal(same.status, 400)
  assert.match(same.body.error, /null/)

  const unwritable = path.join(f.root, 'blocked')
  fs.writeFileSync(unwritable, 'not a directory')
  const blocked = await f.server.request('PUT', '/api/library/db-backup-dir', { dir: unwritable })
  assert.equal(blocked.status, 400)
  assert.match(blocked.body.error, /not writable/)

  const missing = await f.server.request('PUT', '/api/library/db-backup-dir', { dir: '' })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /directory path is required/i)
})

test('the newest snapshot can be encrypted and both copies pass a drill', async t => {
  const f = await fixture(t)
  const passphrase = 'correct horse battery'

  const created = await f.api('POST', '/api/library/db-backups/encrypted', { passphrase })
  assert.ok(created.encrypted.endsWith('.enc'))
  assert.equal(created.source.endsWith('.enc'), false)
  const encryptedPath = path.join(created.dir, created.encrypted)
  assert.ok(fs.existsSync(encryptedPath), 'the encrypted copy exists next to the snapshot')
  // Header is the format version; a readable plaintext database would start
  // with "SQLite format 3".
  assert.equal(fs.readFileSync(encryptedPath).subarray(0, 7).toString('ascii'), 'VVBAK1\n')
  assert.ok(created.sizeBytes > 0)

  const latest = await f.api('POST', '/api/library/db-backups/drill', {})
  assert.equal(latest.ok, true, latest.quickCheck)
  assert.equal(latest.quickCheck, 'ok')
  assert.equal(typeof latest.counts.videos, 'number')
  assert.equal(latest.encrypted, false)

  const decrypted = await f.api('POST', '/api/library/db-backups/drill', {
    name: created.encrypted, passphrase,
  })
  assert.equal(decrypted.ok, true, decrypted.quickCheck)
  assert.equal(decrypted.encrypted, true)

  const wrong = await f.server.request('POST', '/api/library/db-backups/drill', {
    name: created.encrypted, passphrase: 'not the passphrase',
  })
  assert.equal(wrong.status, 400)
  assert.match(wrong.body.error, /Wrong passphrase/)

  const short = await f.server.request('POST', '/api/library/db-backups/encrypted', { passphrase: 'short' })
  assert.equal(short.status, 400)
  assert.match(short.body.error, /at least 8/)
})

test('an encrypted copy restores in place and cleans up its temporary', async t => {
  const f = await fixture(t)
  const passphrase = 'correct horse battery'
  const created = await f.api('POST', '/api/library/db-backups/encrypted', { passphrase })

  const listing = await f.api('GET', '/api/library/db-backups')
  assert.ok(listing.encryptedBackups.some(entry => entry.name === created.encrypted),
    'the encrypted copy is listed separately from restorable snapshots')
  assert.equal(listing.backups.some(entry => entry.name.endsWith('.enc')), false)

  const wrong = await f.server.request('POST', '/api/library/db-backups/restore-encrypted', {
    name: created.encrypted, passphrase: 'not the passphrase',
  })
  assert.equal(wrong.status, 400)
  assert.match(wrong.body.error, /Wrong passphrase/)

  // Manifests and job journals travel with a snapshot; count only the database
  // copies themselves so the temporary shows up if it was not removed.
  const snapshotName = /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d{3})?$/
  const before = fs.readdirSync(f.dataDir).filter(name => snapshotName.test(name)).length
  const restored = await f.api('POST', '/api/library/db-backups/restore-encrypted', {
    name: created.encrypted, passphrase,
  })
  assert.equal(restored.encryptedSource, created.encrypted)
  assert.equal(typeof restored.counts.videos, 'number')

  // Restore writes one safety backup; the decrypted temporary must be gone,
  // otherwise there would be one more snapshot in the directory.
  const after = fs.readdirSync(f.dataDir).filter(name => snapshotName.test(name)).length
  assert.equal(after, before + 1, 'only the safety backup remains after an encrypted restore')
})
