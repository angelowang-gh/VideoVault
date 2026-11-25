import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import type { AppData, PlayStats, ProfileVideoMeta, ScanPathDefault, SuppressedFace, VideoInfo, VideoMeta, WatchState } from './types'
import { v4 as uuidv4 } from 'uuid'
import { DATA_DIR, DB_FILE, LEGACY_DATA_FILE, LEGACY_SNAPSHOT_FILE, DEFAULT_COUNTRIES, DEFAULT_SCENES, DEFAULT_PERSONS, THUMB_DIR, METADATA_DIR, FACES_DIR, SHOTS_DIR, REMUX_DIR, HLS_DIR, SUBTITLE_DIR, MODELS_DIR, ensureDataDir } from './paths'
import { FACE_ENGINE_ID } from './face-engine'
import { journalFilePath } from './job-journal'
import { noteVideoMetaChanged, noteFacetsChanged, noteFacesChanged, noteCollectionsChanged, resetLibraryVersions } from './library-version'
import { getPinyinKeys } from '../../src/lib/pinyin'
import { encryptBackupFile, encryptedOutputPath, ENCRYPTED_BACKUP_NAME_RE, isValidPassphrase } from './backup-crypto'
import { runBackupHook } from './backup-hook'


// The default profile id. It is a plain constant (never `p_…`) so it cannot
// collide with a generated id and reads naturally in every debug view.
export const DEFAULT_PROFILE_ID = 'default'

// Composite key format for the per-profile records (watch state, profile
// meta). Profile ids never contain ':' (generated ids are `p_` + hex, the
// default is the literal above), so the first ':' is always the separator.
export function watchKey(profileId: string, videoId: string): string {
  return `${profileId}:${videoId}`
}

export function parseWatchKey(key: string): { profileId: string; videoId: string } | null {
  const sep = key.indexOf(':')
  if (sep <= 0) return null
  const profileId = key.slice(0, sep)
  const videoId = key.slice(sep + 1)
  if (!profileId || !videoId) return null
  return { profileId, videoId }
}

// Per-profile accessors. Every read that used to be `data.watchState[videoId]`
// goes through these so the composite-key format stays an internal detail.
export function getWatchState(data: AppData, profileId: string, videoId: string): WatchState | null {
  return data.watchState[watchKey(profileId, videoId)] ?? null
}

export function getProfileMeta(data: AppData, profileId: string, videoId: string): ProfileVideoMeta | undefined {
  return data.profileVideoMeta[watchKey(profileId, videoId)]
}

// The meta a client sees: the shared base (probe results, folder defaults)
// with the requesting profile's rating/favorite overlaid. An override wins
// even when it "clears" a value — rating 0 from the profile layer hides the
// folder's base rating on purpose.
export function effectiveMeta(base: VideoMeta | undefined, override: ProfileVideoMeta | undefined): VideoMeta {
  const meta = { ...(base ?? defaultMeta) }
  delete meta.favorite
  if (override?.rating !== undefined) {
    meta.rating = override.rating
    if (override.rating > 0) meta.ratingSource = 'user'
    else delete meta.ratingSource
  }
  if (override?.favorite !== undefined) meta.favorite = override.favorite
  return meta
}

function applyDataMigrations(data: AppData): AppData {
  // Migrate old data
  if (!data.videoMeta) data.videoMeta = {}
  if (!data.countries) data.countries = DEFAULT_COUNTRIES
  if (!data.scenes) data.scenes = DEFAULT_SCENES
  if (!data.persons) data.persons = DEFAULT_PERSONS
  if (!data.faceProcessed) data.faceProcessed = {}
  if (!data.faces) data.faces = {}
  if (!data.faceClusters) data.faceClusters = {}
  if (!data.faceSuppressed) data.faceSuppressed = {}
  if (!data.watchState) data.watchState = {}
  if (!data.collections) data.collections = []
  if (!data.scanPathDefaults) data.scanPathDefaults = {}
  if (typeof data.cacheLimitBytes !== 'number') data.cacheLimitBytes = DEFAULT_CACHE_LIMIT_BYTES
  if (typeof data.shotsCacheLimitBytes !== 'number') data.shotsCacheLimitBytes = DEFAULT_SHOTS_CACHE_LIMIT_BYTES
  // DLNA defaults OFF since the 2026-11 hardening round: the protocol cannot
  // authenticate, so open-by-default meant every fresh install announced the
  // whole library to the LAN without asking. Instances that ever wrote the
  // setting keep their choice — only the never-touched default changes.
  if (typeof data.dlnaEnabled !== 'boolean') data.dlnaEnabled = false
  // Profiles arrived after the composite watch keys. A legacy JSON payload
  // (or an old test seed) keys watch rows by the bare video id — those rows
  // belong to the default profile, and that stays true no matter how the
  // profile list itself arrived. Keys that already carry a profile prefix
  // pass through untouched; the default profile row itself is injected only
  // when the payload carries no profile list at all.
  const hasProfileList = Array.isArray(data.profiles)
  if (!hasProfileList) data.profiles = []
  if (!data.profileVideoMeta) data.profileVideoMeta = {}
  for (const [key, watch] of Object.entries(data.watchState)) {
    if (parseWatchKey(key)) continue
    data.watchState[watchKey(DEFAULT_PROFILE_ID, key)] = watch
    delete data.watchState[key]
  }
  if (!hasProfileList) {
    data.profiles = [{ id: DEFAULT_PROFILE_ID, name: '默认', pinHash: null, position: 0, createdAt: Date.now() }]
  }
  return data
}

// Transcode caches (hls + remuxed) may grow to several GB per movie; this cap
// with LRU eviction keeps them bounded. 0 means unlimited. Chapter shots are
// capped by their own DEFAULT_SHOTS_CACHE_LIMIT_BYTES so a growing transcode
// cache can never evict them.
export const DEFAULT_CACHE_LIMIT_BYTES = 20 * 1024 * 1024 * 1024

// Chapter shots are ~1.7 MB per video at full quality (≈14.7 GB for the whole
// library), so they still need a bound — but an independent one: sharing the
// transcode budget evicted 97% of them while hls/remux barely noticed. The
// default headroom covers a fully-shotted mid-size library; 0 means unlimited.
export const DEFAULT_SHOTS_CACHE_LIMIT_BYTES = 4 * 1024 * 1024 * 1024

// Auto thumbnails are ~20 KB per video (≈170 MB for the whole library) and are
// outside the byte-limit tiers: evicting them by size would cost an ffmpeg
// pass on every card browse. Orphans (videos that left the library, faces that
// no longer exist) are removed by the cache-eviction pass instead, so deleting
// videos or removing a scan path does not leave jpgs behind forever.

// A truncated file can still parse as JSON (e.g. `null`), so require a known
// top-level section before trusting a parsed payload.
function looksLikeAppData(data: unknown): data is AppData {
  return !!data && typeof data === 'object' &&
    (Array.isArray((data as AppData).tags) ||
      !!(data as AppData).videoMeta ||
      !!(data as AppData).watchState)
}
// --- SQLite persistence ---

// The whole AppData lives in one WAL-mode database. Every section is loaded
// into an in-memory object at startup and stays authoritative there — reads
// never touch disk. Mutations go through the persist* helpers below, which
// write exactly the affected rows inside a transaction, so a 5-second progress
// report costs one upsert instead of rewriting the whole library.
const DB_BACKUP_KEEP = 3
const DB_BACKUP_WEEKLY_TIER_MS = 7 * 24 * 60 * 60 * 1000
const DB_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const DB_BACKUP_CHECK_INTERVAL_MS = 10 * 60 * 1000

// Operators can widen or shrink the rolling window without a UI round-trip.
// Out-of-range values fall back to the default instead of silently keeping one
// backup forever.
function backupKeepCount(): number {
  const raw = Number(process.env.VIDEOVAULT_BACKUP_KEEP)
  return Number.isInteger(raw) && raw >= 1 && raw <= 30 ? raw : DB_BACKUP_KEEP
}

let db: Database.Database
let data: AppData
let lastBackupCheckAt = 0
// Declared up here, not next to collectCacheStats: the pre-migration backup
// runs during module evaluation (openDatabase → migrateDatabase), and a `let`
// further down the file is still in its temporal dead zone at that point.
let cacheStatsMemo: { stats: Record<string, { files: number; bytes: number }>; at: number } | null = null

