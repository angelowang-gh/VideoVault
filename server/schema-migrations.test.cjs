'use strict'

// Regression cover for the "keep a database recoverable" settings that were
// missing until the schema-version review:
//
//  - no user_version meant no way to tell which shape a file was in and no way
//    to apply a migration exactly once;
//  - no busy_timeout meant a second writer (an external sqlite tool, a second
//    server instance) made the first competing statement fail with SQLITE_BUSY;
//  - no foreign key on collection_items meant orphan membership rows survived
//    a collection delete and came back on the next load.
//
// A file written by a *newer* build is also covered: it must refuse to start
// rather than let the generic recovery path rename it aside and replace it
// with an older backup.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const Database = projectRequire('better-sqlite3')
const compiledServer = require('./server-bundle.cjs')
const sourcePath = path.join(__dirname, 'index.ts')

const CURRENT_SCHEMA_VERSION = 2

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-schema-'))
}

// Runs the compiled server in a sandbox whose cwd is the fixture root, so
// paths.ts resolves DATA_DIR inside it. app.listen is captured, never bound:
// the production listen callback (and its startup recovery) stays out of tests.
function loadSandbox(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    process: Object.create(process, {
      cwd: { value: () => tempRoot },
      // No face tick: a tick would scan folders and, on an equipped install,
      // download models — neither belongs in a schema test.
      env: { value: { ...process.env, VIDEOVAULT_FACE_PIPELINE: '0' } },
    }),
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
  assert.equal(typeof capturedApp, 'function', 'the server must register its app')
  return { module, capturedApp }
}

async function startServer(tempRoot) {
  const { module, capturedApp } = loadSandbox(tempRoot)
  const closeDatabase = module.exports.__closeDatabase
  const server = http.createServer(capturedApp)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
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
    get(route) {
      return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: route, method: 'GET', agent: false }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let body
            try { body = JSON.parse(text) } catch { body = { raw: text } }
            resolve({ status: res.statusCode, body })
          })
        })
        req.on('error', reject)
        req.end()
      })
    },
  }
}

function scalar(state, pragma, key) {
  return state.select(pragma)[0][key]
}

test('a fresh database records its schema version and keeps the safety pragmas on', async t => {
  const root = makeTempRoot()
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  server = await startServer(root)
  const state = server.state

  assert.equal(scalar(state, 'PRAGMA user_version', 'user_version'), CURRENT_SCHEMA_VERSION,
    'a freshly created file must advertise the version it was written at')
  assert.equal(scalar(state, 'PRAGMA foreign_keys', 'foreign_keys'), 1,
    'the live connection must enforce foreign keys')
  assert.equal(scalar(state, 'PRAGMA busy_timeout', 'timeout'), 5000,
    'a competing writer must be waited out, not failed instantly')

  const foreignKeys = state.select('PRAGMA foreign_key_list(collection_items)')
  assert.equal(foreignKeys.length, 1, 'collection_items must carry exactly its one foreign key')
  assert.equal(foreignKeys[0].table, 'collections')
  assert.equal(foreignKeys[0].on_delete, 'CASCADE')

  // Enforcement, not just the declaration: a collection delete takes its
  // membership rows with it.
  state.exec("INSERT INTO collections (id, name, created_at, position) VALUES ('c_solo', 'Solo', 1, 0)")
  state.exec("INSERT INTO collection_items (collection_id, video_id, position, added_at) VALUES ('c_solo', 'v_any', 0, 1)")
  state.exec("DELETE FROM collections WHERE id = 'c_solo'")
  assert.deepEqual(state.select("SELECT video_id FROM collection_items WHERE collection_id = 'c_solo'"), [])

  // Video-scoped tables deliberately stay FK-free: a rescan deletes and
  // rebuilds the videos snapshot wholesale.
  assert.deepEqual(state.select('PRAGMA foreign_key_list(video_meta)'), [])
})

test('an older database is upgraded once: version advances, orphans drop, the FK appears', async t => {
  const root = makeTempRoot()
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  // The pre-versioning shape: no user_version, collection_items without a
  // foreign key, face_processed keyed by video alone.
  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  const legacy = new Database(path.join(root, 'data', 'videovault.db'))
  legacy.pragma('journal_mode = WAL')
  legacy.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE collection_items (collection_id TEXT NOT NULL, video_id TEXT NOT NULL, position INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (collection_id, video_id));
    CREATE TABLE face_processed (video_id TEXT PRIMARY KEY);
    INSERT INTO settings (key, value) VALUES ('initialized', '1');
    INSERT INTO collections VALUES ('c_keep', 'Keep', 1, 0);
    INSERT INTO collection_items VALUES ('c_keep', 'v_1', 0, 1);
    INSERT INTO collection_items VALUES ('c_gone', 'v_2', 1, 2);
    INSERT INTO face_processed VALUES ('v_legacy');
  `)
  assert.equal(legacy.pragma('user_version', { simple: true }), 0)
  legacy.close()

  server = await startServer(root)
  const state = server.state
  assert.equal(scalar(state, 'PRAGMA user_version', 'user_version'), CURRENT_SCHEMA_VERSION)
  assert.deepEqual(state.select('SELECT collection_id, video_id FROM collection_items ORDER BY video_id'),
    [{ collection_id: 'c_keep', video_id: 'v_1' }],
    'membership whose collection no longer exists is dropped rather than violating the new key')
  assert.deepEqual(state.select('SELECT video_id, engine FROM face_processed'),
    [{ video_id: 'v_legacy', engine: 'faceapi' }],
    'the legacy engine verdict survives the table rebuild')

  const foreignKeys = state.select('PRAGMA foreign_key_list(collection_items)')
  assert.equal(foreignKeys.length, 1)
  assert.equal(foreignKeys[0].table, 'collections')
  assert.equal(foreignKeys[0].on_delete, 'CASCADE')

  // Opening the same file again must not re-run anything.
  const versionBefore = (await server.get('/api/videos')).status
  assert.equal(versionBefore, 200, 'the migrated database still serves the library')
  await server.stop()
  server = await startServer(root)
  assert.equal(scalar(server.state, 'PRAGMA user_version', 'user_version'), CURRENT_SCHEMA_VERSION)
  assert.equal(server.state.select('PRAGMA foreign_key_list(collection_items)').length, 1,
    'the second start must not rebuild the table again')
  assert.equal((await server.get('/api/videos')).status, 200)
})

test('a database from a newer build refuses to start instead of masquerading as corrupt', t => {
  const root = makeTempRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))

  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  const newer = new Database(path.join(root, 'data', 'videovault.db'))
  newer.pragma('journal_mode = WAL')
  newer.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings (key, value) VALUES ('initialized', '1')")
  newer.pragma(`user_version = ${CURRENT_SCHEMA_VERSION + 1}`)
  newer.close()

  assert.throws(() => loadSandbox(root), /newer than this build supports/,
    'a downgraded build must name the version, not recover over it')

  // The generic recovery renames unusable files aside and restores a backup.
  // For a downgrade that is data loss, so the file must be left exactly where
  // it is for the operator's own rollback.
  const dataDir = path.join(root, 'data')
  const names = fs.readdirSync(dataDir)
  assert.ok(names.includes('videovault.db'), `the database must stay in place, found: ${names.join(', ')}`)
  assert.equal(names.some(name => /\.corrupt-|\.pre-restore-/.test(name)), false,
    'a newer database must not be set aside as corrupt')
})
