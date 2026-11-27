import path from 'path'
import Database from 'better-sqlite3'
import type { VideoMeta } from './types'
import { DB_SCHEMA } from './schema'
import { backupDatabaseHandle } from './data-backup'

// Schema versioning and the one-time migrations, moved unchanged from data.ts.
// Every migration receives the database handle as a parameter; none touches
// the live module state, so this module has no runtime dependency on data.ts.
// --- Schema versioning ---
// user_version records which shape the file is in, so a migration is applied
// exactly once and a database written by a newer build is refused instead of
// being silently reinterpreted. Each entry upgrades the version by one; index
// i upgrades from i to i + 1. New schema changes append an entry and bump
// SCHEMA_VERSION — never edit a migration that has already shipped.
const SCHEMA_VERSION = 4
const SCHEMA_MIGRATIONS: Array<(database: Database.Database) => void> = [
  migrateFaceProcessedEngine,
  addCollectionItemsForeignKey,
  addMissingColumns,
  migratePerProfileUserData,
]

// A file written by a newer build is a downgrade, not a corrupt database:
// recovery must not rename it aside or replace it with an older backup. This
// error type exists so initializePersistence can tell the two apart.
export class SchemaVersionError extends Error {}

export function migrateDatabase(database: Database.Database): void {
  const version = database.pragma('user_version', { simple: true }) as number
  if (version > SCHEMA_VERSION) {
    // Rolling back to an older build must not silently drop columns it does
    // not know about; the caller refuses to start instead of recovering.
    throw new SchemaVersionError(`database schema version ${version} is newer than this build supports (${SCHEMA_VERSION})`)
  }
  database.exec(DB_SCHEMA)
  // videos is only ever read whole (WHERE scan_path = ?) and paged in memory, so
  // the ordering index this schema used to create never served a query and only
  // added maintenance to every scan write. Older files still carry it.
  database.exec('DROP INDEX IF EXISTS videos_cursor_idx')
  if (version < SCHEMA_VERSION) {
    // A migration rebuilds tables (rename/copy/drop), so a crash mid-flight
    // has real blast radius even with each step transactional below: keep a
    // plain file copy taken at the pre-upgrade shape. Only databases that
    // actually hold data take the cost — a fresh seed has an empty settings
    // table (DB_SCHEMA above has already created the shape) and skips it.
    // Failure is logged, never fatal: the transactional migrations are the
    // safety net, the backup is the second layer.
    const initialized = database.prepare("SELECT value FROM settings WHERE key = 'initialized'").get()
    if (initialized) {
      try {
        const backup = backupDatabaseHandle(database)
        if (backup) console.log(`[data] pre-migration backup: ${path.basename(backup)}`)
      } catch (err) {
        console.error('[data] pre-migration backup failed:', err instanceof Error ? err.message : err)
      }
    }
  }
  for (let from = version; from < SCHEMA_VERSION; from++) {
    // The migration and its version bump commit together. SQLite user_version
    // lives in the database header and is transactional, so a crash between
    // the two statements would otherwise replay the migration on a restart
    // against a half-applied shape — the exact sequence that used to strand a
    // renamed legacy table beside a freshly schema-built replacement (see
    // migrateFaceProcessedEngine). A nested database.transaction below
    // degrades to a savepoint automatically.
    const step = database.transaction(() => {
      SCHEMA_MIGRATIONS[from](database)
      database.pragma(`user_version = ${from + 1}`)
    })
    step()
  }
}

// CREATE TABLE IF NOT EXISTS in DB_SCHEMA only creates missing tables; it never
// adds a column to a table that already exists. Every schema change that only
// introduced a column was therefore silently skipped on upgraded databases
// while working on fresh ones. This migration derives the declared shape from
// DB_SCHEMA itself, so future column additions are covered without another
// hand-written migration.
function parsedSchemaColumns(): Array<{ table: string; columns: Array<{ name: string; definition: string }> }> {
  const tables: Array<{ table: string; columns: Array<{ name: string; definition: string }> }> = []
  const tableRe = /CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g
  let match: RegExpExecArray | null
  while ((match = tableRe.exec(DB_SCHEMA)) !== null) {
    // Comment lines inside a CREATE body must not swallow the column that
    // follows them when the body is split on commas.
    const body = match[2].replace(/^\s*--.*$/gm, '')
    const parts: string[] = []
    let depth = 0
    let start = 0
    for (let i = 0; i < body.length; i++) {
      const ch = body[i]
      if (ch === '(') depth++
      else if (ch === ')') depth--
      else if (ch === ',' && depth === 0) { parts.push(body.slice(start, i)); start = i + 1 }
    }
    parts.push(body.slice(start))
    const columns: Array<{ name: string; definition: string }> = []
    for (const part of parts) {
      const definition = part.trim()
      // Table-level constraints are not columns.
      if (!definition || /^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(definition)) continue
      const column = /^(\w+)\s+([\s\S]+)$/.exec(definition)
      if (column) columns.push({ name: column[1], definition })
    }
    tables.push({ table: match[1], columns })
  }
  return tables
}