const DB_SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_tags (
  video_id TEXT PRIMARY KEY,
  tags TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_meta (
  video_id TEXT PRIMARY KEY,
  meta TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS face_processed (
  video_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  PRIMARY KEY (video_id, engine)
);
CREATE TABLE IF NOT EXISTS face_suppressed (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS faces (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  cluster_id TEXT NOT NULL,
  data TEXT NOT NULL
);
-- faces is the largest table (one row per detected face, 128-dim descriptors
-- in data). Video purge, rename-follow, backup erasure and cluster queries all
-- filter by video_id or cluster_id; without these they full-scan every row.
CREATE INDEX IF NOT EXISTS faces_video_idx ON faces (video_id);
CREATE INDEX IF NOT EXISTS faces_cluster_idx ON faces (cluster_id);
CREATE TABLE IF NOT EXISTS face_clusters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS face_merge_history (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS face_merge_history_created_idx ON face_merge_history (created_at DESC);
CREATE TABLE IF NOT EXISTS watch_state (
  profile_id TEXT NOT NULL DEFAULT 'default',
  video_id TEXT NOT NULL,
  position REAL NOT NULL,
  duration REAL NOT NULL,
  watched INTEGER NOT NULL,
  last_played_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, video_id)
);
CREATE TABLE IF NOT EXISTS play_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL,
  profile_id TEXT NOT NULL DEFAULT 'default',
  started_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  last_position REAL NOT NULL,
  seconds_watched REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS play_events_session_idx ON play_events (video_id, started_at);
-- The stats view filters by started_at alone; the session index cannot serve
-- that range because video_id is its leading column.
CREATE INDEX IF NOT EXISTS play_events_started_at_idx ON play_events (started_at);
CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_items (
  -- Collection membership is the one relation with its parent row living in
  -- the same database and never being rewritten by a library rescan, so it is
  -- the one place a real foreign key is both safe and useful. Video-scoped
  -- tables deliberately stay FK-free: the videos table is a scan snapshot that
  -- is deleted and rebuilt wholesale, and cascading from it would wipe faces
  -- and metadata on every rescan.
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (collection_id, video_id)
);
CREATE TABLE IF NOT EXISTS recently_deleted (
  video_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL,
  meta TEXT,
  tag_ids TEXT NOT NULL,
  watch TEXT,
  profile_meta TEXT,
  collection_ids TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS library_snapshot (
  video_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS videos (
  scan_path TEXT NOT NULL,
  video_id TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  last_modified REAL NOT NULL,
  extension TEXT NOT NULL,
  PRIMARY KEY (scan_path, video_id)
);
-- One row per scanned path: its existence distinguishes "snapshotted but
-- empty folder" (serve []) from "never scanned" (fall back to a real walk).
CREATE TABLE IF NOT EXISTS scan_path_state (
  scan_path TEXT PRIMARY KEY,
  scanned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS duplicate_hashes (
  stat_key TEXT PRIMARY KEY,
  sample TEXT,
  full TEXT,
  updated_at INTEGER NOT NULL
);
-- Saved searches ("smart collections"): the criteria are the same URL query
-- parameters /api/videos accepts, stored verbatim. Membership is dynamic —
-- never materialized — so a saved filter always reflects the current library.
CREATE TABLE IF NOT EXISTS saved_filters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  criteria TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pin_hash TEXT,
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS profiles_position_idx ON profiles (position);
-- The per-profile rating/favorite slice. The base video_meta row keeps the
-- shared facts (probe results, folder defaults); a row here wins whenever it
-- exists. NULL rating means "cleared by this profile" and is distinct from
-- an absent row (no override at all).
CREATE TABLE IF NOT EXISTS profile_video_meta (
  profile_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  rating INTEGER,
  favorite INTEGER,
  PRIMARY KEY (profile_id, video_id)
);
`

function openDatabase(): Database.Database {
  const opened = new Database(DB_FILE)
  opened.pragma('journal_mode = WAL')
  // NORMAL under WAL keeps durability across application crashes while
  // avoiding an fsync per progress report; a power loss may lose only the
  // last transactions, never corrupt the database.
  opened.pragma('synchronous = NORMAL')
  // Without this, a second writer (an external sqlite tool, a second server
  // instance) makes the first competing statement fail instantly with
  // SQLITE_BUSY. Waiting briefly is always better than a spurious write error.
  opened.pragma('busy_timeout = 5000')
  // Migrations rebuild tables (drop + rename), which must not run under FK
  // enforcement; the connection turns enforcement on right afterwards.
  opened.pragma('foreign_keys = OFF')
  try {
    migrateDatabase(opened)
  } catch (err) {
    // A refused (newer-version) database must not leave its handle open: the
    // caller reports the error and the file has to stay deletable/movable.
    opened.close()
    throw err
  }
  opened.pragma('foreign_keys = ON')
  return opened
}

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
class SchemaVersionError extends Error {}

function migrateDatabase(database: Database.Database): void {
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
const LEGACY_FACE_ENGINE_ID = 'faceapi'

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

function readSettingsList(key: string, fallback: string[]): string[] {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  if (!row) return fallback
  try {
    const parsed = JSON.parse(row.value)
    return Array.isArray(parsed) ? parsed.map(String) : fallback
  } catch {
    return fallback
  }
}

// Single-value settings (encoder choice, quality) read straight from the
// settings table; lists keep their own helper above.
function readSettingScalar<T>(key: string, fallback: T): T {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    if (!row) return fallback
    const parsed = JSON.parse(row.value)
    return parsed === undefined || parsed === null ? fallback : parsed as T
  } catch {
    return fallback
  }
}

function loadAllData(): AppData {
  const videoMeta: AppData['videoMeta'] = {}
  for (const row of db.prepare('SELECT video_id, meta FROM video_meta').all() as Array<{ video_id: string; meta: string }>) {
    try {
      // Parse keeps the stored key order; defaults are appended only when a
      // legacy row lacks them, so a reload never reorders keys.
      const entry = JSON.parse(row.meta) as VideoMeta
      if (typeof entry.rating !== 'number') entry.rating = 0
      if (entry.country === undefined) entry.country = ''
      if (entry.scene === undefined) entry.scene = ''
      if (entry.person === undefined) entry.person = ''
      videoMeta[row.video_id] = entry
    } catch { /* skip a corrupt row */ }
  }
  const videoTags: AppData['videoTags'] = {}
  for (const row of db.prepare('SELECT video_id, tags FROM video_tags').all() as Array<{ video_id: string; tags: string }>) {
    try { videoTags[row.video_id] = JSON.parse(row.tags) } catch { /* skip a corrupt row */ }
  }
  const faceProcessed: AppData['faceProcessed'] = {}
  // Only rows for the current engine count as "already processed": a legacy
  // engine's verdict never blocks the server engine from analyzing a video.
  for (const row of db.prepare('SELECT video_id FROM face_processed WHERE engine = ?').all(FACE_ENGINE_ID) as Array<{ video_id: string }>) {
    faceProcessed[row.video_id] = true
  }
  const faceSuppressed: AppData['faceSuppressed'] = {}
  for (const row of db.prepare('SELECT id, data FROM face_suppressed').all() as Array<{ id: string; data: string }>) {
    try {
      const suppressed = JSON.parse(row.data) as SuppressedFace
      if (suppressed && typeof suppressed.id === 'string') faceSuppressed[suppressed.id] = suppressed
    } catch { /* skip a corrupt row */ }
  }
  const faces: AppData['faces'] = {}
  for (const row of db.prepare('SELECT video_id, data FROM faces').all() as Array<{ video_id: string; data: string }>) {
    try {
      const face = JSON.parse(row.data)
      if (face && typeof face.id === 'string') {
        // Older builds moved a video by updating only this column; the JSON
        // blob kept the stale videoId and a restart severed the association.
        // Every write path sets column and JSON together from live memory, so
        // a divergence can only come from that bug and the column wins.
        if (face.videoId !== row.video_id) face.videoId = row.video_id
        faces[face.id] = face
      }
    } catch { /* skip a corrupt row */ }
  }
  const faceClusters: AppData['faceClusters'] = {}
  for (const row of db.prepare('SELECT data FROM face_clusters').all() as Array<{ data: string }>) {
    try {
      const cluster = JSON.parse(row.data)
      if (cluster && typeof cluster.id === 'string') faceClusters[cluster.id] = cluster
    } catch { /* skip a corrupt row */ }
  }
  const watchState: AppData['watchState'] = {}
  for (const row of db.prepare('SELECT profile_id, video_id, position, duration, watched, last_played_at FROM watch_state').all() as Array<{ profile_id: string; video_id: string; position: number; duration: number; watched: number; last_played_at: number }>) {
    watchState[watchKey(row.profile_id, row.video_id)] = { position: row.position, duration: row.duration, watched: row.watched !== 0, lastPlayedAt: row.last_played_at }
  }
  const profiles: AppData['profiles'] = (db.prepare('SELECT id, name, pin_hash, position, created_at FROM profiles ORDER BY position, rowid').all() as Array<{ id: string; name: string; pin_hash: string | null; position: number; created_at: number }>)
    .map(row => ({ id: row.id, name: row.name, pinHash: row.pin_hash, position: row.position, createdAt: row.created_at }))
  const profileVideoMeta: AppData['profileVideoMeta'] = {}
  for (const row of db.prepare('SELECT profile_id, video_id, rating, favorite FROM profile_video_meta').all() as Array<{ profile_id: string; video_id: string; rating: number | null; favorite: number | null }>) {
    const override: ProfileVideoMeta = {}
    if (row.rating !== null) override.rating = row.rating
    if (row.favorite !== null) override.favorite = row.favorite !== 0
    if (Object.keys(override).length > 0) profileVideoMeta[watchKey(row.profile_id, row.video_id)] = override
  }
  const collections: AppData['collections'] = []
  const itemStmt = db.prepare('SELECT video_id, added_at FROM collection_items WHERE collection_id = ? ORDER BY position')
  for (const row of db.prepare('SELECT id, name, created_at FROM collections ORDER BY position, rowid').all() as Array<{ id: string; name: string; created_at: number }>) {
    const items = (itemStmt.all(row.id) as Array<{ video_id: string; added_at: number }>)
      .map(item => ({ videoId: item.video_id, addedAt: item.added_at }))
    collections.push({ id: row.id, name: row.name, createdAt: row.created_at, items })
  }
  return applyDataMigrations({
    // Rows are rebuilt explicitly: better-sqlite3 returns objects whose
    // prototypes belong to the module's own realm, which would leak into the
    // API responses.
    tags: (db.prepare('SELECT id, name, color FROM tags ORDER BY rowid').all() as Array<{ id: string; name: string; color: string }>)
      .map(row => ({ id: row.id, name: row.name, color: row.color })),
    videoTags,
    videoMeta,
    countries: readSettingsList('countries', DEFAULT_COUNTRIES),
    scenes: readSettingsList('scenes', DEFAULT_SCENES),
    persons: readSettingsList('persons', DEFAULT_PERSONS),
    scanPaths: readSettingsList('scanPaths', []),
    scanPathDefaults: readSettingScalar<Record<string, ScanPathDefault>>('scanPathDefaults', {}),
    convertEncoder: readSettingScalar('convertEncoder', 'auto'),
    convertQuality: readSettingScalar('convertQuality', 19),
    // Software live transcodes encode a single rung by default: one realtime
    // libx264 encode is what a low-power NAS can actually sustain. The
    // ladder budget itself lives in core/transcode-plan.ts (this module may
    // not import it: transcode-plan pulls in media, which pulls in data).
    convertSoftwareRungs: readSettingScalar('convertSoftwareRungs', 1),
    cacheLimitBytes: readSettingScalar('cacheLimitBytes', DEFAULT_CACHE_LIMIT_BYTES),
    shotsCacheLimitBytes: readSettingScalar('shotsCacheLimitBytes', DEFAULT_SHOTS_CACHE_LIMIT_BYTES),
    dlnaEnabled: readSettingScalar('dlnaEnabled', false),
    faceProcessed,
    faces,
    faceClusters,
    faceSuppressed,
    watchState,
    profiles,
    profileVideoMeta,
    collections,
  })
}

// --- Scan snapshots ---
// Persisted scan results let a restarted server answer the first library
// request from the database instead of walking every folder synchronously;
// the watcher plus the background revalidation still own freshness.
export interface ScanSnapshotEntry {
  id: string
  name: string
  path: string
  size: number
  extension: string
  lastModified: number
}

export function persistScanSnapshot(scanPath: string, entries: ScanSnapshotEntry[]): void {
  guardedPersist(() => {
    db.transaction(() => {
      // Diff against the stored rows instead of rewriting the whole segment: a
      // ten-thousand-file library where one file was renamed used to DELETE and
      // re-INSERT every row on every scan completion, synchronously on the
      // persisting request. Removed rows go, changed rows are rewritten, and
      // untouched rows — the overwhelming majority — are not touched at all.
      const rows = db.prepare('SELECT video_id AS id, name, path, size, last_modified AS lastModified, extension FROM videos WHERE scan_path = ?').all(scanPath) as ScanSnapshotEntry[]
      const incoming = new Map(entries.map(entry => [entry.id, entry]))
      const remove = db.prepare('DELETE FROM videos WHERE scan_path = ? AND video_id = ?')
      const upsert = db.prepare('INSERT OR REPLACE INTO videos (scan_path, video_id, name, path, size, last_modified, extension) VALUES (?, ?, ?, ?, ?, ?, ?)')
      for (const row of rows) {
        const next = incoming.get(row.id)
        if (!next) {
          remove.run(scanPath, row.id)
          incoming.delete(row.id)
          continue
        }
        if (row.name !== next.name || row.path !== next.path || row.size !== next.size
          || row.lastModified !== next.lastModified || row.extension !== next.extension) {
          upsert.run(scanPath, row.id, next.name, next.path, next.size, next.lastModified, next.extension)
        }
        incoming.delete(row.id)
      }
      for (const [id, entry] of incoming) {
        upsert.run(scanPath, id, entry.name, entry.path, entry.size, entry.lastModified, entry.extension)
      }
      db.prepare('INSERT INTO scan_path_state (scan_path, scanned_at) VALUES (?, ?) '
        + 'ON CONFLICT(scan_path) DO UPDATE SET scanned_at = excluded.scanned_at').run(scanPath, Date.now())
    })()
  })
  // Added, renamed and removed rows all change the searchable names. The
  // reconciliation runs in the background and writes only the documents whose
  // body actually differs.
  scheduleSearchFtsSync()
}

// null means the path was never snapshotted (first run): callers must fall
// back to a real scan. A snapshotted empty folder returns [] and still counts.
export function loadScanSnapshot(scanPath: string): ScanSnapshotEntry[] | null {
  const state = db.prepare('SELECT 1 AS ok FROM scan_path_state WHERE scan_path = ?').get(scanPath)
  if (!state) return null
  const rows = db.prepare('SELECT video_id AS id, name, path, size, last_modified AS lastModified, extension FROM videos WHERE scan_path = ?').all(scanPath) as ScanSnapshotEntry[]
  return rows
}

// Rows of removed scan paths would otherwise linger and resurrect on a later
// add of a path whose name happened to match.
export function purgeScanSnapshot(scanPath: string): void {
  db.prepare('DELETE FROM videos WHERE scan_path = ?').run(scanPath)
  db.prepare('DELETE FROM scan_path_state WHERE scan_path = ?').run(scanPath)
}

export function purgeScanSnapshotsExcept(scanPaths: string[]): void {
  if (scanPaths.length === 0) {
    db.prepare('DELETE FROM videos').run()
    db.prepare('DELETE FROM scan_path_state').run()
    return
  }
  const placeholders = scanPaths.map(() => '?').join(',')
  db.prepare(`DELETE FROM videos WHERE scan_path NOT IN (${placeholders})`).run(...scanPaths)
  db.prepare(`DELETE FROM scan_path_state WHERE scan_path NOT IN (${placeholders})`).run(...scanPaths)
}

// Backups copy the database file after a checkpoint so the snapshot is always
// self-contained; WAL recovery data never matters for a backup.
// The manifest sits beside the database backup and records what derived-cache
// directories existed when the backup was taken, so a restored backup can be
// compared against the surviving caches ("rebuild" covers what went missing).
// Scope: a backup is the database file plus that census manifest — thumbnails,
// faces, remuxed media, the HLS cache and the model files live outside it and
// are treated as rebuildable. A disaster-recovery copy of a whole installation
// still means mirroring the entire data/ directory externally.
let lastBackupAt = 0
let lastBackupVerifiedAt = 0

// A database file may only replace the live one after it has been proven to
// open and pass quick_check. Anything less can publish a truncated copy that
// looks perfectly installed to an existsSync check.
function verifyDatabaseFile(filePath: string, options: { discardSidecars?: boolean } = {}): void {
  const { discardSidecars = true } = options
  const probe = new Database(filePath, { readonly: true })
  try {
    const check = probe.pragma('quick_check', { simple: true })
    if (check !== 'ok') throw new Error(`integrity check failed: ${String(check)}`)
  } finally {
    probe.close()
    // A read-only connection cannot unlink its -wal/-shm sidecars on close;
    // a verified staging file must stay exactly one self-contained file. The
    // live database is the exception: its -wal may still hold committed rows.
    if (discardSidecars) {
      try { fs.unlinkSync(`${filePath}-wal`) } catch { /* not created */ }
      try { fs.unlinkSync(`${filePath}-shm`) } catch { /* not created */ }
    }
  }
}

function backupDatabaseHandle(handle: Database.Database): string | null {
  if (!fs.existsSync(DB_FILE)) return null
  ensureDataDir()
  // The output directory is the operator's choice (another drive, a UNC
  // share); it degrades to data/ when unusable, see resolveDbBackupDir.
  const backupDir = ensureBackupOutputDir()
  handle.pragma('wal_checkpoint(TRUNCATE)')
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  let backupPath = path.join(backupDir, `${path.basename(DB_FILE)}.bak-${stamp}`)
  // Same-second collision (a forced second backup): disambiguate with a
  // millisecond suffix instead of overwriting a backup that may itself be the
  // newest recoverable copy. backupStampMs ignores the suffix.
  if (fs.existsSync(backupPath)) backupPath += `-${String(Date.now() % 1000).padStart(3, '0')}`
  // Copy under a unique staging name, fsync it, verify it opens and passes
  // quick_check, then rename into place. Nothing may overwrite an existing
  // backup non-atomically: renameSync can fail even with a fresh destination
  // name (Windows EPERM/EBUSY from antivirus or an open handle), and the
  // copy-overwrite fallback this used to fall back to could truncate the one
  // file known to be good. A failed publish abandons this attempt — the next
  // persist-triggered snapshot retries with a fresh stamp.
  const stagedPath = `${backupPath}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.copyFileSync(DB_FILE, stagedPath)
    const fd = fs.openSync(stagedPath, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    // The copy carries no -wal sidecar of its own (the checkpoint above
    // emptied it), so the probe opens the file exactly as a future restore
    // would.
    verifyDatabaseFile(stagedPath)
    fs.renameSync(stagedPath, backupPath)
    lastBackupAt = Date.now()
    lastBackupVerifiedAt = lastBackupAt
  } catch (err) {
    console.error('[backup] backup aborted, existing backups untouched:',
      err instanceof Error ? err.message : err)
    try { fs.unlinkSync(stagedPath) } catch { /* best effort */ }
    return null
  }
  try {
    const manifest = { createdAt: Date.now(), caches: collectCacheStats() }
    fs.writeFileSync(`${backupPath}.manifest.json`, JSON.stringify(manifest, null, 2))
  } catch (err) {
    // A missing manifest must not fail the backup itself.
    console.error('[backup] manifest write failed:', err)
  }
  copyJobJournalSidecar(backupPath)
  pruneDbBackups()
  // Offsite copy / model backup, if the operator configured one. Runs after the
  // snapshot is durable and pruned, so the hook sees exactly what recovery does.
  runBackupHook(backupPath, process.env, message => console.error(`[backup] ${message}`))
  return backupPath
}

// Interrupted-job state lives outside the database, so a disaster recovery that
// only restores the .db loses "this copy was half-finished" and the startup
// resume has nothing to replay. The sidecar travels with the snapshot; a
// backup taken while no job was running simply removes a stale sidecar.
function copyJobJournalSidecar(backupPath: string): void {
  const sidecar = `${backupPath}.job-journal.json`
  try {
    if (fs.existsSync(journalFilePath())) fs.copyFileSync(journalFilePath(), sidecar)
    else fs.rmSync(sidecar, { force: true })
  } catch (err) {
    console.error('[backup] job journal sidecar write failed:', err)
  }
}

function restoreJobJournalSidecar(backupPath: string): void {
  const sidecar = `${backupPath}.job-journal.json`
  try {
    if (fs.existsSync(sidecar)) fs.copyFileSync(sidecar, journalFilePath())
    // A backup without a journal means nothing was interrupted at snapshot
    // time; the live journal now describes work against the replaced library.
    else fs.rmSync(journalFilePath(), { force: true })
  } catch (err) {
    console.error('[data] job journal could not be restored:', err)
  }
}

function backupDatabaseFile(): string | null {
  return backupDatabaseHandle(db)
}

// The automatic snapshot runs on a schedule nobody asked for, so it must not
// occupy the event loop while it copies a multi-hundred-megabyte database.
// Same sequence and safety invariants as the synchronous version, but the copy,
// fsync and publish are asynchronous. The checkpoint stays synchronous (the
// periodic PASSIVE checkpoint keeps its WAL small), and quick_check reads only
// the staged file — tens of milliseconds on a home-size database instead of the
// whole pipeline stalling a user request.
let autoBackupInFlight = false
async function backupDatabaseFileAsync(): Promise<string | null> {
  if (autoBackupInFlight) return null
  if (!fs.existsSync(DB_FILE)) return null
  autoBackupInFlight = true
  try {
    ensureDataDir()
    // Same output-directory resolution as the synchronous writer above.
    const backupDir = ensureBackupOutputDir()
    db.pragma('wal_checkpoint(TRUNCATE)')
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    let backupPath = path.join(backupDir, `${path.basename(DB_FILE)}.bak-${stamp}`)
    if (fs.existsSync(backupPath)) backupPath += `-${String(Date.now() % 1000).padStart(3, '0')}`
    const stagedPath = `${backupPath}.tmp-${process.pid}-${Date.now().toString(36)}`
    try {
      await fs.promises.copyFile(DB_FILE, stagedPath)
      const handle = await fs.promises.open(stagedPath, 'r+')
      try { await handle.sync() } finally { await handle.close() }
      verifyDatabaseFile(stagedPath)
      await fs.promises.rename(stagedPath, backupPath)
      lastBackupAt = Date.now()
      lastBackupVerifiedAt = lastBackupAt
    } catch (err) {
      console.error('[backup] backup aborted, existing backups untouched:',
        err instanceof Error ? err.message : err)
      try { await fs.promises.unlink(stagedPath) } catch { /* best effort */ }
      return null
    }
    try {
      const manifest = { createdAt: Date.now(), caches: collectCacheStats() }
      await fs.promises.writeFile(`${backupPath}.manifest.json`, JSON.stringify(manifest, null, 2))
    } catch (err) {
      console.error('[backup] manifest write failed:', err)
    }
    copyJobJournalSidecar(backupPath)
    pruneDbBackups()
    maybeEncryptAutomaticBackup(backupPath)
    runBackupHook(backupPath, process.env, message => console.error(`[backup] ${message}`))
    return backupPath
  } finally {
    autoBackupInFlight = false
  }
}

// Observability for "is my insurance current": the times are wall-clock
// timestamps of the last published backup and of its quick_check verification.
// Both are 0 until the first backup of this process — /api/health surfaces
// them so an operator can notice a backup pipeline that silently stopped.
function getBackupHealth(): { lastBackupAt: number; lastBackupVerifiedAt: number } {
  return { lastBackupAt, lastBackupVerifiedAt }
}

// Startup sweep for files a hard kill leaves behind. Staging copies and staged
// restores only matter while their operation is in flight (older than a day,
// nobody is mid-copy); .pre-restore and .corrupt asides are deliberate salvage
// evidence and get a longer grace before the space is reclaimed. None of these
// names match the list/restore/prune filters, so leftovers are otherwise
// invisible clutter next to the live backups forever.
const BACKUP_ARTIFACT_SWEEPS: Array<[RegExp, number]> = [
  [/^videovault\.db\.bak-.*\.tmp/, 24 * 60 * 60 * 1000],
  [/\.staged-restore$/, 24 * 60 * 60 * 1000],
  [/^videovault\.db(?:-wal|-shm)?\.installing-\d{4}-/, 24 * 60 * 60 * 1000],
  [/^videovault\.db(?:-wal|-shm)?\.pre-restore-\d{4}-/, 7 * 24 * 60 * 60 * 1000],
  [/^videovault\.db(?:-wal|-shm)?\.corrupt-\d{4}-/, 14 * 24 * 60 * 60 * 1000],
]

// A restore renames the live database aside, copies the staged bytes into
// place and only then reopens. A hard kill (taskkill /F, power loss) between
// those steps leaves DB_FILE absent while the real data sits in the
// `.pre-restore-*` asides — and the normal startup path would seed an empty
// database, looking exactly like total data loss. This runs BEFORE the artifact
// sweep so a fresh aside is never mistaken for old clutter.
function recoverInterruptedDatabaseRestore(): string | null {
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(DATA_DIR, { withFileTypes: true })
  } catch {
    return null
  }
  const base = path.basename(DB_FILE)
  const STAMP = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

  // Groups of <db>.pre-restore-<stamp> plus its -wal/-shm siblings.
  const groups = new Map<string, Array<{ suffix: '' | '-wal' | '-shm'; name: string }>>()
  let newestStaged: { name: string; mtimeMs: number } | null = null
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (entry.name.startsWith(`${base}.bak-`) && entry.name.endsWith('.staged-restore')) {
      try {
        const mtimeMs = fs.statSync(path.join(DATA_DIR, entry.name)).mtimeMs
        if (!newestStaged || mtimeMs > newestStaged.mtimeMs) newestStaged = { name: entry.name, mtimeMs }
      } catch { /* vanished */ }
      continue
    }
    for (const suffix of ['', '-wal', '-shm'] as const) {
      const prefix = `${base}${suffix}.pre-restore-`
      if (!entry.name.startsWith(prefix)) continue
      const stamp = entry.name.slice(prefix.length)
      if (!STAMP.test(stamp)) continue
      const files = groups.get(stamp) ?? []
      files.push({ suffix, name: entry.name })
      groups.set(stamp, files)
      break
    }
  }

  // A healthy database beside leftover asides is the normal post-restore state,
  // so only a restore's own artifacts are worth a second look.
  if (fs.existsSync(DB_FILE)) {
    if (groups.size === 0 && !newestStaged) return null
    // Older builds copied the staged bytes straight onto DB_FILE, so a kill
    // mid-copy left a truncated file that existsSync reports as a finished
    // install while the complete bytes sit in the aside. Verify before trusting
    // it; the rejected file is kept as .corrupt-* rather than deleted.
    try {
      verifyDatabaseFile(DB_FILE, { discardSidecars: false })
      return null
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // A lock held by another process is not corruption; leave the file for
      // openAndLoadDatabase to judge instead of replacing it with an old aside.
      if (/busy|locked/i.test(message)) return null
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
      for (const suffix of ['', '-wal', '-shm'] as const) {
        try { fs.renameSync(DB_FILE + suffix, `${DB_FILE}${suffix}.corrupt-${stamp}`) } catch { /* absent */ }
      }
      console.error(`[data] the live database failed its integrity check — kept as .corrupt-${stamp},`
        + ' recovering from the restore artifacts:', message)
    }
  }

  // The newest aside group is the interrupted restore's previous state.
  const newestGroup = [...groups.entries()]
    .filter(([, files]) => files.some(file => file.suffix === ''))
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))[0]
  if (newestGroup) {
    const [stamp, files] = newestGroup
    for (const file of files) {
      try {
        fs.renameSync(path.join(DATA_DIR, file.name), DB_FILE + file.suffix)
      } catch (err) {
        console.error(`[data] could not recover ${file.name}:`, err instanceof Error ? err.message : err)
      }
    }
    if (fs.existsSync(DB_FILE)) {
      console.error(`[data] a database restore was interrupted — put the previous database back (${stamp})`)
      return stamp
    }
  }

  // No aside: the restore died after removing the live files but before (or
  // while) installing the staged bytes. The staged copy is the same bytes the
  // restore was about to publish, so verify it and rename it into place.
  if (newestStaged) {
    const stagedFull = path.join(DATA_DIR, newestStaged.name)
    try {
      verifyDatabaseFile(stagedFull)
      fs.renameSync(stagedFull, DB_FILE)
      console.error(`[data] a database restore was interrupted — completed it from ${newestStaged.name}`)
      return newestStaged.name
    } catch (err) {
      console.error('[data] could not finish an interrupted restore from the staged copy:',
        err instanceof Error ? err.message : err)
    }
  }
  return null
}

function cleanupStaleBackupArtifacts(): void {
  const now = Date.now()
  // Staging copies land next to their backup, so both the default data/
  // directory and the configured output directory need the sweep.
  const configured = resolveDbBackupDir()
  const dirs = configured === DATA_DIR ? [DATA_DIR] : [DATA_DIR, configured]
  for (const dir of dirs) {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch { /* the directory is about to be created anyway */ }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ageLimit = BACKUP_ARTIFACT_SWEEPS.find(([pattern]) => pattern.test(entry.name))?.[1]
      if (ageLimit === undefined) continue
      const fullPath = path.join(dir, entry.name)
      try {
        if (now - fs.statSync(fullPath).mtimeMs < ageLimit) continue
        fs.unlinkSync(fullPath)
        console.log(`[data] removed stale backup artifact ${entry.name}`)
      } catch { /* best effort — the next startup retries */ }
    }
  }
}

