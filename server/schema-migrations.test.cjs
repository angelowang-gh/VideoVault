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
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const Database = projectRequire('better-sqlite3')
const compiledServer = require('./server-bundle.cjs')
const sourcePath = path.join(__dirname, 'index.ts')

const CURRENT_SCHEMA_VERSION = 4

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
    process: makeIsolatedProcess( {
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
    CREATE TABLE play_events (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, started_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, last_position REAL NOT NULL);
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

  // CREATE TABLE IF NOT EXISTS alone would leave this table at its legacy shape
  // forever; migration 3 derives the declared columns and fills them in.
  const playEventColumns = state.select('PRAGMA table_info(play_events)').map(column => column.name)
  assert.ok(playEventColumns.includes('seconds_watched'),
    'a column added to an already existing table must be added on upgrade')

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

test('a mid-migration interruption recovers: the stranded legacy table is absorbed', async t => {
  const root = makeTempRoot()
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  // The exact on-disk state a pre-transactional build could leave behind when
  // killed between the face_processed rename and the copy: the renamed legacy
  // table still holds the verdicts, the base schema has already recreated an
  // empty face_processed with the engine column, and user_version is still 0.
  // The old guard saw the engine column and returned, stranding the legacy
  // table (and every verdict in it) forever.
  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  const damaged = new Database(path.join(root, 'data', 'videovault.db'))
  damaged.pragma('journal_mode = WAL')
  damaged.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE collection_items (collection_id TEXT NOT NULL, video_id TEXT NOT NULL, position INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (collection_id, video_id));
    CREATE TABLE face_processed (video_id TEXT NOT NULL, engine TEXT NOT NULL, PRIMARY KEY (video_id, engine));
    CREATE TABLE face_processed_legacy (video_id TEXT PRIMARY KEY);
    INSERT INTO settings (key, value) VALUES ('initialized', '1');
    INSERT INTO face_processed_legacy VALUES ('v_stranded');
  `)
  damaged.close()

  server = await startServer(root)
  const state = server.state
  assert.equal(scalar(state, 'PRAGMA user_version', 'user_version'), CURRENT_SCHEMA_VERSION)
  assert.deepEqual(state.select('SELECT video_id, engine FROM face_processed'),
    [{ video_id: 'v_stranded', engine: 'faceapi' }],
    'the verdicts from the orphaned legacy table must be absorbed, not lost')
  assert.deepEqual(state.select("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'face_processed_legacy'"), [],
    'the legacy table must be gone after the absorb')
  // The pre-migration insurance copy: taken before the upgrade touched anything.
  assert.ok(fs.readdirSync(path.join(root, 'data')).some(name => /^videovault\.db\.bak-/.test(name)),
    'a pre-migration backup must exist for a database that holds data')
})

test('a failing migration rolls back together with its version bump', async t => {
  const root = makeTempRoot()
  let closeRecovered = null
  // The recovered empty database stays open inside the sandbox: close it
  // before the root teardown or Windows keeps the directory locked.
  t.after(() => {
    try { closeRecovered?.() } catch { /* already closed */ }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  const broken = new Database(path.join(root, 'data', 'videovault.db'))
  broken.pragma('journal_mode = WAL')
  // collection_items without added_at makes migration 2's INSERT ... SELECT
  // fail after migration 1 has committed: the perfect probe for whether the
  // version bump lands with its migration (v1 stays) or floats free (v2).
  broken.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE collection_items (collection_id TEXT NOT NULL, video_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (collection_id, video_id));
    CREATE TABLE face_processed (video_id TEXT PRIMARY KEY);
    INSERT INTO settings (key, value) VALUES ('initialized', '1');
    INSERT INTO face_processed VALUES ('v_legacy');
  `)
  broken.close()

  // The failed migration aborts startup; the generic recovery starts from an
  // empty database and renames the unusable file aside.
  const { module } = loadSandbox(root)
  closeRecovered = module.exports.__closeDatabase
  const dataDir = path.join(root, 'data')
  const asideName = fs.readdirSync(dataDir).find(name => /^videovault\.db\.corrupt-/.test(name))
  assert.ok(asideName, 'the unusable database must be set aside, found: ' + fs.readdirSync(dataDir).join(', '))

  // The aside carries the pre-migration WAL content (the committed v1 step);
  // reconstruct the renamed trio under matching names to read it.
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-aside-'))
  t.after(() => fs.rmSync(probeRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const stamp = asideName.slice('videovault.db.corrupt-'.length)
  for (const suffix of ['', '-wal', '-shm']) {
    const source = path.join(dataDir, `videovault.db${suffix}.corrupt-${stamp}`)
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(probeRoot, `probe.db${suffix}`))
  }
  const aside = new Database(path.join(probeRoot, 'probe.db'))
  try {
    assert.equal(aside.pragma('user_version', { simple: true }), 1,
      'migration 1 (and only migration 1) must have committed with its version bump')
    assert.deepEqual(aside.prepare('SELECT video_id, engine FROM face_processed').all(),
      [{ video_id: 'v_legacy', engine: 'faceapi' }],
      'the committed step keeps its data')
    assert.deepEqual(aside.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'collection_items_new'").all(),
      [], 'the failed rebuild must leave no half-created tables behind')
  } finally {
    aside.close()
  }
})

test('the profile migration rebuilds watch_state and splits user ratings', async t => {
  const root = makeTempRoot()
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  // The exact v3 shape: watch_state keyed by video alone, play_events without
  // a profile column, and video_meta rows mixing folder ratings, hand-set
  // ratings and favorites in one JSON blob.
  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  const old = new Database(path.join(root, 'data', 'videovault.db'))
  old.pragma('journal_mode = WAL')
  old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE collection_items (collection_id TEXT NOT NULL, video_id TEXT NOT NULL, position INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (collection_id, video_id));
    CREATE TABLE face_processed (video_id TEXT NOT NULL, engine TEXT NOT NULL, PRIMARY KEY (video_id, engine));
    CREATE TABLE video_meta (video_id TEXT PRIMARY KEY, meta TEXT NOT NULL);
    CREATE TABLE watch_state (video_id TEXT PRIMARY KEY, position REAL NOT NULL, duration REAL NOT NULL, watched INTEGER NOT NULL, last_played_at INTEGER NOT NULL);
    CREATE TABLE play_events (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, started_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, last_position REAL NOT NULL, seconds_watched REAL NOT NULL DEFAULT 0);
    INSERT INTO settings (key, value) VALUES ('initialized', '1');
    INSERT INTO video_meta VALUES ('v_folder', '${JSON.stringify({ rating: 3, ratingSource: 'folder', country: 'Japan', scene: '', person: '' }).replace(/'/g, "''")}');
    INSERT INTO video_meta VALUES ('v_user', '${JSON.stringify({ rating: 4, ratingSource: 'user', favorite: true, country: '', scene: '', person: '' }).replace(/'/g, "''")}');
    INSERT INTO watch_state VALUES ('v_user', 50, 100, 0, 5);
    INSERT INTO play_events (video_id, started_at, last_active_at, last_position, seconds_watched) VALUES ('v_user', 1, 2, 50, 30);
  `)
  old.close()

  server = await startServer(root)
  const state = server.state
  assert.equal(scalar(state, 'PRAGMA user_version', 'user_version'), CURRENT_SCHEMA_VERSION)

  // Watch rows move to the default member under the composite key shape.
  const watchColumns = state.select('PRAGMA table_info(watch_state)').map(column => column.name)
  assert.ok(watchColumns.includes('profile_id'), 'watch_state gains the profile column')
  assert.deepEqual(state.select('SELECT profile_id, video_id, position FROM watch_state'),
    [{ profile_id: 'default', video_id: 'v_user', position: 50 }])

  // The default profile row exists exactly once.
  assert.deepEqual(state.select('SELECT id FROM profiles'), [{ id: 'default' }])

  // The hand-set rating and favorite moved into the member slice; the shared
  // base keeps only the folder rating.
  assert.deepEqual(state.select('SELECT profile_id, video_id, rating, favorite FROM profile_video_meta'),
    [{ profile_id: 'default', video_id: 'v_user', rating: 4, favorite: 1 }])
  const userMeta = JSON.parse(state.select("SELECT meta FROM video_meta WHERE video_id = 'v_user'")[0].meta)
  assert.equal(userMeta.rating, 0, 'the base no longer carries a hand-set rating')
  assert.equal(userMeta.ratingSource, undefined)
  assert.equal(userMeta.favorite, undefined)
  const folderMeta = JSON.parse(state.select("SELECT meta FROM video_meta WHERE video_id = 'v_folder'")[0].meta)
  assert.equal(folderMeta.rating, 3, 'the folder rating stays in the shared base')
  assert.equal(folderMeta.ratingSource, 'folder')

  // The session log gained its profile column with the default backfill.
  assert.deepEqual(state.select('SELECT DISTINCT profile_id FROM play_events'), [{ profile_id: 'default' }])

  // A pre-migration insurance copy exists for a database that holds data.
  assert.ok(fs.readdirSync(path.join(root, 'data')).some(name => /^videovault\.db\.bak-/.test(name)),
    'a pre-migration backup must exist for the upgrade')
})