function addMissingColumns(database: Database.Database): void {
  for (const { table, columns } of parsedSchemaColumns()) {
    const existing = new Set(
      (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name),
    )
    for (const column of columns) {
      if (existing.has(column.name)) continue
      // The declared definition is reused verbatim, so the upgraded table and a
      // freshly created one agree on type, default and nullability. A NOT NULL
      // column without a default cannot be added to a populated table; failing
      // loudly is the point — silently skipping it is what this fixes.
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${column.definition}`)
      console.log(`[data] added missing column ${table}.${column.name}`)
    }
  }
}

// collection_items gained a real foreign key in version 2. SQLite cannot add a
// constraint to an existing table, so older files get the table rebuilt: orphan
// membership rows (whose collection is gone) are dropped first, because the
// constraint would refuse them at commit time anyway.
function addCollectionItemsForeignKey(database: Database.Database): void {
  const foreignKeys = database.prepare('PRAGMA foreign_key_list(collection_items)').all()
  if (foreignKeys.length > 0) return
  const write = database.transaction(() => {
    database.prepare('DELETE FROM collection_items WHERE collection_id NOT IN (SELECT id FROM collections)').run()
    database.exec(`CREATE TABLE collection_items_new (
      collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      video_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (collection_id, video_id)
    )`)
    database.exec('INSERT INTO collection_items_new (collection_id, video_id, position, added_at) '
      + 'SELECT collection_id, video_id, position, added_at FROM collection_items')
    database.exec('DROP TABLE collection_items')
    database.exec('ALTER TABLE collection_items_new RENAME TO collection_items')
  })
  write()
}

// face_processed predates multi-engine support: it was keyed by video alone.
// The column projection below (rows carry an engine) is what lets the server
// engine re-process a video the legacy browser engine already covered. Rows
// from the old shape belong to the legacy engine; both shapes coexist through
// a rename-and-copy that keeps every existing "already processed" verdict.
// The engine id the browser's face-api build used before the server engine
// existed. Verdicts loaded from the legacy JSON belong to it: they must never
// be recorded as the current engine, or the server pipeline would skip those
// videos forever (loadAllData only counts rows whose engine matches).
export const LEGACY_FACE_ENGINE_ID = 'faceapi'

function migrateFaceProcessedEngine(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(face_processed)').all() as Array<{ name: string }>
  if (columns.length === 0 || columns.some(column => column.name === 'engine')) {
    absorbFaceProcessedLegacy(db)
    return
  }
  db.exec('ALTER TABLE face_processed RENAME TO face_processed_legacy')
  db.exec(`CREATE TABLE face_processed (
    video_id TEXT NOT NULL,
    engine TEXT NOT NULL,
    PRIMARY KEY (video_id, engine)
  )`)
  db.exec(`INSERT OR IGNORE INTO face_processed (video_id, engine) SELECT video_id, '${LEGACY_FACE_ENGINE_ID}' FROM face_processed_legacy`)
  db.exec('DROP TABLE face_processed_legacy')
}

// Recovery for files interrupted by a pre-transactional build mid-rename: the
// rename had landed, the base schema then recreated an empty face_processed
// with the engine column, and the guard above saw the new shape and returned —
// stranding face_processed_legacy forever while loadAllData saw no processed
// verdicts at all. Absorb whatever the orphan still holds, whatever brought it
// here; runs inside the caller's migration transaction.
function absorbFaceProcessedLegacy(db: Database.Database): void {
  const orphan = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'face_processed_legacy'").get()
  if (!orphan) return
  db.exec(`INSERT OR IGNORE INTO face_processed (video_id, engine) SELECT video_id, '${LEGACY_FACE_ENGINE_ID}' FROM face_processed_legacy`)
  db.exec('DROP TABLE face_processed_legacy')
}

// Household profiles arrived in version 4. Three things move at once, and all
// of them only affect rows written before profiles existed — every such row
// belongs to the default profile:
// 1. watch_state is rebuilt with a (profile_id, video_id) key, exactly like
//    the face_processed engine rebuild: SQLite cannot change a primary key in
//    place, so the table is renamed, recreated from the declared shape and
//    refilled.
// 2. play_events gains profile_id via the generic column migration (the
//    declared DEFAULT 'default' backfills every existing row).
// 3. The user-set slice of video_meta (hand-set ratings and favorites) is
//    split into profile_video_meta rows for the default profile and stripped
//    from the base JSON, so the base only ever carries shared facts from now
//    on. Folder ratings (ratingSource 'folder') stay in the base — every
//    profile falls back to them. Legacy unmarked ratings follow the same
//    provenance rule the one-time rating migration applies: an unmarked 3 was
//    a folder-template artifact and resets to unrated, any other unmarked
//    value could only come from a human and moves into the profile layer.
function migratePerProfileUserData(db: Database.Database): void {
  // The generic column migration (which runs BEFORE this one) may already
  // have added watch_state.profile_id from the declared schema — an old-shape
  // table with a bolted-on column. The reliable old/new discriminator is the
  // primary key layout: the new shape puts profile_id inside the PK, the old
  // shape keeps video_id as the sole key.
  const watchColumns = db.prepare('PRAGMA table_info(watch_state)').all() as Array<{ name: string; pk: number }>
  const hasCompositeKey = watchColumns.some(column => column.name === 'profile_id' && column.pk > 0)
  db.prepare('INSERT OR IGNORE INTO profiles (id, name, pin_hash, position, created_at) '
    + "VALUES ('default', '默认', NULL, 0, ?)").run(Date.now())
  if (hasCompositeKey) return
  db.exec('ALTER TABLE watch_state RENAME TO watch_state_legacy')
  db.exec(`CREATE TABLE watch_state (
    profile_id TEXT NOT NULL DEFAULT 'default',
    video_id TEXT NOT NULL,
    position REAL NOT NULL,
    duration REAL NOT NULL,
    watched INTEGER NOT NULL,
    last_played_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, video_id)
  )`)
  db.exec(`INSERT INTO watch_state (profile_id, video_id, position, duration, watched, last_played_at)
    SELECT 'default', video_id, position, duration, watched, last_played_at FROM watch_state_legacy`)
  db.exec('DROP TABLE watch_state_legacy')
  // The play_events profile_id column is declared in DB_SCHEMA with a backfill
  // default; the generic migration adds it to this (now upgraded) file.
  addMissingColumns(db)
  splitUserMetaIntoProfiles(db)
}

// The rating/favorite split (part 3 above), factored out so the fresh-seed
// path can never run it and the migration stays the only entry point.
function splitUserMetaIntoProfiles(db: Database.Database): void {
  const rows = db.prepare('SELECT video_id, meta FROM video_meta').all() as Array<{ video_id: string; meta: string }>
  const upsertOverride = db.prepare(
    'INSERT INTO profile_video_meta (profile_id, video_id, rating, favorite) VALUES (?, ?, ?, ?) '
    + 'ON CONFLICT(profile_id, video_id) DO UPDATE SET rating = excluded.rating, favorite = excluded.favorite')
  const updateBase = db.prepare('UPDATE video_meta SET meta = ? WHERE video_id = ?')
  let movedRatings = 0
  let movedFavorites = 0
  let resetLegacyThrees = 0
  for (const row of rows) {
    let meta: VideoMeta
    try { meta = JSON.parse(row.meta) as VideoMeta } catch { continue }
    let userRating: number | null = null
    if (meta.ratingSource === 'user') {
      userRating = typeof meta.rating === 'number' ? meta.rating : null
    } else if (meta.ratingSource === undefined) {
      if (meta.rating === 3) {
        // Same verdict as migrateRatingProvenance: an unmarked 3 was written
        // by the folder template, not by a human.
        meta.rating = 0
        resetLegacyThrees++
      } else if (typeof meta.rating === 'number' && meta.rating > 0) {
        userRating = meta.rating
      }
    }
    const favorite = meta.favorite === true ? 1 : null
    if (userRating === null && favorite === null) continue
    if (userRating !== null && userRating > 0) movedRatings++
    if (favorite !== null) movedFavorites++
    upsertOverride.run('default', row.video_id, userRating, favorite)
    delete meta.favorite
    if (userRating !== null || meta.ratingSource === 'user') {
      // The hand-set rating left the base; the folder default (if any) must
      // not be re-hidden by a stale 'user' provenance stamp.
      meta.rating = 0
      delete meta.ratingSource
    }
    updateBase.run(JSON.stringify(meta), row.video_id)
  }
  if (movedRatings || movedFavorites || resetLegacyThrees) {
    console.log(`[data] profile migration: moved ${movedRatings} user rating(s) and ${movedFavorites} favorite(s) `
      + `into the default profile, reset ${resetLegacyThrees} legacy unmarked 3-star(s)`)
  }
}