function backupStampMs(name: string): number {
  const match = /^videovault\.db\.bak-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})/.exec(name)
  if (!match) return 0
  const [, y, mo, d, h, mi, s] = match.map(Number)
  // The stamp is written with toISOString(), i.e. UTC. Parsing its fields as
  // local time shifted every timestamp by the machine's offset (8 hours in
  // UTC+8): the settings list showed the wrong creation time and the 7-day
  // retention tier aged a backup up to a day early. Date.UTC is offset-blind.
  // A same-second backup carries a millisecond suffix, which is ignored here.
  return Date.UTC(y, mo - 1, d, h, mi, s)
}

// Retention: the newest DB_BACKUP_KEEP dailies always stay, plus the newest
// backup at least a week old as the weekly tier — damage discovered days
// later (a bad import, an accidental bulk edit) still has an older copy to
// restore from. Everything older goes, manifest included.
function pruneDbBackups(): void {
  // Ascending by name = ascending by time; each backup deletes in the
  // directory it actually lives in (the configured output dir or legacy data/).
  const backups = listDbBackupLocations()
  const now = Date.now()
  const keepCount = backupKeepCount()
  const keep = new Set<string>()
  let weeklyKept = false
  for (let i = backups.length - 1; i >= 0; i--) {
    const { name, dir } = backups[i]
    if (keep.size < keepCount) { keep.add(name); continue }
    if (!weeklyKept && now - backupStampMs(name) >= DB_BACKUP_WEEKLY_TIER_MS) {
      keep.add(name)
      weeklyKept = true
      continue
    }
    try { fs.unlinkSync(path.join(dir, name)) } catch { /* already gone */ }
    try { fs.unlinkSync(path.join(dir, `${name}.manifest.json`)) } catch { /* already gone */ }
    try { fs.unlinkSync(path.join(dir, `${name}.job-journal.json`)) } catch { /* already gone */ }
  }
}

// Automatic encrypted twins are opt-in (VIDEOVAULT_BACKUP_ENCRYPT=1 plus a
// passphrase in the environment). The plaintext snapshot stays in place so an
// unattended restore keeps working; the twin is for carrying off-site, and it
// rolls over with the same retention count instead of accumulating forever.
function pruneEncryptedBackups(dir: string): void {
  try {
    const names = fs.readdirSync(dir).filter(name => ENCRYPTED_BACKUP_NAME_RE.test(name)).sort()
    const excess = names.length - backupKeepCount()
    for (const name of names.slice(0, Math.max(0, excess))) {
      try { fs.unlinkSync(path.join(dir, name)) } catch { /* already gone */ }
    }
  } catch { /* unreadable directory: the plaintext snapshot still succeeded */ }
}

function maybeEncryptAutomaticBackup(backupPath: string): void {
  if (process.env.VIDEOVAULT_BACKUP_ENCRYPT !== '1') return
  const passphrase = process.env.VIDEOVAULT_BACKUP_PASSPHRASE
  if (!isValidPassphrase(passphrase)) {
    console.error('[backup] VIDEOVAULT_BACKUP_ENCRYPT is on but the passphrase is missing or too short; the snapshot stays plaintext')
    return
  }
  try {
    encryptBackupFile(backupPath, encryptedOutputPath(backupPath), passphrase)
    pruneEncryptedBackups(path.dirname(backupPath))
  } catch (err) {
    console.error('[backup] automatic encryption failed:', err instanceof Error ? err.message : err)
  }
}

// Every persist* helper asks for a chance at the daily snapshot; the ask is a
// cheap throttled check, the work never blocks the triggering request. Two
// reasons the old arrangement was wrong: only a handful of metadata writers
// called it, so a library that was mostly *watched* (progress reports every
// few seconds) could grow its WAL for days between snapshots; and the whole
// checkpoint + copy pipeline ran synchronously inside whichever request
// tripped the gate, stalling the event loop for hundreds of milliseconds.
let backupScheduled = false

let pendingAutoBackup: Promise<string | null> | null = null
function maybeAutoBackupDatabase(force = false): void {
  if (backupScheduled) return
  if (!force && Date.now() - lastBackupCheckAt < DB_BACKUP_CHECK_INTERVAL_MS) return
  backupScheduled = true
  // Runs after the current request has been answered: a checkpoint blocks the
  // main thread regardless of caller, so it must at least not delay a response.
  setImmediate(() => {
    backupScheduled = false
    lastBackupCheckAt = Date.now()
    const backups = listDbBackups()
    if (backups.length && Date.now() - backupStampMs(backups[backups.length - 1]) < DB_BACKUP_INTERVAL_MS) return
    // Asynchronous from here on: the checkpoint/copy/fsync/quick_check pipeline
    // used to block the request that happened to trip this gate.
    pendingAutoBackup = backupDatabaseFileAsync()
    void pendingAutoBackup.catch(err => {
      console.error('[data] auto-backup failed:', err)
    })
  })
}

// The listener calls this hourly. Unlike the write-triggered gate it bypasses
// the 10-minute throttle: otherwise the first write after boot would consume
// the slot and the idle check would never run. The 24h interval still decides
// whether a snapshot is actually written.
export function checkScheduledBackup(): void {
  maybeAutoBackupDatabase(true)
}

// Between snapshots the WAL only ever grows. A periodic PASSIVE checkpoint
// moves pages back into the database file without blocking new commits and
// without truncating (that still happens, briefly, at backup time).
const WAL_CHECKPOINT_INTERVAL_MS = 15 * 60 * 1000
let walCheckpointTimer: ReturnType<typeof setInterval> | null = null

function startWalCheckpointTimer(): void {
  if (walCheckpointTimer) return
  walCheckpointTimer = setInterval(() => {
    try { db.pragma('wal_checkpoint(PASSIVE)') } catch { /* closed or busy — next tick retries */ }
    // Retention used to run only when a playback report arrived, so a library
    // that stopped being watched grew play_events forever — and every stats
    // query with it. The prune is gated to once a day internally, so calling it
    // here costs one indexed DELETE at most.
    prunePlayEvents()
  }, WAL_CHECKPOINT_INTERVAL_MS)
  // Housekeeping must never hold the process (or a test run) open.
  const timer = walCheckpointTimer as unknown as { unref?: () => void }
  if (typeof timer.unref === 'function') timer.unref()
}

// Shutdown: the final TRUNCATE checkpoint happens in closeDatabase; the timer
// only exists so no tick can fire mid-drain against a closing handle.
function stopWalCheckpointTimer(): void {
  if (walCheckpointTimer) { clearInterval(walCheckpointTimer); walCheckpointTimer = null }
}

// Flush pending WAL content and release the file handle. Exported for the
// VM-based test harness, which must close the database before deleting the
// temporary fixture directory (Windows keeps open files locked).
function closeDatabase(): void {
  // A reopen (restore) must not run a transaction bound to the old handle.
  persistWatchProgressTx = null
  try { db.pragma('wal_checkpoint(TRUNCATE)') } catch { /* already closed */ }
  try { db.close() } catch { /* already closed */ }
}

// A failed persist (disk full, SQLITE_BUSY, corruption) must not leave the
// authoritative in-memory state ahead of the database: the change would look
// live until the next restart, then silently vanish. Reload both shared
// structures from the database and rethrow, so the requesting route fails
// loudly while the runtime stays consistent with what a restart would restore.
function resyncMemoryFromDb(): void {
  try {
    data = loadAllData()
    loadRecentlyDeleted()
    refreshWatchFacetSignatures()
  } catch (err) {
    console.error('[data] could not re-sync in-memory state from the database:', err)
  }
}

// Write gate for a full volume. SQLite only reports SQLITE_FULL *after* it has
// attempted the write, and a metadata burst (probe write-backs, batch edits)
// then fails one request at a time with the same opaque error. One statfs
// before the write turns that into the same clear error one step earlier.
// Throttled so a burst costs one syscall, and skipped entirely when statfs is
// unavailable (the real write still runs and reports for itself).
const MIN_FREE_BYTES = 64 * 1024 * 1024
const DISK_GATE_INTERVAL_MS = 30_000
let lastDiskGateCheckAt = 0

function assertDiskSpace(): void {
  const now = Date.now()
  if (now - lastDiskGateCheckAt < DISK_GATE_INTERVAL_MS) return
  lastDiskGateCheckAt = now
  let freeBytes: number
  try {
    const stats = fs.statfsSync(DATA_DIR)
    freeBytes = stats.bavail * stats.bsize
  } catch { return /* statfs unsupported or the directory is gone */ }
  if (freeBytes >= MIN_FREE_BYTES) return
  const err = new Error(
    `Disk full: ${Math.round(freeBytes / 1024 / 1024)} MB free — the write was rejected before touching the database`,
  ) as NodeJS.ErrnoException
  err.code = 'ENOSPC'
  throw err
}

function guardedPersist(write: () => void): void {
  try {
    assertDiskSpace()
    write()
  } catch (err) {
    // Disk-full is an operational fact, not a generic write error: distinguish
    // it so the health endpoint and the log can say what actually happened
    // instead of mixing it with SQLITE_BUSY or corruption.
    const code = (err as { code?: unknown })?.code
    if (code === 'ENOSPC' || code === 'SQLITE_FULL') {
      lastDiskFullAt = Date.now()
      console.error(`${new Date().toISOString()} [data] disk full — the database write was rejected:`, err)
    } else if (databaseSwapInProgress) {
      // Reloading from the half-swapped handle would overwrite the state the
      // restore just installed. The write belongs to a background writer that
      // is already being suspended; the caller logs and retries later.
      console.error('[data] persist failed while the database was being restored:', err)
    } else {
      console.error('[data] persist failed — re-syncing in-memory state from the database:', err)
      resyncMemoryFromDb()
    }
    throw err
  }
}

// Timestamp of the last rejected write caused by a full disk, surfaced by
// /api/health so an operator can tell "disk full" from "database broken".
let lastDiskFullAt: number | null = null
export function getLastDiskFullAt(): number | null { return lastDiskFullAt }

// Proves the database accepts writes without changing anything: BEGIN
// IMMEDIATE takes the write lock, ROLLBACK releases it. A read-only or
// exhausted volume fails here, which is exactly what a health check should
// report.
export function getDatabaseHealth(): { writable: boolean; error?: string; dbBytes: number; walBytes: number } {
  const sizes = { dbBytes: 0, walBytes: 0 }
  try { sizes.dbBytes = fs.statSync(DB_FILE).size } catch { /* missing database is reported by writable */ }
  try { sizes.walBytes = fs.statSync(`${DB_FILE}-wal`).size } catch { /* no WAL yet */ }
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec('ROLLBACK')
    return { writable: true, ...sizes }
  } catch (err) {
    return { writable: false, error: err instanceof Error ? err.message : String(err), ...sizes }
  }
}
// --- Persist helpers ---

const upsertMetaRow = () => db.prepare('INSERT INTO video_meta (video_id, meta) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET meta = excluded.meta')
const upsertVideoTagsRow = () => db.prepare('INSERT INTO video_tags (video_id, tags) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET tags = excluded.tags')
const upsertWatchRow = () => db.prepare('INSERT INTO watch_state (profile_id, video_id, position, duration, watched, last_played_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(profile_id, video_id) DO UPDATE SET position = excluded.position, duration = excluded.duration, watched = excluded.watched, last_played_at = excluded.last_played_at')
const upsertProfileMetaRow = () => db.prepare('INSERT INTO profile_video_meta (profile_id, video_id, rating, favorite) VALUES (?, ?, ?, ?) ON CONFLICT(profile_id, video_id) DO UPDATE SET rating = excluded.rating, favorite = excluded.favorite')
const upsertFaceProcessedRow = () => db.prepare('INSERT INTO face_processed (video_id, engine) VALUES (?, ?) ON CONFLICT(video_id, engine) DO NOTHING')
const upsertFaceRow = () => db.prepare('INSERT INTO faces (id, video_id, cluster_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET video_id = excluded.video_id, cluster_id = excluded.cluster_id, data = excluded.data')
const upsertFaceClusterRow = () => db.prepare('INSERT INTO face_clusters (id, name, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data')
const upsertSuppressedFaceRow = () => db.prepare('INSERT INTO face_suppressed (id, video_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET video_id = excluded.video_id, data = excluded.data')

function persistSetting(key: 'scanPaths' | 'countries' | 'scenes' | 'persons' | 'scanPathDefaults'): void {
  guardedPersist(() => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(data[key]))
  })
  maybeAutoBackupDatabase()
}

function persistTags(): void {
  // A rename changes search haystacks and facet labels: the query-order memo
  // keys on the facet version, so without this bump the 2s result cache kept
  // answering the old tag name after a rename.
  noteFacetsChanged()
  const write = db.transaction(() => {
    db.prepare('DELETE FROM tags').run()
    const insert = db.prepare('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)')
    for (const tag of data.tags) insert.run(tag.id, tag.name, tag.color)
  })
  guardedPersist(write)
  // A rename rewrites the tag text inside every document that references it,
  // so one background reconciliation is cheaper than N single-document writes.
  scheduleSearchFtsSync()
  maybeAutoBackupDatabase()
}

function persistVideoTags(videoId: string): void {
  noteFacetsChanged()
  // The row exists whenever the key does, even for an empty tag list, so an
  // explicit "no tags" survives reloads exactly like the legacy JSON shape.
  guardedPersist(() => {
    const tags = data.videoTags[videoId]
    if (tags) {
      upsertVideoTagsRow().run(videoId, JSON.stringify(tags))
    } else {
      db.prepare('DELETE FROM video_tags WHERE video_id = ?').run(videoId)
    }
  })
  // Tag membership rides the meta delta payload, so another tab patches the
  // card badges instead of waiting for a full library reload.
  noteVideoMetaChanged(videoId)
  // Tag names are part of the search body, so this one video's document is
  // rewritten on the spot.
  refreshSearchDocument(videoId)
  maybeAutoBackupDatabase()
}

// Deleting a tag has to retire it from every video that referenced it, and
// persistTags() alone only rewrites the `tags` table — the video_tags rows kept
// their dangling ids, so loadAllData() projected them straight back into
// VideoInfo.tagIds on the next start and the "deleted" tag came back to life.
// Both halves run in one transaction: a failure must not leave the tag row and
// the membership rows disagreeing. Only the tag row and the videos that
// actually referenced it are touched, so unrelated tags are never at risk.
//
// The transaction body is bound to a local before it runs, matching
// persistTags() above: calling db.transaction(fn)(...) in one expression makes
// better-sqlite3 build the wrapper against a different realm under the test
// harness and the body silently never executes.
export function persistDeletedTag(tagId: string, affectedVideoIds: string[]): void {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
    for (const videoId of affectedVideoIds) persistVideoTags(videoId)
  })
  write()
  maybeAutoBackupDatabase()
}

function persistVideoMeta(videoId: string): void {
  guardedPersist(() => {
    const meta = data.videoMeta[videoId]
    if (meta) upsertMetaRow().run(videoId, JSON.stringify(meta))
    else db.prepare('DELETE FROM video_meta WHERE video_id = ?').run(videoId)
  })
  // Every meta writer (user edits, probe results, covers, person-name applies)
  // funnels through here, so the delta log hook catches them all.
  noteVideoMetaChanged(videoId)
  refreshSearchDocument(videoId)
  maybeAutoBackupDatabase()
}

// The per-profile rating/favorite slice. A missing override row (both fields
// NULL/absent in memory) deletes the stored row so "cleared" never resurrects
// on reload.
function persistProfileMeta(profileId: string, videoId: string): void {
  const key = watchKey(profileId, videoId)
  guardedPersist(() => {
    const override = data.profileVideoMeta[key]
    if (override && (override.rating !== undefined || override.favorite !== undefined)) {
      upsertProfileMetaRow().run(profileId, videoId, override.rating ?? null, override.favorite === undefined ? null : override.favorite ? 1 : 0)
    } else {
      delete data.profileVideoMeta[key]
      db.prepare('DELETE FROM profile_video_meta WHERE profile_id = ? AND video_id = ?').run(profileId, videoId)
    }
  })
  noteVideoMetaChanged(videoId)
  maybeAutoBackupDatabase()
}

