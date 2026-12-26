// The shared in-memory library state and the lifecycle of the database behind
// it: open, load, checkpoint, close, the write gate, startup recovery and the
// legacy JSON migration. The persist writers live in one data-*.ts module per
// responsibility beside this file; importers reach everything through './data'.
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import type { AppData, ProfileVideoMeta, ScanPathDefault, SuppressedFace, VideoMeta, WatchState } from './types'
import { v4 as uuidv4 } from 'uuid'
import {
  DATA_DIR, DB_FILE, LEGACY_DATA_FILE, LEGACY_SNAPSHOT_FILE, DEFAULT_COUNTRIES, DEFAULT_SCENES,
  DEFAULT_PERSONS, ensureDataDir,
} from './paths'
import { FACE_ENGINE_ID } from './face-engine'
import { migrateDatabase, SchemaVersionError, LEGACY_FACE_ENGINE_ID } from './schema-migrations'
import {
  recoverInterruptedDatabaseRestore, cleanupStaleBackupArtifacts, listDbBackups, listLegacyBackups,
  resolveDbBackupPath, maybeAutoBackupDatabase, markBackupChecked, backfillBackupHealthFromDisk,
} from './data-backup'
import { databaseSwapInProgress, restoreDatabaseBackupSync } from './data-backup-restore'
import { purgeScanSnapshotsExcept, saveLibrarySnapshot } from './data-library-rows'
import { loadRecentlyDeleted, persistAllData, persistDeletedRecord, recentlyDeleted } from './data-supplemental'
import { persistVideoMetas } from './data-video-meta'
import { prunePlayEvents, refreshWatchFacetSignatures, writePlayEventRow, writeWatchRow } from './data-watch'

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