// One transaction for a whole folder's default-metadata application: thousands
// of single upserts would each pay their own write, and a failure mid-way would
// leave the folder half-filled.
export function persistVideoMetas(videoIds: string[]): void {
  const write = db.transaction(() => {
    for (const videoId of videoIds) {
      const meta = data.videoMeta[videoId]
      if (meta) upsertMetaRow().run(videoId, JSON.stringify(meta))
      else db.prepare('DELETE FROM video_meta WHERE video_id = ?').run(videoId)
    }
  })
  guardedPersist(write)
  for (const videoId of videoIds) noteVideoMetaChanged(videoId)
  // A folder-default apply can touch thousands of rows; one background
  // reconciliation beats a single-document write per row.
  scheduleSearchFtsSync()
  maybeAutoBackupDatabase()
}

// The library census reads only three coarse facts out of a watch row: the
// record exists, it is marked watched, and it counts as an unfinished resume
// point (position > 0, or >= 15s and not complete). A progress report moves
// `position` every few seconds without changing any of them — bumping the
// facet version on those made every page turn during playback pay a
// whole-library census plus a parseSeriesInfo pass per row. Compare the
// derived signature and invalidate only when one of the counted facts flips.
const watchFacetSignatures = new Map<string, string>()

function watchFacetSignature(watch: WatchState | null): string {
  if (!watch) return '-'
  // Mirrors buildLibraryCounts (routes/library.ts) exactly: a row that is
  // watched contributes only to `watched`; otherwise it contributes to
  // inProgress (position > 0) and continueCount (>= 15s and unfinished).
  const watched = watch.watched === true
  const incomplete = !(watch.duration > 0)
    || !(watch.position / watch.duration >= 0.95 || watch.duration - watch.position <= 5)
  const inProgress = !watched && watch.position > 0
  const continuing = !watched && watch.position >= 15 && incomplete
  return `${watched ? 1 : 0}${inProgress ? 1 : 0}${continuing ? 1 : 0}`
}

function refreshWatchFacetSignatures(): void {
  watchFacetSignatures.clear()
  for (const [key, watch] of Object.entries(data.watchState)) {
    watchFacetSignatures.set(key, watchFacetSignature(watch))
  }
}

// The two writes that make up one progress report. Shared by the separate
// helpers below and by the combined transactional path.
function writeWatchRow(profileId: string, videoId: string): void {
  const watch = data.watchState[watchKey(profileId, videoId)]
  if (watch) {
    upsertWatchRow().run(profileId, videoId, watch.position, watch.duration, watch.watched ? 1 : 0, watch.lastPlayedAt)
  } else {
    // Removing the history record also removes the video's contribution to
    // watch statistics, so both views always tell the same story.
    db.prepare('DELETE FROM watch_state WHERE profile_id = ? AND video_id = ?').run(profileId, videoId)
    db.prepare('DELETE FROM play_events WHERE profile_id = ? AND video_id = ?').run(profileId, videoId)
  }
}

function writePlayEventRow(profileId: string, videoId: string, position: number): void {
  const now = Date.now()
  const open = db.prepare(
    'SELECT id, last_active_at, last_position FROM play_events WHERE video_id = ? AND profile_id = ? ORDER BY started_at DESC, id DESC LIMIT 1'
  ).get(videoId, profileId) as { id: number; last_active_at: number; last_position: number } | undefined
  if (open && now - open.last_active_at <= PLAY_SESSION_GAP_MS) {
    const credit = position - open.last_position
    db.prepare('UPDATE play_events SET last_active_at = ?, last_position = ?, seconds_watched = seconds_watched + ? WHERE id = ?')
      .run(now, position, credit > 0 && credit <= PLAY_EVENT_MAX_CREDIT_S ? credit : 0, open.id)
  } else {
    db.prepare('INSERT INTO play_events (video_id, profile_id, started_at, last_active_at, last_position, seconds_watched) VALUES (?, ?, ?, ?, ?, 0)')
      .run(videoId, profileId, now, now, position)
  }
}

// One progress report updates the resume position and the statistics log. A
// crash between two independent autocommits left the log missing the report
// the stored position came from, so both statements share one transaction.
// Built lazily: this module is imported before the database is opened.
let persistWatchProgressTx: ((profileId: string, videoId: string, position: number) => void) | null = null

function runWatchProgressTx(profileId: string, videoId: string, position: number): void {
  if (!persistWatchProgressTx) {
    persistWatchProgressTx = db.transaction((pid: string, id: string, pos: number) => {
      writeWatchRow(pid, id)
      writePlayEventRow(pid, id, pos)
    })
  }
  persistWatchProgressTx(profileId, videoId, position)
}

function persistWatchProgress(profileId: string, videoId: string, position: number): void {
  const key = watchKey(profileId, videoId)
  const signature = watchFacetSignature(data.watchState[key] ?? null)
  if (watchFacetSignatures.get(key) !== signature) {
    watchFacetSignatures.set(key, signature)
    noteFacetsChanged()
  }
  prunePlayEvents()
  guardedPersist(() => { runWatchProgressTx(profileId, videoId, position) })
  maybeAutoBackupDatabase()
}

function persistWatch(profileId: string, videoId: string): void {
  const key = watchKey(profileId, videoId)
  const signature = watchFacetSignature(data.watchState[key] ?? null)
  if (watchFacetSignatures.get(key) !== signature) {
    watchFacetSignatures.set(key, signature)
    noteFacetsChanged()
  }
  guardedPersist(() => { writeWatchRow(profileId, videoId) })
  maybeAutoBackupDatabase()
}

function clearWatchRows(): void {
  noteFacetsChanged()
  guardedPersist(() => {
    db.prepare('DELETE FROM watch_state').run()
    db.prepare('DELETE FROM play_events').run()
  })
  watchFacetSignatures.clear()
  maybeAutoBackupDatabase()
}

// --- Play events (per-session watch statistics) ---

// Reports keep extending the open session until a silence of this size, so a
// paused tab or a closed laptop starts a fresh row instead of inflating one.
const PLAY_SESSION_GAP_MS = 10 * 60 * 1000
// Position jumps beyond this are seeks, not watch time; backwards jumps
// (rewinds) simply credit nothing.
const PLAY_EVENT_MAX_CREDIT_S = 60
// The session log has no natural end: without a retention window it grows for
// as long as the library is used, and every statistics query scans it. One
// year keeps year-over-year comparisons possible while bounding the table.
const PLAY_EVENT_RETENTION_DAYS = 365
// Pruning is cheap (one indexed range delete) but not free; run it at most once
// per day instead of on every progress report.
const PLAY_EVENT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
let lastPlayEventPruneAt = 0

function prunePlayEvents(now = Date.now()): void {
  if (now - lastPlayEventPruneAt < PLAY_EVENT_PRUNE_INTERVAL_MS) return
  lastPlayEventPruneAt = now
  guardedPersist(() => {
    db.prepare('DELETE FROM play_events WHERE started_at < ?')
      .run(now - PLAY_EVENT_RETENTION_DAYS * 86400000)
  })
}

// Clearing the log alone: the watch_state rows (progress and watched flags)
// stay, so statistics reset without losing resume positions. The history page
// offers this next to the destructive full clear.
function clearPlayEvents(): number {
  let cleared = 0
  guardedPersist(() => {
    // Read the exact row count inside the same transaction: the caller reports
    // this number back to the UI, and a windowed statistics query only counts
    // the rows inside its date range.
    cleared = (db.prepare('SELECT COUNT(*) AS count FROM play_events').get() as { count: number }).count
    db.prepare('DELETE FROM play_events').run()
  })
  maybeAutoBackupDatabase()
  return cleared
}

// Records one progress report into the session log: extends the open session
// while reports keep arriving, otherwise opens a new one.
function recordPlayEvent(profileId: string, videoId: string, position: number): void {
  prunePlayEvents()
  guardedPersist(() => { writePlayEventRow(profileId, videoId, position) })
  maybeAutoBackupDatabase()
}

// Watch statistics over the session log. `days` scopes the daily curve; the
// all-time total and the top list cover whatever the retention window kept.
// Statistics are per profile: the session rows carry the profile that played.
function getPlayStats(days: number, profileId: string): PlayStats {
  const now = new Date()
  const dayKey = (ts: number) => {
    const d = new Date(ts)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const daily: PlayStats['daily'] = []
  const dayIndex = new Map<string, number>()
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(now.getTime() - i * 86400000)
    dayIndex.set(key, daily.length)
    daily.push({ day: key, seconds: 0, plays: 0 })
  }
  for (const row of db.prepare(
    'SELECT video_id, started_at, seconds_watched FROM play_events WHERE started_at >= ? AND profile_id = ?'
  ).all(now.getTime() - days * 86400000, profileId) as Array<{ video_id: string; started_at: number; seconds_watched: number }>) {
    const index = dayIndex.get(dayKey(row.started_at))
    if (index !== undefined) {
      daily[index].seconds += row.seconds_watched
      daily[index].plays += 1
    }
  }
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const weekStart = todayStart - ((now.getDay() + 6) % 7) * 86400000
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  // Each window is an indexed range query against play_events_started_at_idx
  // instead of one full-table pass whose cost grows with the whole log. The
  // all-time pair still reads the table, but retention keeps it bounded to one
  // year of sessions.
  const windowTotals = (since: number) => db.prepare(
    'SELECT COALESCE(SUM(seconds_watched), 0) AS seconds, COUNT(*) AS plays FROM play_events WHERE started_at >= ? AND profile_id = ?'
  ).get(since, profileId) as { seconds: number; plays: number }
  const todayTotals = windowTotals(todayStart)
  const weekTotals = windowTotals(weekStart)
  const monthTotals = windowTotals(monthStart)
  // The "all" figures are bounded by the retention window anyway; adding the
  // range predicate lets SQLite use play_events_started_at_idx instead of
  // scanning the whole table (which is what made stats slow down over months).
  const retentionStart = now.getTime() - PLAY_EVENT_RETENTION_DAYS * 86400000
  const allTotals = db.prepare(
    'SELECT COALESCE(SUM(seconds_watched), 0) AS seconds, COUNT(*) AS plays FROM play_events WHERE started_at >= ? AND profile_id = ?'
  ).get(retentionStart, profileId) as { seconds: number; plays: number }
  const today = todayTotals.seconds
  const week = weekTotals.seconds
  const month = monthTotals.seconds
  const all = allTotals.seconds
  const plays = allTotals.plays
  const top = (db.prepare(
    'SELECT video_id, SUM(seconds_watched) AS seconds, COUNT(*) AS plays FROM play_events WHERE started_at >= ? AND profile_id = ? GROUP BY video_id ORDER BY seconds DESC LIMIT 5'
  ).all(retentionStart, profileId) as Array<{ video_id: string; seconds: number; plays: number }>)
    .map(row => ({ videoId: row.video_id, seconds: row.seconds, plays: row.plays }))
  return { daily, totals: { today, week, month, all, plays }, top }
}

// Replace the whole library snapshot table from the given map.
function saveLibrarySnapshot(snapshot: Record<string, { path: string; name: string; size: number }>): void {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM library_snapshot').run()
    const insert = db.prepare('INSERT INTO library_snapshot (video_id, path, name, size) VALUES (?, ?, ?, ?)')
    for (const [videoId, entry] of Object.entries(snapshot)) insert.run(videoId, entry.path, entry.name, entry.size)
  })
  guardedPersist(write)
}

function readLibrarySnapshotRows(): Record<string, { path: string; name: string; size: number }> {
  const snapshot: Record<string, { path: string; name: string; size: number }> = {}
  for (const row of db.prepare('SELECT video_id, path, name, size FROM library_snapshot').all() as Array<{ video_id: string; path: string; name: string; size: number }>) {
    snapshot[row.video_id] = { path: row.path, name: row.name, size: row.size }
  }
  return snapshot
}

// Collections change one item at a time from the UI, so the write is a diff
// against the rows already stored: only collections that appeared, changed
// name/position or vanished, and only items whose position/addedAt actually
// moved, are touched. The old whole-table DELETE + re-INSERT wrote ten
// thousand rows for a one-item change, and persistVideoPurge reused it so a
// batch of N deletions cost N full rewrites.
function persistCollections(): void {
  noteFacetsChanged()
  noteCollectionsChanged()
  const write = db.transaction(() => {
    const existingCollections = db.prepare('SELECT id, name, created_at, position FROM collections')
      .all() as Array<{ id: string; name: string; created_at: number; position: number }>
    const existingItems = db.prepare('SELECT collection_id, video_id, position, added_at FROM collection_items')
      .all() as Array<{ collection_id: string; video_id: string; position: number; added_at: number }>

    const nextCollectionIds = new Set(data.collections.map(collection => collection.id))
    const deleteCollection = db.prepare('DELETE FROM collections WHERE id = ?')
    for (const row of existingCollections) {
      // ON DELETE CASCADE removes the collection's items with it.
      if (!nextCollectionIds.has(row.id)) deleteCollection.run(row.id)
    }

    const knownCollections = new Map(existingCollections.map(row => [row.id, row]))
    const upsertCollection = db.prepare('INSERT INTO collections (id, name, created_at, position) VALUES (?, ?, ?, ?) '
      + 'ON CONFLICT(id) DO UPDATE SET name = excluded.name, created_at = excluded.created_at, position = excluded.position')
    data.collections.forEach((collection, index) => {
      const known = knownCollections.get(collection.id)
      if (!known || known.name !== collection.name || known.created_at !== collection.createdAt || known.position !== index) {
        upsertCollection.run(collection.id, collection.name, collection.createdAt, index)
      }
    })

    const knownItems = new Map(existingItems.map(row => [`${row.collection_id}\u0000${row.video_id}`, row]))
    const upsertItem = db.prepare('INSERT INTO collection_items (collection_id, video_id, position, added_at) VALUES (?, ?, ?, ?) '
      + 'ON CONFLICT(collection_id, video_id) DO UPDATE SET position = excluded.position, added_at = excluded.added_at')
    const nextItems = new Set<string>()
    data.collections.forEach(collection => {
      collection.items.forEach((item, itemIndex) => {
        const key = `${collection.id}\u0000${item.videoId}`
        nextItems.add(key)
        const known = knownItems.get(key)
        if (!known || known.position !== itemIndex || known.added_at !== item.addedAt) {
          upsertItem.run(collection.id, item.videoId, itemIndex, item.addedAt)
        }
      })
    })

    const deleteItem = db.prepare('DELETE FROM collection_items WHERE collection_id = ? AND video_id = ?')
    for (const key of knownItems.keys()) {
      if (nextItems.has(key)) continue
      const [collectionId, videoId] = key.split('\u0000')
      deleteItem.run(collectionId, videoId)
    }
  })
  guardedPersist(write)
  maybeAutoBackupDatabase()
}

// Faces change in bursts (batch uploads, merges); one transaction keeps the
// faces + clusters + processed flags consistent.
const persistFacesTx = () => db.transaction((faceIds: Iterable<string>, clusterIds: Iterable<string>, processedVideoIds: Iterable<string>) => {
  for (const faceId of faceIds) {
    const face = data.faces[faceId]
    if (face) upsertFaceRow().run(faceId, face.videoId, face.clusterId, JSON.stringify(face))
    else db.prepare('DELETE FROM faces WHERE id = ?').run(faceId)
  }
  for (const clusterId of clusterIds) {
    const cluster = data.faceClusters[clusterId]
    if (cluster) upsertFaceClusterRow().run(clusterId, cluster.name, JSON.stringify(cluster))
    else db.prepare('DELETE FROM face_clusters WHERE id = ?').run(clusterId)
  }
  for (const videoId of processedVideoIds) {
    if (data.faceProcessed[videoId]) upsertFaceProcessedRow().run(videoId, FACE_ENGINE_ID)
    else db.prepare('DELETE FROM face_processed WHERE video_id = ?').run(videoId)
  }
})

function persistFaces(faceIds: Iterable<string>, clusterIds: Iterable<string>, processedVideoIds: Iterable<string>): void {
  guardedPersist(() => persistFacesTx()(faceIds, clusterIds, processedVideoIds))
  noteFacesChanged()
  maybeAutoBackupDatabase()
}

// Unlike the legacy memory-first writers, merge/undo publish only after COMMIT.
export function persistFaceMergeState(
  next: AppData, faceIds: string[], clusterIds: string[], videoIds: string[],
  personsChanged: boolean, writeHistory: () => void,
): void {
  if (db.inTransaction) throw new Error('Face merge must own its transaction')
  const write = db.transaction(() => {
    const faceRow = upsertFaceRow()
    for (const id of faceIds) {
      const face = next.faces[id]
      if (face) faceRow.run(id, face.videoId, face.clusterId, JSON.stringify(face))
      else db.prepare('DELETE FROM faces WHERE id = ?').run(id)
    }
    const clusterRow = upsertFaceClusterRow()
    for (const id of clusterIds) {
      const cluster = next.faceClusters[id]
      if (cluster) clusterRow.run(id, cluster.name, JSON.stringify(cluster))
      else db.prepare('DELETE FROM face_clusters WHERE id = ?').run(id)
    }
    const metaRow = upsertMetaRow()
    for (const id of videoIds) {
      const meta = next.videoMeta[id]
      if (meta) metaRow.run(id, JSON.stringify(meta))
      else db.prepare('DELETE FROM video_meta WHERE video_id = ?').run(id)
    }
    if (personsChanged) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('persons', JSON.stringify(next.persons))
    }
    writeHistory()
  })
  write()
  data.faces = next.faces
  data.faceClusters = next.faceClusters
  data.videoMeta = next.videoMeta
  if (personsChanged) data.persons = next.persons
  for (const id of videoIds) noteVideoMetaChanged(id)
  noteFacetsChanged()
  try { maybeAutoBackupDatabase() } catch (err) {
    console.error('[data] post-merge backup failed:', err)
  }
}

// Suppressed (false-positive) faces change one at a time from the face
// management UI; both directions happen inside one transaction so a face can
// never be half-migrated between `faces` and `face_suppressed`.
function persistSuppressedFaces(upsertIds: Iterable<string>, deleteIds: Iterable<string>): void {
  const write = db.transaction(() => {
    for (const id of upsertIds) {
      const suppressed = data.faceSuppressed[id]
      if (suppressed) upsertSuppressedFaceRow().run(id, suppressed.videoId, JSON.stringify(suppressed))
    }
    for (const id of deleteIds) {
      if (!data.faceSuppressed[id]) db.prepare('DELETE FROM face_suppressed WHERE id = ?').run(id)
    }
  })
  guardedPersist(write)
  noteFacesChanged()
  maybeAutoBackupDatabase()
}

// Move every persisted trace of a video to its new id (move / rename).
const persistVideoMigrationTx = () => db.transaction((oldId: string, newId: string) => {
  db.prepare('DELETE FROM video_meta WHERE video_id = ?').run(oldId)
  const meta = data.videoMeta[newId]
  if (meta) upsertMetaRow().run(newId, JSON.stringify(meta))
  db.prepare('DELETE FROM video_tags WHERE video_id = ?').run(oldId)
  const tags = data.videoTags[newId]
  if (tags) upsertVideoTagsRow().run(newId, JSON.stringify(tags))
  // Watch rows exist per profile; every one of them follows the video.
  db.prepare('DELETE FROM watch_state WHERE video_id = ?').run(oldId)
  for (const [key, watch] of Object.entries(data.watchState)) {
    const parsed = parseWatchKey(key)
    if (!parsed || parsed.videoId !== newId) continue
    upsertWatchRow().run(parsed.profileId, newId, watch.position, watch.duration, watch.watched ? 1 : 0, watch.lastPlayedAt)
  }
  db.prepare('DELETE FROM profile_video_meta WHERE video_id = ?').run(oldId)
  for (const [key, override] of Object.entries(data.profileVideoMeta)) {
    const parsed = parseWatchKey(key)
    if (!parsed || parsed.videoId !== newId) continue
    upsertProfileMetaRow().run(parsed.profileId, newId, override.rating ?? null, override.favorite === undefined ? null : override.favorite ? 1 : 0)
  }
  db.prepare('DELETE FROM face_processed WHERE video_id = ?').run(oldId)
  if (data.faceProcessed[newId]) upsertFaceProcessedRow().run(newId, FACE_ENGINE_ID)
  db.prepare('UPDATE face_suppressed SET video_id = ? WHERE video_id = ?').run(newId, oldId)
  // Session history follows the video to its new id so statistics survive
  // moves and renames.
  db.prepare('UPDATE play_events SET video_id = ? WHERE video_id = ?').run(newId, oldId)
  db.prepare('UPDATE collection_items SET video_id = ? WHERE video_id = ?').run(newId, oldId)
  // Faces must be rewritten from memory, not by a column UPDATE: each row's
  // data JSON carries its own videoId copy, and loadAllData() rebuilds the
  // in-memory faces purely from that JSON — a column-only update reverts on
  // the next start and severs the face↔video association.
  db.prepare('DELETE FROM faces WHERE video_id = ?').run(oldId)
  const upsertFace = upsertFaceRow()
  for (const face of Object.values(data.faces)) {
    if (face && face.videoId === newId) upsertFace.run(face.id, face.videoId, face.clusterId, JSON.stringify(face))
  }
})

function persistVideoMigration(oldId: string, newId: string): void {
  persistVideoMigrationTx()(oldId, newId)
  // The census signature travels with the row so a rename is not mistaken for
  // a fresh "resume point appeared" flip (or a lost one).
  const signature = watchFacetSignatures.get(oldId)
  watchFacetSignatures.delete(oldId)
  if (signature !== undefined) watchFacetSignatures.set(newId, signature)
  // A rename moves the document to the new id; a stale one would keep the old
  // path searchable forever.
  refreshSearchDocument(oldId)
  refreshSearchDocument(newId)
  maybeAutoBackupDatabase()
}

function deleteVideoMergeHistory(database: Database.Database, videoIds: string[]): void {
  const placeholders = videoIds.map(() => '?').join(', ')
  database.prepare(`DELETE FROM face_merge_history WHERE EXISTS (
    SELECT 1 FROM json_each(face_merge_history.data, '$.videoIds') WHERE value IN (${placeholders})
  )`).run(...videoIds)
}

// Remove every persisted trace of a deleted video. Caller has already applied
// the memory-side purge (purgeVideoData).
const persistVideoPurgeTx = () => db.transaction((videoId: string, affectedClusterIds: string[], suppressedFaceIds: string[]) => {
  deleteVideoMergeHistory(db, [videoId])
  for (const table of ['video_meta', 'video_tags', 'watch_state', 'face_processed', 'face_suppressed', 'play_events', 'profile_video_meta']) {
    db.prepare(`DELETE FROM ${table} WHERE video_id = ?`).run(videoId)
  }
  for (const id of suppressedFaceIds) {
    if (!data.faceSuppressed[id]) db.prepare('DELETE FROM face_suppressed WHERE id = ?').run(id)
  }
  db.prepare('DELETE FROM faces WHERE video_id = ?').run(videoId)
  for (const clusterId of affectedClusterIds) {
    const cluster = data.faceClusters[clusterId]
    if (cluster) {
      upsertFaceClusterRow().run(clusterId, cluster.name, JSON.stringify(cluster))
    } else {
      db.prepare('DELETE FROM face_clusters WHERE id = ?').run(clusterId)
    }
  }
})

function persistVideoPurge(videoId: string, affectedClusterIds: string[], suppressedFaceIds: string[] = []): void {
  persistVideoPurgeTx()(videoId, affectedClusterIds, suppressedFaceIds)
  watchFacetSignatures.delete(videoId)
  // A purge only removes this video's collection rows. The old
  // persistCollections() call rewrote every collection (and every item) once
  // per deleted video, so deleting N videos wrote the whole table N times.
  // Leftover position gaps are harmless — ORDER BY still preserves the
  // remaining order, and the next collection change repairs them.
  guardedPersist(() => {
    db.prepare('DELETE FROM collection_items WHERE video_id = ?').run(videoId)
  })
  noteFacetsChanged()
  noteCollectionsChanged()
  // The purge strips meta and tags; the document has to follow, or the deleted
  // video would keep matching searches through the stale index body.
  refreshSearchDocument(videoId)
  maybeAutoBackupDatabase()
}

// --- Supplemental datasets ---
// AppData is the *metadata* model. Five tables live outside it: the session
// log, the recycle-bin stash, the merge undo history, the rows of the last
// completed scan and the duplicate hash cache. A manual export that omitted
// them advertised "disaster recovery" while dropping exactly the records a
// restore cannot re-derive — and an import used to wipe face_merge_history
// even when the payload never carried it.
export interface SupplementalExport {
  playEvents: Array<{ videoId: string; startedAt: number; lastActiveAt: number; lastPosition: number; secondsWatched: number }>
  recentlyDeleted: DeletedVideoRecord[]
  faceMergeHistory: Array<{ id: string; createdAt: number; undoneAt: number | null; data: string }>
  librarySnapshot: Array<{ videoId: string; path: string; name: string; size: number }>
  duplicateHashes: Array<{ statKey: string; sample: string | null; full: string | null; updatedAt: number }>
  savedFilters: Array<{ id: string; name: string; criteria: string; createdAt: number; position: number }>
}

export function readSupplementalExport(): SupplementalExport {
  const playEvents = (db.prepare(
    'SELECT video_id, started_at, last_active_at, last_position, seconds_watched FROM play_events ORDER BY started_at, id'
  ).all() as Array<{ video_id: string; started_at: number; last_active_at: number; last_position: number; seconds_watched: number }>)
    .map(row => ({
      videoId: row.video_id, startedAt: row.started_at, lastActiveAt: row.last_active_at,
      lastPosition: row.last_position, secondsWatched: row.seconds_watched,
    }))
  const faceMergeHistory = (db.prepare(
    'SELECT id, created_at, undone_at, data FROM face_merge_history ORDER BY created_at, id'
  ).all() as Array<{ id: string; created_at: number; undone_at: number | null; data: string }>)
    .map(row => ({ id: row.id, createdAt: row.created_at, undoneAt: row.undone_at, data: row.data }))
  const duplicateHashes = (db.prepare(
    'SELECT stat_key, sample, full, updated_at FROM duplicate_hashes ORDER BY stat_key'
  ).all() as Array<{ stat_key: string; sample: string | null; full: string | null; updated_at: number }>)
    .map(row => ({ statKey: row.stat_key, sample: row.sample, full: row.full, updatedAt: row.updated_at }))
  const savedFilters = (db.prepare(
    'SELECT id, name, criteria, created_at, position FROM saved_filters ORDER BY position, rowid'
  ).all() as Array<{ id: string; name: string; criteria: string; created_at: number; position: number }>)
    .map(row => ({ id: row.id, name: row.name, criteria: row.criteria, createdAt: row.created_at, position: row.position }))
  const librarySnapshot = Object.entries(readLibrarySnapshotRows())
    .map(([videoId, entry]) => ({ videoId, path: entry.path, name: entry.name, size: entry.size }))
  return {
    playEvents,
    recentlyDeleted: recentlyDeleted.map(record => ({ ...record })),
    faceMergeHistory,
    librarySnapshot,
    duplicateHashes,
    savedFilters,
  }
}

// Settings whose value comes from the AppData shape itself. An import replaces
// exactly these.
const APP_DATA_SETTING_KEYS = [
  'scanPaths', 'countries', 'scenes', 'persons', 'scanPathDefaults',
  'convertEncoder', 'convertQuality', 'convertSoftwareRungs', 'cacheLimitBytes', 'shotsCacheLimitBytes', 'dlnaEnabled',
] as const

// Engine and queue configuration that shares the settings table with the ten
// keys above but is not part of the AppData shape. Deleting it on import used to
// unpause the face pipeline, reset clustering thresholds and the duplicate
// prefix, clear the merge exclusion list, and drop the rating-provenance marker
// so the next boot re-ran that migration over the freshly imported rows. These
// keys are preserved unless the payload explicitly carries them.
export const ENGINE_SETTING_KEYS = [
  'faceEnginePaused', 'faceEngineNightOnly', 'faceEngineNightStart', 'faceEngineNightEnd',
  'faceJoinSimilarity', 'faceAnchorJoinSimilarity', 'faceReclusterSimilarity', 'faceThreads',
  'metaBackfillPaused', 'duplicatesPrefixMb', 'faceMergeExclusions', 'ratingProvenanceMigrated',
] as const

// The engine settings currently stored, for the export payload. Missing keys are
// omitted so an import can tell "not configured" from "configured as default".
export function readEngineSettings(): Record<string, unknown> {
  const placeholders = ENGINE_SETTING_KEYS.map(() => '?').join(', ')
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .all(...ENGINE_SETTING_KEYS) as Array<{ key: string; value: string }>
  const settings: Record<string, unknown> = {}
  for (const row of rows) {
    try { settings[row.key] = JSON.parse(row.value) } catch { /* a malformed row stays local */ }
  }
  return settings
}

// Replace every table from an AppData-shaped object (import + legacy JSON
// migration). Runs in one transaction so an interrupted import leaves the
// previous state untouched. Tables covered only by `supplement` are left
// alone when the payload predates them: an older export must not silently
// delete history it never contained.
// `faceEngine` records which engine produced the "already processed" verdicts
// in the payload. Imports come from this build (current engine), while the
// one-time legacy JSON migration carries browser face-api verdicts — writing
// those as the current engine would make the server pipeline skip them forever.
function persistAllData(next: AppData, supplement?: Partial<SupplementalExport>, faceEngine: string = FACE_ENGINE_ID, engineSettings?: Record<string, unknown>): void {
  const write = db.transaction(() => {
    // library_snapshot stays untouched unless the payload carries it: the
    // snapshot tracks the last on-disk scan and is independent of imported
    // metadata, exactly like the legacy import never rewrote it.
    for (const table of ['tags', 'video_tags', 'video_meta', 'face_processed', 'faces', 'face_clusters', 'face_suppressed', 'watch_state', 'profiles', 'profile_video_meta', 'collections', 'collection_items']) {
      db.prepare(`DELETE FROM ${table}`).run()
    }
    // Only the AppData-owned settings are replaced. Wiping the whole table also
    // discarded engine/queue state and the one-time migration markers that an
    // import has no replacement value for.
    db.prepare(`DELETE FROM settings WHERE key IN (${APP_DATA_SETTING_KEYS.map(() => '?').join(', ')})`)
      .run(...APP_DATA_SETTING_KEYS)
    if (supplement?.faceMergeHistory) db.prepare('DELETE FROM face_merge_history').run()
    if (supplement?.playEvents) db.prepare('DELETE FROM play_events').run()
    if (supplement?.recentlyDeleted) db.prepare('DELETE FROM recently_deleted').run()
    if (supplement?.librarySnapshot) db.prepare('DELETE FROM library_snapshot').run()
    if (supplement?.duplicateHashes) db.prepare('DELETE FROM duplicate_hashes').run()
    if (supplement?.savedFilters) db.prepare('DELETE FROM saved_filters').run()
    const insertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    insertSetting.run('scanPaths', JSON.stringify(next.scanPaths))
    insertSetting.run('countries', JSON.stringify(next.countries))
    insertSetting.run('scenes', JSON.stringify(next.scenes))
    insertSetting.run('persons', JSON.stringify(next.persons))
    insertSetting.run('scanPathDefaults', JSON.stringify(next.scanPathDefaults ?? {}))
    insertSetting.run('convertEncoder', JSON.stringify(next.convertEncoder ?? 'auto'))
    insertSetting.run('convertQuality', JSON.stringify(next.convertQuality ?? 19))
    insertSetting.run('convertSoftwareRungs', JSON.stringify(next.convertSoftwareRungs ?? 1))
    insertSetting.run('cacheLimitBytes', JSON.stringify(next.cacheLimitBytes ?? DEFAULT_CACHE_LIMIT_BYTES))
    insertSetting.run('shotsCacheLimitBytes', JSON.stringify(next.shotsCacheLimitBytes ?? DEFAULT_SHOTS_CACHE_LIMIT_BYTES))
    insertSetting.run('dlnaEnabled', JSON.stringify(next.dlnaEnabled ?? true))
    // Engine/queue settings travel with the export. When the payload predates
    // them nothing is written and the local values survive untouched.
    const upsertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    for (const key of ENGINE_SETTING_KEYS) {
      const value = engineSettings?.[key]
      if (value !== undefined) upsertSetting.run(key, JSON.stringify(value))
    }
    const insertTag = db.prepare('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)')
    for (const tag of next.tags) insertTag.run(tag.id, tag.name, tag.color)
    const insertVideoTag = db.prepare('INSERT INTO video_tags (video_id, tags) VALUES (?, ?)')
    for (const [videoId, tagIds] of Object.entries(next.videoTags)) {
      insertVideoTag.run(videoId, JSON.stringify(tagIds))
    }
    const insertMeta = db.prepare('INSERT INTO video_meta (video_id, meta) VALUES (?, ?)')
    for (const [videoId, meta] of Object.entries(next.videoMeta)) insertMeta.run(videoId, JSON.stringify(meta))
    const insertProcessed = db.prepare('INSERT INTO face_processed (video_id, engine) VALUES (?, ?)')
    for (const videoId of Object.keys(next.faceProcessed)) insertProcessed.run(videoId, faceEngine)
    const insertFace = db.prepare('INSERT INTO faces (id, video_id, cluster_id, data) VALUES (?, ?, ?, ?)')
    for (const face of Object.values(next.faces)) {
      insertFace.run(face.id, face.videoId, face.clusterId, JSON.stringify(face))
    }
    const insertCluster = db.prepare('INSERT INTO face_clusters (id, name, data) VALUES (?, ?, ?)')
    for (const cluster of Object.values(next.faceClusters)) {
      insertCluster.run(cluster.id, cluster.name, JSON.stringify(cluster))
    }
    const insertSuppressed = db.prepare('INSERT INTO face_suppressed (id, video_id, data) VALUES (?, ?, ?)')
    for (const suppressed of Object.values(next.faceSuppressed ?? {})) {
      insertSuppressed.run(suppressed.id, suppressed.videoId, JSON.stringify(suppressed))
    }
    const insertProfile = db.prepare('INSERT INTO profiles (id, name, pin_hash, position, created_at) VALUES (?, ?, ?, ?, ?)')
    // The default profile must always exist: every legacy row lands there and
    // the cookie resolution falls back to it.
    for (const profile of next.profiles ?? []) {
      insertProfile.run(profile.id, profile.name, profile.pinHash, profile.position, profile.createdAt)
    }
    db.prepare('INSERT OR IGNORE INTO profiles (id, name, pin_hash, position, created_at) '
      + "VALUES ('default', '默认', NULL, 0, ?)").run(Date.now())
    const insertWatch = db.prepare('INSERT INTO watch_state (profile_id, video_id, position, duration, watched, last_played_at) VALUES (?, ?, ?, ?, ?, ?)')
    for (const [key, watch] of Object.entries(next.watchState)) {
      const parsed = parseWatchKey(key)
      if (!parsed) continue
      insertWatch.run(parsed.profileId, parsed.videoId, watch.position, watch.duration, watch.watched ? 1 : 0, watch.lastPlayedAt)
    }
    const insertOverride = db.prepare('INSERT INTO profile_video_meta (profile_id, video_id, rating, favorite) VALUES (?, ?, ?, ?)')
    for (const [key, override] of Object.entries(next.profileVideoMeta ?? {})) {
      const parsed = parseWatchKey(key)
      if (!parsed) continue
      insertOverride.run(parsed.profileId, parsed.videoId, override.rating ?? null, override.favorite === undefined ? null : override.favorite ? 1 : 0)
    }
    const insertCollection = db.prepare('INSERT INTO collections (id, name, created_at, position) VALUES (?, ?, ?, ?)')
    const insertItem = db.prepare('INSERT INTO collection_items (collection_id, video_id, position, added_at) VALUES (?, ?, ?, ?)')
    next.collections.forEach((collection, index) => {
      insertCollection.run(collection.id, collection.name, collection.createdAt, index)
      collection.items.forEach((item, itemIndex) => {
        insertItem.run(collection.id, item.videoId, itemIndex, item.addedAt)
      })
    })
    if (supplement?.playEvents) {
      const insertEvent = db.prepare('INSERT INTO play_events (video_id, started_at, last_active_at, last_position, seconds_watched) VALUES (?, ?, ?, ?, ?)')
      for (const event of supplement.playEvents) {
        insertEvent.run(event.videoId, event.startedAt, event.lastActiveAt, event.lastPosition, event.secondsWatched)
      }
    }
    if (supplement?.faceMergeHistory) {
      const insertHistory = db.prepare('INSERT INTO face_merge_history (id, created_at, undone_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      for (const entry of supplement.faceMergeHistory) {
        insertHistory.run(entry.id, entry.createdAt, entry.undoneAt ?? null, entry.data)
      }
    }
    if (supplement?.recentlyDeleted) {
      const insertDeleted = upsertDeletedRow()
      for (const record of supplement.recentlyDeleted) {
        insertDeleted.run(
          record.videoId, record.path, record.name, record.size, record.deletedAt,
          record.meta ? JSON.stringify(record.meta) : null,
          JSON.stringify(record.tagIds ?? []),
          stashWatchJson(record),
          record.profileMetas?.length ? JSON.stringify(record.profileMetas) : null,
          JSON.stringify(record.collectionIds ?? []),
        )
      }
    }
    if (supplement?.librarySnapshot) {
      const insertSnapshot = db.prepare('INSERT INTO library_snapshot (video_id, path, name, size) VALUES (?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET path = excluded.path, name = excluded.name, size = excluded.size')
      for (const row of supplement.librarySnapshot) {
        insertSnapshot.run(row.videoId, row.path, row.name, row.size)
      }
    }
    if (supplement?.duplicateHashes) {
      const insertHash = db.prepare('INSERT INTO duplicate_hashes (stat_key, sample, full, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(stat_key) DO UPDATE SET sample = excluded.sample, full = excluded.full, updated_at = excluded.updated_at')
      for (const row of supplement.duplicateHashes) {
        insertHash.run(row.statKey, row.sample, row.full, row.updatedAt)
      }
    }
    if (supplement?.savedFilters) {
      const insertSaved = db.prepare('INSERT INTO saved_filters (id, name, criteria, created_at, position) VALUES (?, ?, ?, ?, ?)')
      for (const row of supplement.savedFilters) {
        insertSaved.run(row.id, row.name, row.criteria, row.createdAt, row.position)
      }
    }
    db.prepare("INSERT INTO settings (key, value) VALUES ('initialized', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
  })
  write()
  // The recycle-bin stash is memory-backed; the rows above were written in
  // the transaction, so re-imported records are visible without a restart.
  if (supplement?.recentlyDeleted) recentlyDeleted = [...supplement.recentlyDeleted].sort((a, b) => b.deletedAt - a.deletedAt)
  // A restore rewrote every meta and tag row: reconcile the whole index in the
  // background instead of leaving the previous library's documents behind.
  scheduleSearchFtsSync()
}
// --- Legacy JSON migration (one-time, runs only while app-data.json exists) ---

// Backup names carry a dash-separated timestamp because ':' is illegal in
// Windows filenames; the rotation filter must match exactly that shape. The
// optional trailing -<ms> segment disambiguates two backups within one second
// (backupStampMs ignores it; ordering by name still holds).
const DB_BACKUP_NAME_RE = /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d{3})?$/
const LEGACY_BACKUP_NAME_RE = /^app-data\.json\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