export function applyDataMigrations(data: AppData): AppData {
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
export function looksLikeAppData(data: unknown): data is AppData {
  return !!data && typeof data === 'object' &&
    (Array.isArray((data as AppData).tags) ||
      !!(data as AppData).videoMeta ||
      !!(data as AppData).watchState)
}
// --- SQLite persistence ---

// The whole AppData lives in one WAL-mode database. Every section is loaded
// into an in-memory object at startup and stays authoritative there — reads
// never touch disk. Mutations go through the persist* helpers, which live in
// the data-*.ts modules beside this file and write exactly the affected rows
// inside a transaction, so a 5-second progress report costs one upsert instead
// of rewriting the whole library.

export let db: Database.Database
export let data: AppData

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

export function loadAllData(): AppData {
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
export function stopWalCheckpointTimer(): void {
  if (walCheckpointTimer) { clearInterval(walCheckpointTimer); walCheckpointTimer = null }
}

// Flush pending WAL content and release the file handle. Exported for the
// VM-based test harness, which must close the database before deleting the
// temporary fixture directory (Windows keeps open files locked).
export function closeDatabase(): void {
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

export function guardedPersist(write: () => void): void {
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

export const upsertMetaRow = () => db.prepare('INSERT INTO video_meta (video_id, meta) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET meta = excluded.meta')
export const upsertVideoTagsRow = () => db.prepare('INSERT INTO video_tags (video_id, tags) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET tags = excluded.tags')
export const upsertWatchRow = () => db.prepare('INSERT INTO watch_state (profile_id, video_id, position, duration, watched, last_played_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(profile_id, video_id) DO UPDATE SET position = excluded.position, duration = excluded.duration, watched = excluded.watched, last_played_at = excluded.last_played_at')
export const upsertProfileMetaRow = () => db.prepare('INSERT INTO profile_video_meta (profile_id, video_id, rating, favorite) VALUES (?, ?, ?, ?) ON CONFLICT(profile_id, video_id) DO UPDATE SET rating = excluded.rating, favorite = excluded.favorite')
export const upsertFaceProcessedRow = () => db.prepare('INSERT INTO face_processed (video_id, engine) VALUES (?, ?) ON CONFLICT(video_id, engine) DO NOTHING')
export const upsertFaceRow = () => db.prepare('INSERT INTO faces (id, video_id, cluster_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET video_id = excluded.video_id, cluster_id = excluded.cluster_id, data = excluded.data')
export const upsertFaceClusterRow = () => db.prepare('INSERT INTO face_clusters (id, name, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data')
export const upsertSuppressedFaceRow = () => db.prepare('INSERT INTO face_suppressed (id, video_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET video_id = excluded.video_id, data = excluded.data')

export function persistSetting(key: 'scanPaths' | 'countries' | 'scenes' | 'persons' | 'scanPathDefaults'): void {
  guardedPersist(() => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(data[key]))
  })
  maybeAutoBackupDatabase()
}

// One progress report updates the resume position and the statistics log. A
// crash between two independent autocommits left the log missing the report
// the stored position came from, so both statements share one transaction.
// Built lazily: this module is imported before the database is opened.
let persistWatchProgressTx: ((profileId: string, videoId: string, position: number) => void) | null = null

export function runWatchProgressTx(profileId: string, videoId: string, position: number): void {
  if (!persistWatchProgressTx) {
    persistWatchProgressTx = db.transaction((pid: string, id: string, pos: number) => {
      writeWatchRow(pid, id)
      writePlayEventRow(pid, id, pos)
    })
  }
  persistWatchProgressTx(profileId, videoId, position)
}

// --- Legacy JSON migration (one-time, runs only while app-data.json exists) ---

// Backup names carry a dash-separated timestamp because ':' is illegal in
// Windows filenames; the rotation filter must match exactly that shape. The
// optional trailing -<ms> segment disambiguates two backups within one second
// (backupStampMs ignores it; ordering by name still holds).


export function readLegacyAppData(): AppData | null {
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

export function readLegacySnapshot(): Record<string, { path: string; name: string; size: number }> {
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
export function renameMigratedFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  try {
    fs.renameSync(filePath, `${filePath}.imported-${stamp}`)
  } catch (err) {
    console.error('[data] could not rename migrated file:', err instanceof Error ? err.message : err)
  }
}

export function initializePersistence(): void {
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
      throw new Error(`${firstErr.message} — update the server, or move the database aside manually to start empty`, { cause: firstErr })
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
  // The database is open, so the configured backup directory is known: take
  // the backup timestamps from the newest file on disk. They used to live only
  // in memory, and every restart read "never backed up" until the next
  // snapshot — a day away on an idle library.
  backfillBackupHealthFromDisk()
}

// Opens the database and loads the shared in-memory state. Returns true when
// the database was freshly seeded (missing/uninitialized file): the caller
// uses that signal to detect the wiped-database disaster and restore.
// `allowSeed = false` forbids creating an empty library on a rollback path —
// seeding there would write `initialized` and stop the next boot from
// auto-restoring the real backups.
export function openAndLoadDatabase(allowSeed = true): boolean {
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
  markBackupChecked()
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

// Booting from here would run persistAllData before the module-level state
// declared further down this file is initialised, which is a temporal-dead-zone
// crash on a fresh data directory. The call sits at the end of data.ts instead.

// The shared in-memory state: reads return it directly, mutations apply to it
// and reach the database through the persist helpers in the data-*.ts modules.
export function loadData(_readOnly = false): AppData {
  return data
}

export const defaultMeta: VideoMeta = { rating: 0, country: '', scene: '', person: '' }

export function seedState(next: AppData): void {
  const normalized = applyDataMigrations(JSON.parse(JSON.stringify(next)))
  persistAllData(normalized)
  data = loadAllData()
  refreshWatchFacetSignatures()
}

// Accessors for module-private state that domain modules must read or replace
// wholesale (import restore) without breaking the single-writer model of the
// in-memory state.
export function replaceState(next: AppData): void {
  data = next
  refreshWatchFacetSignatures()
  markBackupChecked()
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