// --- Configurable backup output directory ---
// By default backups live beside the live database in data/. A backup on the
// same disk as the library is not insurance against that disk dying, so the
// operator can point the backup writer at another drive (or a UNC share). The
// setting lives in the settings table, but boot-time disaster recovery runs
// before any table is readable — a corrupt database is exactly the moment the
// backup directory is needed most — so the value is mirrored to a one-line
// sidecar file that costs nothing to keep current and needs no database.
const BACKUP_DIR_SIDECAR = path.join(DATA_DIR, 'backup-dir.txt')

function readSidecarBackupDir(): string | null {
  try {
    const raw = fs.readFileSync(BACKUP_DIR_SIDECAR, 'utf8').trim()
    return raw || null
  } catch { return null }
}

function writeSidecarBackupDir(dir: string | null): void {
  try {
    if (dir === null) {
      fs.rmSync(BACKUP_DIR_SIDECAR, { force: true })
      return
    }
    const staged = `${BACKUP_DIR_SIDECAR}.tmp-${process.pid}`
    fs.writeFileSync(staged, `${dir}\n`, 'utf8')
    fs.renameSync(staged, BACKUP_DIR_SIDECAR)
  } catch (err) {
    console.error('[backup] backup-dir sidecar write failed:', err instanceof Error ? err.message : err)
  }
}

export function setDbBackupDir(dir: string | null): string {
  const resolved = dir === null ? null : path.resolve(dir)
  persistSettingScalar('dbBackupDir', resolved)
  writeSidecarBackupDir(resolved)
  return resolveDbBackupDir()
}

// The directory new backups are written to. A configured directory is
// validated on every use: a vanished drive or a removed share must degrade to
// the default location (with a loud note) instead of failing every daily
// snapshot silently.
export function resolveDbBackupDir(): string {
  let configured: string | null = null
  try {
    const value = getSettingValue<string | null>('dbBackupDir', null)
    if (typeof value === 'string' && value.trim()) configured = value
  } catch { /* no database yet — the sidecar below answers */ }
  if (configured === null) configured = readSidecarBackupDir()
  if (!configured) return DATA_DIR
  if (path.resolve(configured) === path.resolve(DATA_DIR)) return DATA_DIR
  try {
    fs.mkdirSync(configured, { recursive: true })
    fs.accessSync(configured, fs.constants.W_OK)
    return configured
  } catch (err) {
    console.error(`[backup] configured backup directory is unusable (${err instanceof Error ? err.message : err}) — falling back to ${DATA_DIR}`)
    return DATA_DIR
  }
}

// Resolve a backup NAME to its file: the configured directory wins, the legacy
// data/ location answers for backups written before the setting existed (and
// for recovery while the configured drive is offline).
export function resolveDbBackupPath(name: string): string | null {
  if (!DB_BACKUP_NAME_RE.test(name) && !LEGACY_BACKUP_NAME_RE.test(name)) return null
  const configured = resolveDbBackupDir()
  const dirs = configured === DATA_DIR ? [DATA_DIR] : [configured, DATA_DIR]
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* not here */ }
  }
  return null
}

interface DbBackupLocation { name: string; dir: string }

function listDbBackupLocations(): DbBackupLocation[] {
  const configured = resolveDbBackupDir()
  const dirs = configured === DATA_DIR ? [DATA_DIR] : [configured, DATA_DIR]
  const byName = new Map<string, string>()
  for (const dir of dirs) {
    let entries: string[] = []
    try { entries = fs.readdirSync(dir) } catch { /* missing directory */ }
    for (const name of entries) {
      if (!DB_BACKUP_NAME_RE.test(name) && !LEGACY_BACKUP_NAME_RE.test(name)) continue
      // The configured directory wins for a name that exists in both.
      if (!byName.has(name)) byName.set(name, dir)
    }
  }
  return [...byName.entries()]
    .map(([name, dir]) => ({ name, dir }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function ensureBackupOutputDir(): string {
  const dir = resolveDbBackupDir()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function listDbBackups(): string[] {
  return listDbBackupLocations().map(location => location.name)
}

function listLegacyBackups(): string[] {
  if (!fs.existsSync(DATA_DIR)) return []
  return fs.readdirSync(DATA_DIR).filter(name => LEGACY_BACKUP_NAME_RE.test(name)).sort()
}

function readLegacyAppData(): AppData | null {
  const candidates = [LEGACY_DATA_FILE, ...listLegacyBackups().reverse().map(name => path.join(DATA_DIR, name))]
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    try {
      const parsed = applyDataMigrations(JSON.parse(fs.readFileSync(candidate, 'utf-8')))
      if (looksLikeAppData(parsed)) return parsed
      console.error(`[data] ${path.basename(candidate)} has no known top-level sections`)
    } catch (err) {
      console.error(`[data] ${path.basename(candidate)} is unreadable:`, err instanceof Error ? err.message : err)
    }
  }
  return null
}

function readLegacySnapshot(): Record<string, { path: string; name: string; size: number }> {
  try {
    if (fs.existsSync(LEGACY_SNAPSHOT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LEGACY_SNAPSHOT_FILE, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    }
  } catch { /* a corrupt snapshot is rebuilt from the next scan */ }
  return {}
}

// Rename migrated evidence aside instead of deleting it: the contents stay
// inspectable and a re-import can never silently clobber newer database data.
function renameMigratedFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  try {
    fs.renameSync(filePath, `${filePath}.imported-${stamp}`)
  } catch (err) {
    console.error('[data] could not rename migrated file:', err instanceof Error ? err.message : err)
  }
}

let recentlyDeleted: DeletedVideoRecord[] = []

function initializePersistence(): void {
  ensureDataDir()
  // Before the sweep and before opening: finish what a killed restore left.
  recoverInterruptedDatabaseRestore()
  cleanupStaleBackupArtifacts()
  try {
    const seededFresh = openAndLoadDatabase()
    // A freshly seeded database beside existing backups is the signature of
    // the wiped-database disaster (deleted/lost videovault.db): without this,
    // a silent factory-fresh library would appear next to a pile of unread
    // insurance copies. The newest backup restores the library; the pre-restore
    // safety copy and the cache diff below apply here too.
    if (seededFresh && listDbBackups().length > 0) {
      console.error('[data] the database file was missing but backups exist — restoring the newest backup')
      restoreDatabaseBackupSync()
    }
  } catch (firstErr) {
    // A database written by a newer build is not recoverable by this one: the
    // generic recovery below would rename it aside and replace it with an older
    // backup, which turns a downgrade into data loss. Refuse to start instead.
    if (firstErr instanceof SchemaVersionError) {
      throw new Error(`${firstErr.message} — update the server, or move the database aside manually to start empty`)
    }
    // A database that fails to open, fails its integrity check or cannot be
    // loaded must not brick the server: set the unusable files aside, fall
    // back to the newest daily backup and retry. Only when even that fails
    // does the server start from an empty database.
    console.error('[data] database failed to open or load — attempting recovery:',
      firstErr instanceof Error ? firstErr.message : firstErr)
    // Backups are plain file copies, so the newest one can itself be truncated
    // (a crash mid-copy): try every candidate newest-first. openAndLoadDatabase
    // is the validator — a candidate that fails its quick_check or the full
    // load lands in the catch below and the next older backup gets its turn.
    // Only when every backup fails does the server start from an empty one.
    let restoredFrom: string | null = null
    for (const candidate of listDbBackups().reverse()) {
      // Backups may live in the configured output directory (which the sidecar
      // still answers for while the database is unusable), not only in data/.
      const candidatePath = resolveDbBackupPath(candidate)
      if (!candidatePath) continue
      try {
        setAsideUnusableDatabase()
        fs.copyFileSync(candidatePath, DB_FILE)
        openAndLoadDatabase()
        restoredFrom = candidate
        break
      } catch (candidateErr) {
        console.error(`[data] backup ${candidate} is unusable too:`,
          candidateErr instanceof Error ? candidateErr.message : candidateErr)
      }
    }
    if (restoredFrom) {
      console.error(`[data] restored database from backup ${restoredFrom}`)
    } else {
      console.error('[data] no usable backup exists — starting with an empty database')
      setAsideUnusableDatabase()
      openAndLoadDatabase()
    }
  }
}

// Opens the database and loads the shared in-memory state. Returns true when
// the database was freshly seeded (missing/uninitialized file): the caller
// uses that signal to detect the wiped-database disaster and restore.
// `allowSeed = false` forbids creating an empty library on a rollback path —
// seeding there would write `initialized` and stop the next boot from
// auto-restoring the real backups.
function openAndLoadDatabase(allowSeed = true): boolean {
  db = openDatabase()
  // Opening a corrupt file usually succeeds — the first read is what errors,
  // and random requests failing mid-session is far worse than paying one
  // whole-file walk at startup. quick_check is the cheaper integrity pragma.
  const check = db.pragma('quick_check', { simple: true }) as unknown
  if (check !== 'ok') throw new Error(`integrity check failed: ${String(check)}`)
  const hasInitialized = !!db.prepare("SELECT value FROM settings WHERE key = 'initialized'").get()
  let seededFresh = false
  if (!hasInitialized) {
    if (!allowSeed) {
      try { db.close() } catch { /* opening already failed */ }
      throw new Error('refusing to seed an empty database while restoring a previous one')
    }
    seededFresh = true
    const legacy = readLegacyAppData()
    if (legacy) {
      // The legacy JSON holds verdicts from the browser face-api engine; they
      // must stay attributed to it so the server engine still processes them.
      persistAllData(legacy, undefined, LEGACY_FACE_ENGINE_ID)
      const snapshot = readLegacySnapshot()
      saveLibrarySnapshot(snapshot)
      renameMigratedFile(LEGACY_DATA_FILE)
      renameMigratedFile(LEGACY_SNAPSHOT_FILE)
      // Stash the legacy backup copies too, so stale data never poses as the
      // current state for a future tooling pass.
      for (const name of listLegacyBackups()) renameMigratedFile(path.join(DATA_DIR, name))
    } else {
      const seed = applyDataMigrations({
        tags: [
          { id: uuidv4(), name: 'Favorite', color: 'red' },
          { id: uuidv4(), name: 'Watch Later', color: 'blue' },
          { id: uuidv4(), name: 'Tutorial', color: 'green' },
          { id: uuidv4(), name: 'Music', color: 'purple' },
          { id: uuidv4(), name: 'Movie', color: 'orange' },
        ],
        videoTags: {},
        videoMeta: {},
        countries: DEFAULT_COUNTRIES,
        scenes: DEFAULT_SCENES,
        persons: DEFAULT_PERSONS,
        scanPaths: [],
        faceProcessed: {},
        faces: {},
        faceClusters: {},
        faceSuppressed: {},
        watchState: {},
        profiles: [],
        profileVideoMeta: {},
        collections: [],
      })
      persistAllData(seed)
    }
  }
  data = loadAllData()
  loadRecentlyDeleted()
  refreshWatchFacetSignatures()
  lastBackupCheckAt = Date.now()
  startWalCheckpointTimer()
  migrateRatingProvenance()
  // Scan snapshots of paths no longer configured would resurrect as phantom
  // entries on a later re-add; drop them while the authoritative list is known.
  purgeScanSnapshotsExcept(data.scanPaths)
  return seededFresh
}

// One-time migration for the rating provenance split. Before ratingSource
// existed, the folder-default backfill wrote its template rating (3) into the
// same field as hand-set stars, so the library showed thousands of "user"
// 3-star ratings nobody ever gave. Every legacy unmarked 3 falls back to
// "unrated"; values with a known source and other legacy values (which could
// only come from a human) are kept. Gated on a settings marker so it runs at
// most once per database.
function migrateRatingProvenance(): void {
  if (getSettingValue<boolean>('ratingProvenanceMigrated', false)) return
  const touched: string[] = []
  for (const [videoId, meta] of Object.entries(data.videoMeta)) {
    if (!meta || meta.rating !== 3 || meta.ratingSource !== undefined) continue
    meta.rating = 0
    touched.push(videoId)
  }
  if (touched.length) persistVideoMetas(touched)
  // Recycle-bin stashes carry the same legacy ambiguity; normalize them too so
  // a restored video cannot resurrect a phantom 3-star.
  let stashedReset = 0
  for (const record of recentlyDeleted) {
    if (record.meta && record.meta.rating === 3 && record.meta.ratingSource === undefined) {
      record.meta.rating = 0
      stashedReset++
      persistDeletedRecord(record)
    }
  }
  persistSettingScalar('ratingProvenanceMigrated', { reset: touched.length, stashedReset })
  if (touched.length || stashedReset) {
    console.log(`[data] rating provenance migration: ${touched.length} legacy 3-star rating(s) and ${stashedReset} stashed one(s) reset to unrated`)
  }
}

// Renames the database plus its WAL sidecars out of the way with a timestamp,
// preserving the broken bytes for a manual salvage attempt. The open handle
// must be released first — Windows refuses to rename a file that is open.
function setAsideUnusableDatabase(): void {
  closeDatabase()
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  for (const suffix of ['', '-wal', '-shm'] as const) {
    try { fs.renameSync(DB_FILE + suffix, `${DB_FILE}${suffix}.corrupt-${stamp}`) } catch { /* not present */ }
  }
}

// --- Backup list + user-facing restore (the "claims" path) ---
// Backups have been written automatically for a long time; this is the part
// that pays out: list them with their manifests, restore a chosen one against
// the live database, and report which derived caches the backup remembers
// that no longer exist (the rebuild endpoint covers what went missing).

export interface DatabaseBackupEntry {
  name: string
  createdAtMs: number
  sizeBytes: number
  manifest: { createdAt: number; caches: Record<string, { files: number; bytes: number }> } | null
}

export function listDatabaseBackupsDetailed(): DatabaseBackupEntry[] {
  return listDbBackupLocations().map(({ name, dir }) => {
    const entry: DatabaseBackupEntry = { name, createdAtMs: backupStampMs(name), sizeBytes: 0, manifest: null }
    try { entry.sizeBytes = fs.statSync(path.join(dir, name)).size } catch { /* vanished */ }
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, `${name}.manifest.json`), 'utf-8'))
      if (raw && typeof raw === 'object' && raw.caches && typeof raw.caches === 'object') {
        entry.manifest = {
          createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : entry.createdAtMs,
          caches: raw.caches,
        }
        // The manifest was written at backup time from the same clock the UI
        // renders in, so it wins over the (second-resolution) file name.
        if (typeof raw.createdAt === 'number') entry.createdAtMs = raw.createdAt
      }
    } catch { /* manifests are optional; the database copy is what matters */ }
    return entry
  })
}

export interface CacheTierDiff {
  filesAtBackup: number
  bytesAtBackup: number
  filesNow: number
  bytesNow: number
  missingFiles: number
  missingBytes: number
}

export interface DatabaseRestoreResult {
  restoredFrom: string
  safetyBackup: string | null
  counts: Record<string, number>
  // Per cache tier: what the backup's manifest recorded vs what survives now.
  cacheDiff: Record<string, CacheTierDiff>
  // Tiers that lost files since the backup — feed these to cache-rebuild.
  missingTiers: string[]
}

// True from the moment a restore suspends the background writers until the new
// handle is open again. Persist failures in that window must not resync the
// in-memory state from a database that is mid-swap.
let databaseSwapInProgress = false

// Background writers (face pipeline, metadata backfill) run their own tickers
// and persist through this module. A restore closes and reopens the handle
// under them: an analysis or probe landing mid-swap writes to a closed handle.
// data.ts cannot import those modules (they import it), so index.ts registers
// their stop/drain/resume pair here at startup. Null in a test harness that
// never starts them, which makes the restore fully synchronous.
export interface BackgroundWriters {
  suspend: () => Promise<void>
  resume: () => void
}
let backgroundWriters: BackgroundWriters | null = null
export function registerBackgroundWriters(writers: BackgroundWriters | null): void {
  backgroundWriters = writers
}

// Put the pre-restore database files back after a failed swap. Only live
// files whose suffix was actually archived are removed first: a file that
// stayed in place (e.g. the main DB when only -wal could be renamed) must
// never be deleted. The main file is then verified present and intact before
// reopening with seeding disabled — an absent/uninitialized file must surface
// as an error instead of a factory-fresh library that masks the real backups.
// Returns a human-readable outcome for the API response.
function rollbackDatabaseSwap(
  movedAside: Array<['' | '-wal' | '-shm', string]>,
  leftovers: string[] = [],
): string {
  try { closeDatabase() } catch { /* already closed */ }
  for (const leftover of leftovers) {
    try { fs.rmSync(leftover, { force: true }) } catch { /* absent */ }
  }
  // Delete ONLY files we successfully archived before renaming their snapshot
  // back. The old code deleted every suffix unconditionally, so a failed main
  // archive (EPERM/EBUSY from an antivirus) left the main DB deleted and the
  // server running on a freshly seeded empty library.
  for (const [suffix] of movedAside) {
    try { fs.rmSync(DB_FILE + suffix, { force: true }) } catch { /* absent */ }
  }
  const renameFailures: string[] = []
  for (const [suffix, archived] of movedAside) {
    try { fs.renameSync(archived, DB_FILE + suffix) } catch (err) {
      renameFailures.push(`${path.basename(archived)}: ${(err as Error).message}`)
    }
  }
  if (!fs.existsSync(DB_FILE)) {
    return renameFailures.length
      ? `could not put back: ${renameFailures.join(', ')}; snapshots left at .pre-restore`
      : 'the previous database file is missing; snapshots left at .pre-restore'
  }
  try {
    verifyDatabaseFile(DB_FILE, { discardSidecars: false })
    openAndLoadDatabase(false)
    return 'the previous database was put back'
  } catch (err) {
    return `the previous database could not be reopened: ${(err as Error).message}; snapshots left at .pre-restore`
  }
}

// Restores a database backup (newest when unnamed) into the live server:
// snapshots the current state first so a wrong choice stays recoverable,
// swaps the files, reloads the in-memory state, then compares the backup's
// manifest census against the surviving caches. Close/reopen mirrors the
// boot-time recovery; Windows refuses to rename open files, so the handle
// must go first.
function restoreDatabaseBackupSync(name?: string): DatabaseRestoreResult {
  const backups = listDbBackups()
  const target = name ?? backups[backups.length - 1]
  if (!target) throw new Error('No database backup exists to restore from')
  if (!backups.includes(target)) throw new Error(`Unknown backup: ${target}`)
  const sourcePath = resolveDbBackupPath(target)
  if (!sourcePath) throw new Error(`Unknown backup: ${target}`)

  // Stage the target's bytes first: the safety backup below lands in the same
  // directory with the same-second timestamp as the target in the common
  // "restore the newest" case, and would silently overwrite it before the
  // copy happens. The staged copy is immune to that collision.
  const stagedPath = `${sourcePath}.staged-restore`
  fs.copyFileSync(sourcePath, stagedPath)

  // Read the manifest describing the caches at backup time before any file
  // moves, so the comparison is anchored to the restored snapshot.
  let manifestCaches: Record<string, { files: number; bytes: number }> | null = null
  let manifestAt = 0
  try {
    const raw = JSON.parse(fs.readFileSync(`${sourcePath}.manifest.json`, 'utf-8'))
    if (raw && typeof raw === 'object' && raw.caches && typeof raw.caches === 'object') {
      manifestCaches = raw.caches
      manifestAt = typeof raw.createdAt === 'number' ? raw.createdAt : 0
    }
  } catch { /* manifests are optional */ }

  // Safety first: the CURRENT database gets its own backup, so a wrong
  // restore choice is itself recoverable.
  const safetyBackup = backupDatabaseFile()

  closeDatabase()
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const movedAside: Array<['' | '-wal' | '-shm', string]> = []
  let archiveError: string | null = null
  for (const suffix of ['', '-wal', '-shm'] as const) {
    const live = DB_FILE + suffix
    if (!fs.existsSync(live)) continue // genuinely absent, nothing to archive
    const archived = `${live}.pre-restore-${stamp}`
    try {
      fs.renameSync(live, archived)
      movedAside.push([suffix, archived])
    } catch (err) {
      // A sidecar vanishing between existsSync and rename is benign. Any other
      // failure (EPERM/EBUSY — antivirus, indexer, a dropped handle) means a
      // rollback cannot be guaranteed, so stop BEFORE installing anything and
      // reopen the old database instead of proceeding into the destructive swap.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      archiveError = `cannot archive ${path.basename(live)}: ${(err as Error).message}`
      break
    }
  }
  if (archiveError) {
    const note = rollbackDatabaseSwap(movedAside, [stagedPath])
    throw new Error(`restore from ${target} aborted — ${archiveError}; ${note}`)
  }
  const installingPath = `${DB_FILE}.installing-${stamp}`
  try {
    // Publish atomically: copy to a temporary name, fsync, verify, then rename
    // over the live path. Copying straight onto DB_FILE means a kill mid-write
    // leaves a truncated file that later looks installed while the complete
    // bytes sit in the aside; after a rename the path holds either the previous
    // file or the verified one, never a partial copy.
    fs.copyFileSync(stagedPath, installingPath)
    const fd = fs.openSync(installingPath, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    verifyDatabaseFile(installingPath)
    fs.renameSync(installingPath, DB_FILE)
    fs.rmSync(stagedPath, { force: true })
    openAndLoadDatabase()
    // The restored library is not the one the clients were paging through:
    // make every subsequent delta ask answer "reset" so clients reload.
    resetLibraryVersions()
    // The restored file may carry a search index from backup time; reconcile
    // it against the restored rows immediately instead of on the first search.
    scheduleSearchFtsSync()
    restoreJobJournalSidecar(sourcePath)
  } catch (err) {
    // The chosen backup cannot be opened by this build (typically a schema
    // version from a newer release). Put the previous files back and report
    // the real outcome — the helper only deletes files it actually archived
    // and never seeds an empty database on the way back.
    const note = rollbackDatabaseSwap(movedAside, [installingPath, `${installingPath}-wal`, `${installingPath}-shm`, stagedPath])
    throw new Error(`restore from ${target} failed: ${(err as Error).message} — ${note}`)
  }
  console.error(`[data] database restored from backup ${target}${safetyBackup ? ` (previous state saved as ${path.basename(safetyBackup)})` : ''}`)

  const cacheDiff: Record<string, CacheTierDiff> = {}
  const missingTiers: string[] = []
  if (manifestCaches) {
    const now = collectCacheStatsFresh()
    for (const [tier, atBackup] of Object.entries(manifestCaches)) {
      if (!atBackup || typeof atBackup.files !== 'number' || typeof atBackup.bytes !== 'number') continue
      const nowTier = now[tier] ?? { files: 0, bytes: 0 }
      const missingFiles = Math.max(0, atBackup.files - nowTier.files)
      const missingBytes = Math.max(0, atBackup.bytes - nowTier.bytes)
      cacheDiff[tier] = {
        filesAtBackup: atBackup.files,
        bytesAtBackup: atBackup.bytes,
        filesNow: nowTier.files,
        bytesNow: nowTier.bytes,
        missingFiles,
        missingBytes,
      }
      if (missingFiles > 0) missingTiers.push(tier)
    }
  }

  const restored = data
  const counts = {
    tags: restored.tags.length,
    // Scan rows are the library size; videoMeta keys only cover probed videos.
    videos: (db.prepare('SELECT COUNT(*) AS n FROM videos').get() as { n: number }).n,
    faces: Object.keys(restored.faces).length,
    faceClusters: Object.keys(restored.faceClusters).length,
    watchRecords: Object.keys(restored.watchState).length,
    collections: restored.collections.length,
    manifestAt,
  }
  return { restoredFrom: target, safetyBackup: safetyBackup ? path.basename(safetyBackup) : null, counts, cacheDiff, missingTiers }
}

// Public restore: stop the background writers and let their in-flight work
// settle before the handle is swapped, then resume them whatever the outcome.
export async function restoreDatabaseBackup(name?: string): Promise<DatabaseRestoreResult> {
  if (!backgroundWriters) return restoreDatabaseBackupSync(name)
  await backgroundWriters.suspend()
  databaseSwapInProgress = true
  try {
    return restoreDatabaseBackupSync(name)
  } finally {
    databaseSwapInProgress = false
    backgroundWriters.resume()
  }
}

// Booting from here would run persistAllData before the module-level state
// declared further down (the FTS schema handle above all) is initialised, which
// is a temporal-dead-zone crash on a fresh data directory. The call sits at the
// end of the file instead.

// The shared in-memory state: reads return it directly, mutations apply to it
// and reach the database through the persist helpers above.
function loadData(_readOnly = false): AppData {
  return data
}

// --- Recently deleted (in-app recycle bin) ---
// Deleting a video moves the file to the Windows recycle bin and purges its
// cache files, but the metadata travels into this stash: a one-click restore
// re-registers the file and reinstates tags, rating, watch progress and
// collection membership (the path-derived video id stays stable).
// One stashed watch row per profile: deleting a video hides it from every
// member, and restoring brings each member's progress back.
export interface StashedWatch {
  profileId: string
  position: number
  duration: number
  watched: boolean
  lastPlayedAt: number
}

export interface StashedProfileMeta {
  profileId: string
  rating?: number
  favorite?: boolean
}

export interface DeletedVideoRecord {
  videoId: string
  path: string
  name: string
  size: number
  deletedAt: number
  meta: VideoMeta | null
  tagIds: string[]
  // Legacy single-profile stash (pre-profile rows and old exports). Kept so
  // a restore of an old record still lands in the default profile.
  watch: WatchState | null
  watches: StashedWatch[]
  // The per-profile rating/favorite overrides that died with the video; a
  // restore reinstates them for the members that still exist.
  profileMetas: StashedProfileMeta[]
  collectionIds: string[]
}

// The stash `watch` column carries either the legacy single WatchState object
// or this build's per-profile array. Parsing accepts both forever: rows
// written before the profile migration stay restorable without a schema
// migration of their own.
function parseStashedWatch(raw: string | null): { watch: WatchState | null; watches: StashedWatch[] } {
  if (!raw) return { watch: null, watches: [] }
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return {
        watch: null,
        watches: parsed.filter((entry: unknown): entry is StashedWatch =>
          !!entry && typeof entry === 'object' && typeof (entry as StashedWatch).profileId === 'string'
          && typeof (entry as StashedWatch).position === 'number'),
      }
    }
    if (parsed && typeof parsed === 'object' && typeof (parsed as WatchState).position === 'number') {
      return { watch: parsed as WatchState, watches: [] }
    }
  } catch { /* a corrupt stash row restores without progress */ }
  return { watch: null, watches: [] }
}

function loadRecentlyDeleted(): void {
  recentlyDeleted = (db.prepare(
    'SELECT video_id, path, name, size, deleted_at, meta, tag_ids, watch, profile_meta, collection_ids FROM recently_deleted'
  ).all() as Array<{
    video_id: string; path: string; name: string; size: number; deleted_at: number;
    meta: string | null; tag_ids: string; watch: string | null; profile_meta: string | null; collection_ids: string
  }>).map(row => {
    const stashed = parseStashedWatch(row.watch)
    let profileMetas: StashedProfileMeta[] = []
    if (row.profile_meta) {
      try {
        const parsed = JSON.parse(row.profile_meta)
        if (Array.isArray(parsed)) {
          profileMetas = parsed.filter((entry: unknown): entry is StashedProfileMeta =>
            !!entry && typeof entry === 'object' && typeof (entry as StashedProfileMeta).profileId === 'string')
        }
      } catch { /* a corrupt stash row restores without overrides */ }
    }
    return {
      videoId: row.video_id,
      path: row.path,
      name: row.name,
      size: row.size,
      deletedAt: row.deleted_at,
      meta: row.meta ? JSON.parse(row.meta) : null,
      tagIds: JSON.parse(row.tag_ids) as string[],
      watch: stashed.watch,
      watches: stashed.watches,
      profileMetas,
      collectionIds: JSON.parse(row.collection_ids) as string[],
    }
  }).sort((a, b) => b.deletedAt - a.deletedAt)
}

const upsertDeletedRow = () => db.prepare(
  'INSERT INTO recently_deleted (video_id, path, name, size, deleted_at, meta, tag_ids, watch, profile_meta, collection_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
  + 'ON CONFLICT(video_id) DO UPDATE SET path = excluded.path, name = excluded.name, size = excluded.size, deleted_at = excluded.deleted_at, '
  + 'meta = excluded.meta, tag_ids = excluded.tag_ids, watch = excluded.watch, profile_meta = excluded.profile_meta, collection_ids = excluded.collection_ids'
)

// The stash column keeps this build's per-profile array. The legacy single
// object stays on records that have not been rewritten yet (parseStashedWatch
// reads both shapes).
function stashWatchJson(record: DeletedVideoRecord): string | null {
  if (record.watches.length > 0) return JSON.stringify(record.watches)
  return record.watch ? JSON.stringify(record.watch) : null
}

function persistDeletedRecord(record: DeletedVideoRecord): void {
  guardedPersist(() => upsertDeletedRow().run(
    record.videoId, record.path, record.name, record.size, record.deletedAt,
    record.meta ? JSON.stringify(record.meta) : null,
    JSON.stringify(record.tagIds),
    stashWatchJson(record),
    record.profileMetas.length > 0 ? JSON.stringify(record.profileMetas) : null,
    JSON.stringify(record.collectionIds),
  ))
}

function deleteDeletedRow(videoId: string): void {
  guardedPersist(() => db.prepare('DELETE FROM recently_deleted WHERE video_id = ?').run(videoId))
}

// Stash metadata for a video that is about to be recycled.
function stashDeletedVideo(data: AppData, video: VideoInfo): void {
  const collectionIds = (data.collections ?? [])
    .filter(collection => collection.items.some(item => item.videoId === video.id))
    .map(collection => collection.id)
  // Every member's progress and rating/favorite overrides go into the stash:
  // the deletion is library-wide (the file is gone for everyone), so the
  // restore must bring all of it back.
  const watches: StashedWatch[] = []
  for (const [key, watch] of Object.entries(data.watchState)) {
    const parsed = parseWatchKey(key)
    if (!parsed || parsed.videoId !== video.id) continue
    watches.push({ profileId: parsed.profileId, ...watch })
  }
  const profileMetas: StashedProfileMeta[] = []
  for (const [key, override] of Object.entries(data.profileVideoMeta)) {
    const parsed = parseWatchKey(key)
    if (!parsed || parsed.videoId !== video.id) continue
    profileMetas.push({ profileId: parsed.profileId, ...override })
  }
  const record: DeletedVideoRecord = {
    videoId: video.id,
    path: video.path,
    name: video.name,
    size: video.size,
    deletedAt: Date.now(),
    meta: data.videoMeta[video.id] ?? null,
    tagIds: data.videoTags[video.id] ?? [],
    watch: null,
    watches,
    profileMetas,
    collectionIds,
  }
  recentlyDeleted = [record, ...recentlyDeleted.filter(entry => entry.videoId !== video.id)]
  persistDeletedRecord(record)
}

const defaultMeta: VideoMeta = { rating: 0, country: '', scene: '', person: '' }
function deleteSnapshotRow(videoId: string): void {
  guardedPersist(() => db.prepare('DELETE FROM library_snapshot WHERE video_id = ?').run(videoId))
}

// A permanent delete must not survive in the daily backups either: open each
// backup and drop every row referencing the video. One backup at a time — the
// caller yields to the event loop between files so a large history never blocks
// video streaming for seconds. Best-effort: a backup that cannot be opened is
// skipped and logged.
function scrubOneBackup(name: string, byId: string[]): boolean {
  let backupDb: Database.Database | null = null
  try {
    backupDb = new Database(path.join(DATA_DIR, name))
    // better-sqlite3 only expands a bound array for an `IN (?)` placeholder; a
    // bare `= ?` throws RangeError on more than one value. Build one explicit
    // placeholder per id so a multi-video permanent delete really lands in
    // every backup instead of being swallowed by the catch below.
    const placeholders = byId.map(() => '?').join(', ')
    // Older backups predate later tables (play_events, face_suppressed...).
    // A DELETE against a missing table throws, which rolled the whole
    // transaction back: the video then stayed in every such backup while the
    // UI claimed it was unrecoverable. Scrub only the tables this file has.
    const hasTable = backupDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    // Bind the transaction to a local before running it, like persistTags():
    // calling backupDb.transaction(fn)(...) as one expression leaves the body
    // with no reachable bindings for the placeholders under the test
    // harness, and the deletes would silently never run.
    const scrubBackup = backupDb.transaction(() => {
      if (hasTable.get('face_merge_history')) {
        deleteVideoMergeHistory(backupDb!, byId)
      }
      for (const table of ['video_meta', 'video_tags', 'watch_state', 'face_processed', 'face_suppressed', 'library_snapshot', 'play_events', 'faces', 'collection_items', 'profile_video_meta']) {
        if (!hasTable.get(table)) continue
        backupDb!.prepare(`DELETE FROM ${table} WHERE video_id IN (${placeholders})`).run(...byId)
      }
    })
    scrubBackup()
    return true
  } catch (err) {
    console.error('[backup scrub]', name, err instanceof Error ? err.message : err)
    return false
  } finally {
    // Windows refuses to rename or delete a file whose handle is still open;
    // a leaked handle here would also wedge pruneDbBackups and let data/
    // grow without bound.
    try { backupDb?.close() } catch { /* already closed */ }
  }
}

function scrubVideoFromBackups(videoIds: string[]): number {
  if (!videoIds.length) return 0
  const byId = [...new Set(videoIds)]
  let scrubbed = 0
  for (const name of listDbBackups()) if (scrubOneBackup(name, byId)) scrubbed++
  return scrubbed
}

// Serial background scrub: the destructive request only enqueues the ids and
// reports how many backups will be touched, while the worker walks them one at
// a time on setImmediate so streaming requests interleave instead of stalling.
let backgroundScrubEnabled = false
export function enableBackgroundBackupScrub(): void { backgroundScrubEnabled = true }
const pendingScrubs: string[][] = []
let scrubPumpRunning = false
const scrubStatus = { running: false, queued: 0, scrubbed: 0, lastError: null as string | null }
export function getBackupScrubStatus(): { running: boolean; queued: number; scrubbed: number; lastError: string | null } {
  return { ...scrubStatus }
}

function pumpBackupScrub(): void {
  if (scrubPumpRunning || pendingScrubs.length === 0) return
  scrubPumpRunning = true
  scrubStatus.running = true
  void (async () => {
    while (pendingScrubs.length) {
      const ids = pendingScrubs.shift()!
      scrubStatus.queued = pendingScrubs.length
      const byId = [...new Set(ids)]
      try {
        for (const name of listDbBackups()) {
          // One backup per tick: a several-hundred-MB history must not hold the
          // event loop for the whole batch.
          await new Promise<void>(resolve => setImmediate(resolve))
          if (scrubOneBackup(name, byId)) scrubStatus.scrubbed++
        }
      } catch (err) {
        scrubStatus.lastError = err instanceof Error ? err.message : String(err)
      }
    }
  })().finally(() => {
    scrubPumpRunning = false
    scrubStatus.running = false
  })
}

// Returns the number of backups that will be scrubbed. The VM test harness
// never enables the background worker, so tests keep the synchronous,
// immediately-verifiable behavior; the real listener queues instead.
function queueBackupScrub(videoIds: string[]): number {
  if (!videoIds.length) return 0
  if (!backgroundScrubEnabled) return scrubVideoFromBackups(videoIds)
  const count = listDbBackups().length
  pendingScrubs.push([...videoIds])
  scrubStatus.queued = pendingScrubs.length
  pumpBackupScrub()
  return count
}


export function seedState(next: AppData): void {
  const normalized = applyDataMigrations(JSON.parse(JSON.stringify(next)))
  persistAllData(normalized)
  data = loadAllData()
  refreshWatchFacetSignatures()
}

// Accessors for module-private state that domain modules must read or replace
// wholesale (import restore, recycle-bin stash) without breaking the
// single-writer model of the in-memory state.
export function getRecentlyDeleted(): DeletedVideoRecord[] { return recentlyDeleted }
export function setRecentlyDeleted(list: DeletedVideoRecord[]): void { recentlyDeleted = list }
export function replaceState(next: AppData): void {
  data = next
  refreshWatchFacetSignatures()
  lastBackupCheckAt = Date.now()
  startWalCheckpointTimer()
}
export function getState(): AppData { return data }
export function reloadData(): void {
  data = loadAllData()
  refreshWatchFacetSignatures()
}
export function execSql(sql: string, ...params: unknown[]): unknown { return db.prepare(sql).run(...params) }
export function selectSql<T>(sql: string, ...params: unknown[]): T[] { return db.prepare(sql).all(...params) as T[] }

// Runs fn inside one transaction. Callers that loop over the per-row persist*
// helpers (which each open their own transaction) wrap the loop here: nested
// transactions degrade to savepoints, so the batch either lands whole or not
// at all — a crash mid-loop can no longer leave half a batch in the database.
export function withDbTransaction<T>(fn: () => T): T {
  const run = db.transaction(fn)
  return run()
}
// Scalar settings live in the same table as the list settings; domain modules
// persist through here instead of touching the database handle directly.
export function persistSettingScalar(key: string, value: unknown): void {
  guardedPersist(() => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  })
  maybeAutoBackupDatabase()
}

// Read counterpart for settings a domain module owns without a place in the
// AppData shape (e.g. dismissed merge suggestions).
export function getSettingValue<T>(key: string, fallback: T): T {
  return readSettingScalar(key, fallback)
}

// Cheap directory census for the backup manifest and the settings-page cache
// panel: file counts and total bytes per derived-asset directory. The walk is
// one sync stat per cached file — milliseconds on an idle machine, seconds on
// a loaded one — and the settings panel polls this endpoint, so the result is
// memoized briefly. Backups read a census at most a few seconds stale, which
// is fine for an informational manifest.
const CACHE_STATS_TTL_MS = 5000

// The HLS tree is two levels deep now (master + one directory per ladder
// variant), so the census has to recurse; the other caches simply have no
// subdirectories and pay the same cost as before.
function countFilesRecursive(dir: string, stats: { files: number; bytes: number }): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      countFilesRecursive(full, stats)
      continue
    }
    try {
      const stat = fs.statSync(full)
      if (stat.isFile()) { stats.files++; stats.bytes += stat.size }
    } catch { /* vanished mid-walk */ }
  }
}

export function collectCacheStats(): Record<string, { files: number; bytes: number }> {
  if (cacheStatsMemo && Date.now() - cacheStatsMemo.at < CACHE_STATS_TTL_MS) return cacheStatsMemo.stats
  const stats: Record<string, { files: number; bytes: number }> = {}
  for (const [name, dir] of [
    ['thumbnails', THUMB_DIR], ['faces', FACES_DIR], ['remuxed', REMUX_DIR],
  ] as Array<[string, string]>) {
    stats[name] = { files: 0, bytes: 0 }
    try {
      for (const entry of fs.readdirSync(dir)) {
        try {
          const stat = fs.statSync(path.join(dir, entry))
          if (stat.isFile()) { stats[name].files++; stats[name].bytes += stat.size }
        } catch { /* vanished mid-walk */ }
      }
    } catch { /* no dir yet */ }
  }
  // Shots live one directory per video; HLS one directory per video (holding
  // the master plus one subdirectory per ladder variant); subtitles one
  // directory per video as well.
  for (const [name, dir] of [
    ['shots', SHOTS_DIR], ['hls', HLS_DIR], ['subtitles', SUBTITLE_DIR], ['metadata', METADATA_DIR],
  ] as Array<[string, string]>) {
    stats[name] = { files: 0, bytes: 0 }
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        countFilesRecursive(path.join(dir, entry.name), stats[name])
      }
    } catch { /* no dir yet */ }
  }
  // Models are not a rebuildable cache: they are the ~191 MB ONNX download an
  // offline machine cannot fetch again. They are counted here so the restore
  // manifest reports them missing instead of silently implying that a cache
  // rebuild is enough. The packs are nested one level deep.
  stats.models = { files: 0, bytes: 0 }
  const walkModels = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) { walkModels(target); continue }
      try {
        const stat = fs.statSync(target)
        if (stat.isFile()) { stats.models.files++; stats.models.bytes += stat.size }
      } catch { /* vanished mid-walk */ }
    }
  }
  try { walkModels(MODELS_DIR) } catch { /* no models dir (first run / never downloaded) */ }
  cacheStatsMemo = { stats, at: Date.now() }
  return stats
}

// The memoized census can be up to 5s stale — fine for an informational
// panel, wrong at the one moment cache state actually changes on purpose:
// right after a restore, the manifest diff must see the caches as they are
// NOW, not as the pre-restore poll remembered them.
export function collectCacheStatsFresh(): Record<string, { files: number; bytes: number }> {
  cacheStatsMemo = null
  return collectCacheStats()
}
export function resetBackupCheckGate(): void { lastBackupCheckAt = 0 }

// Tests and shutdown sequences need to observe the asynchronous snapshot the
// gate just launched; production callers never wait for it.
export async function waitForPendingAutoBackup(): Promise<void> {
  // The gate launches its snapshot from a setImmediate callback, so a caller
  // that has just observed the write may still arrive before that callback.
  await new Promise<void>(resolve => setImmediate(resolve))
  while (pendingAutoBackup) {
    const current = pendingAutoBackup
    await current.then(() => undefined, () => undefined)
    if (pendingAutoBackup === current) { pendingAutoBackup = null; return }
  }
}

// Callers that just changed the derived caches (eviction, rebuilds) reset the
// memo so the next census reflects reality immediately.
export function resetCacheStatsMemo(): void { cacheStatsMemo = null }

// Remove every per-profile row of one video from the in-memory maps (watch
// progress of all members + profile rating/favorite overrides). The database
// side is handled by persistVideoPurge / persistVideoMigration.
export function purgeVideoProfileRows(data: AppData, videoId: string): void {
  for (const key of Object.keys(data.watchState)) {
    const parsed = parseWatchKey(key)
    if (parsed?.videoId === videoId) delete data.watchState[key]
  }
  for (const key of Object.keys(data.profileVideoMeta)) {
    const parsed = parseWatchKey(key)
    if (parsed?.videoId === videoId) delete data.profileVideoMeta[key]
  }
}

// True when any profile still holds a row for the video — the "residual data"
// check for interrupted batch recovery, which used to be a plain map lookup.
export function hasProfileRowsForVideo(data: AppData, videoId: string): boolean {
  for (const key of Object.keys(data.watchState)) {
    if (parseWatchKey(key)?.videoId === videoId) return true
  }
  for (const key of Object.keys(data.profileVideoMeta)) {
    if (parseWatchKey(key)?.videoId === videoId) return true
  }
  return false
}

// --- FTS5 search prefilter ---
// The search predicate used to walk every row's lowercased haystack on each
// keystroke. That is fine for thousands of videos and painful at tens of
// thousands with mixed titles, tags and people. A trigram FTS5 table answers
// the free-text part in SQL, and the in-memory predicate still runs over the
// surviving ids, so ranking/semantics stay identical.
//
// The index is maintained incrementally: a meta/tag edit rewrites one document
// on the spot, while scans and tag renames queue a background reconciliation
// that only writes rows whose body actually changed. Queries never wait for it
// — a not-ready index returns null and the in-memory haystack answers instead.
// Pinyin keys are indexed too: without them an ASCII query would silently lose
// the pinyin matches the haystack path provides.
let ftsSchemaDb: Database.Database | null = null
let ftsReady = false
let ftsSyncing = false
let ftsSyncQueued = false

function openFtsSchema(): boolean {
  if (ftsSchemaDb === db) return true
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(video_id UNINDEXED, body, tokenize='trigram');")
    ftsSchemaDb = db
    ftsReady = false
    return true
  } catch {
    // An older SQLite without the trigram tokenizer must keep the old path.
    return false
  }
}

// Any library write that can change a document body (scan, rename, tag rename,
// restore) calls this. The actual work runs in a later tick so an HTTP request
// never pays for a whole-library pass.
export function scheduleSearchFtsSync(): void {
  if (!openFtsSchema()) return
  ftsReady = false
  // A write that lands while a pass is running must not be lost: queue one
  // more pass instead of dropping the invalidation (the running pass may have
  // already written that document).
  if (ftsSyncing) { ftsSyncQueued = true; return }
  if (ftsSyncQueued) return
  ftsSyncQueued = true
  setImmediate(() => {
    ftsSyncQueued = false
    runSearchFtsSync()
  })
}

// Documents per tick. A whole-library pass over tens of thousands of rows used
// to run as one synchronous block, stalling every request (and every playing
// video's segment response) for the duration. Slicing keeps the event loop
// responsive; searches simply keep using the in-memory haystack until the last
// slice flips ftsReady.
const FTS_SYNC_CHUNK = 400

function runSearchFtsSync(): void {
  if (!openFtsSchema()) return
  ftsSyncing = true
  const finish = (ok: boolean) => {
    ftsReady = ok
    ftsSyncing = false
    // Re-run when a write arrived mid-pass; the completed pass may predate it.
    if (ftsSyncQueued) {
      ftsSyncQueued = false
      setImmediate(runSearchFtsSync)
    }
  }
  let rows: Array<{ video_id: string; name: string }>
  let existing: Map<string, string>
  let remove: Database.Statement
  let insert: Database.Statement
  const tagNames: Record<string, string> = {}
  try {
    for (const tag of data.tags) tagNames[tag.id] = tag.name
    rows = db.prepare('SELECT DISTINCT video_id, name FROM videos').all() as Array<{ video_id: string; name: string }>
    existing = new Map(
      (db.prepare('SELECT video_id, body FROM search_fts').all() as Array<{ video_id: string; body: string }>)
        .map(row => [row.video_id, row.body] as const),
    )
    remove = db.prepare('DELETE FROM search_fts WHERE video_id = ?')
    insert = db.prepare('INSERT INTO search_fts (video_id, body) VALUES (?, ?)')
  } catch {
    finish(false)
    return
  }
  let index = 0
  const step = () => {
    try {
      const end = Math.min(index + FTS_SYNC_CHUNK, rows.length)
      const write = db.transaction(() => {
        for (; index < end; index++) {
          const row = rows[index]
          const meta = data.videoMeta[row.video_id] || defaultMeta
          const names = (data.videoTags[row.video_id] || []).map(id => tagNames[id]).filter(Boolean)
          const body = searchFtsBody(row.name, meta, names)
          // Unchanged documents are left alone: a scan that renamed one file
          // must not rewrite the whole index.
          if (existing.get(row.video_id) === body) {
            existing.delete(row.video_id)
            continue
          }
          remove.run(row.video_id)
          insert.run(row.video_id, body)
          existing.delete(row.video_id)
        }
      })
      write()
    } catch {
      finish(false)
      return
    }
    if (index < rows.length) {
      setImmediate(step)
      return
    }
    try {
      // Whatever the library no longer contains has to leave the index too.
      const stale = [...existing.keys()]
      if (stale.length > 0) {
        const purge = db.transaction(() => { for (const videoId of stale) remove.run(videoId) })
        purge()
      }
      finish(true)
    } catch {
      finish(false)
    }
  }
  step()
}

// One video changed: rewrite just its document. Falls back to the background
// pass when the index is not ready yet, so a burst of probe results cannot
// interleave a thousand single-row transactions with a full sync.
export function refreshSearchDocument(videoId: string): void {
  if (!openFtsSchema()) return
  if (!ftsReady) { scheduleSearchFtsSync(); return }
  try {
    const row = db.prepare('SELECT name FROM videos WHERE video_id = ? LIMIT 1').get(videoId) as { name: string } | undefined
    db.prepare('DELETE FROM search_fts WHERE video_id = ?').run(videoId)
    if (!row) return
    const tagNames: Record<string, string> = {}
    for (const tag of data.tags) tagNames[tag.id] = tag.name
    const meta = data.videoMeta[videoId] || defaultMeta
    const names = (data.videoTags[videoId] || []).map(id => tagNames[id]).filter(Boolean)
    db.prepare('INSERT INTO search_fts (video_id, body) VALUES (?, ?)').run(videoId, searchFtsBody(row.name, meta, names))
  } catch {
    ftsReady = false
    scheduleSearchFtsSync()
  }
}

function searchFtsBody(name: string, meta: VideoMeta, tagNames: string[]): string {
  const keys = [getPinyinKeys(name)]
  if (meta.title) keys.push(getPinyinKeys(meta.title))
  if (meta.person) keys.push(getPinyinKeys(meta.person))
  return [
    name,
    meta.title ?? '',
    meta.year ? String(meta.year) : '',
    ...(meta.cast ?? []),
    meta.studio ?? '',
    meta.synopsis ?? '',
    meta.person ?? '', meta.country ?? '', meta.scene ?? '', meta.device ?? '',
    ...tagNames,
    ...keys.flatMap(pair => [pair.full, pair.initials]),
  ].filter(Boolean).join('\n').toLowerCase()
}

// Returns the ids that contain every term, or null when the query must stay on
// the in-memory path (short terms, FTS unavailable, index still catching up).
// Callers must treat null as "no prefilter", never as "no matches".
export function searchFtsVideoIds(terms: string[]): Set<string> | null {
  // Trigram tokens are three characters wide; one- and two-character queries
  // cannot be indexed and fall back unchanged.
  if (terms.length === 0 || terms.some(term => term.length < 3)) return null
  if (!openFtsSchema()) return null
  // The index is rebuilt lazily in the background. Handing the query back to
  // the in-memory haystack while that runs keeps the first search after a
  // scan instant instead of blocking on a whole-library pass.
  if (!ftsReady) {
    scheduleSearchFtsSync()
    return null
  }
  try {
    const match = terms.map(term => `"${term.replace(/"/g, '""')}"`).join(' AND ')
    const hits = db.prepare('SELECT video_id FROM search_fts WHERE search_fts MATCH ?').all(match) as Array<{ video_id: string }>
    return new Set(hits.map(hit => hit.video_id))
  } catch {
    ftsReady = false
    scheduleSearchFtsSync()
    return null
  }
}

export {
  applyDataMigrations, looksLikeAppData, loadAllData, backupDatabaseFile, listDbBackups,
  closeDatabase, persistSetting, persistTags, persistVideoTags, persistVideoMeta, persistWatch,
  clearWatchRows, clearPlayEvents, saveLibrarySnapshot, readLibrarySnapshotRows, persistCollections, persistFaces,
  persistSuppressedFaces,
  persistVideoMigration, persistVideoPurge, persistAllData, listLegacyBackups, readLegacyAppData,
  readLegacySnapshot, renameMigratedFile, loadData, stashDeletedVideo, persistDeletedRecord,
  deleteDeletedRow, deleteSnapshotRow, scrubVideoFromBackups, queueBackupScrub, defaultMeta, DB_FILE, DATA_DIR,
  recordPlayEvent, persistWatchProgress, getPlayStats, getBackupHealth, stopWalCheckpointTimer,
  persistProfileMeta,
  // waitForPendingAutoBackup is exported inline above (duplicate export here
  // would break the bundle build).
}

// Last statement on purpose: open (or create, or restore) the database only
// after every module-level binding exists, so a fresh install cannot crash in
// the temporal dead zone of state declared further down.
initializePersistence()