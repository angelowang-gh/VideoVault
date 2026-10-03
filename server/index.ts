import express from 'express'
import cors from 'cors'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { URL } from 'url'
import ffmpegPath from 'ffmpeg-static'
import { v4 as uuidv4 } from 'uuid'
import chokidar, { type FSWatcher } from 'chokidar'
import Database from 'better-sqlite3'

const app = express()
const PORT = 3001

app.use(cors())
// The import endpoint receives full app-data payloads (~1.7MB today and growing);
// parse it before the global 2MB json limit applies. body-parser skips when
// req._body is already set, so the global parser below stays a no-op for it.
app.use('/api/app-data/import', (req, res, next) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data import is only available to local clients' })
    return
  }
  next()
}, express.json({ limit: '32mb' }))
app.use(express.json({ limit: '2mb' }))

// Data file path. The SQLite database is the single source of truth; the two
// legacy JSON paths are only read once during the automatic migration and then
// renamed aside.
const DATA_DIR = path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'videovault.db')
const LEGACY_DATA_FILE = path.join(DATA_DIR, 'app-data.json')
const LEGACY_SNAPSHOT_FILE = path.join(DATA_DIR, 'library-snapshot.json')
const THUMB_DIR = path.join(DATA_DIR, 'thumbnails')
const FACES_DIR = path.join(DATA_DIR, 'faces')
const SHOTS_DIR = path.join(DATA_DIR, 'shots')
const REMUX_DIR = path.join(DATA_DIR, 'remuxed')
const HLS_DIR = path.join(DATA_DIR, 'hls')

// Video extensions
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm',
  '.m4v', '.mpg', '.mpeg', '.3gp', '.ts', '.vob', '.rmvb', '.rm'
])

const DEFAULT_COUNTRIES = ['China', 'USA', 'Japan', 'Korea', 'UK', 'France', 'Germany', 'India', 'Thailand', 'Other']
const DEFAULT_SCENES = ['Daily', 'Travel', 'Sports', 'Music', 'Tutorial', 'Gaming', 'Food', 'Nature', 'City', 'Other']
const DEFAULT_PERSONS = ['Other']

// --- Data persistence ---

interface Tag {
  id: string
  name: string
  color: string
}

interface VideoMeta {
  width?: number
  height?: number
  resolution?: string
  orientation?: string
  duration?: number
  durationCategory?: string
  device?: string
  rating: number
  country: string
  scene: string
  person: string
  cover?: { version: number; shotIndex: number; shotVersion: number }
}

interface FaceRecord {
  id: string
  videoId: string
  clusterId: string
  descriptor: number[]
  createdAt: number
}

interface FaceCluster {
  id: string
  name: string
  centroid: number[]
  faceIds: string[]
  createdAt: number
}

// Ordered manual lists, independent from tags: the item order is the
// playback order, so it is stored explicitly instead of being derived.
interface CollectionItem {
  videoId: string
  addedAt: number
}

interface Collection {
  id: string
  name: string
  createdAt: number
  items: CollectionItem[]
}

interface AppData {
  tags: Tag[]
  videoTags: Record<string, string[]>
  videoMeta: Record<string, VideoMeta>
  countries: string[]
  scenes: string[]
  persons: string[]
  scanPaths: string[]
  faceProcessed: Record<string, boolean>
  faces: Record<string, FaceRecord>
  faceClusters: Record<string, FaceCluster>
  watchState: Record<string, WatchState>
  collections: Collection[]
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  if (!fs.existsSync(THUMB_DIR)) {
    fs.mkdirSync(THUMB_DIR, { recursive: true })
  }
  if (!fs.existsSync(FACES_DIR)) {
    fs.mkdirSync(FACES_DIR, { recursive: true })
  }
  if (!fs.existsSync(SHOTS_DIR)) {
    fs.mkdirSync(SHOTS_DIR, { recursive: true })
  }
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
  if (!data.watchState) data.watchState = {}
  if (!data.collections) data.collections = []
  return data
}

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
const DB_BACKUP_KEEP = 5
const DB_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const DB_BACKUP_CHECK_INTERVAL_MS = 10 * 60 * 1000

let db: Database.Database
let data: AppData
let lastBackupCheckAt = 0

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
  video_id TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS faces (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  cluster_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS face_clusters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS watch_state (
  video_id TEXT PRIMARY KEY,
  position REAL NOT NULL,
  duration REAL NOT NULL,
  watched INTEGER NOT NULL,
  last_played_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_items (
  collection_id TEXT NOT NULL,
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
  collection_ids TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS library_snapshot (
  video_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL
);
`

function openDatabase(): Database.Database {
  const opened = new Database(DB_FILE)
  opened.pragma('journal_mode = WAL')
  // NORMAL under WAL keeps durability across application crashes while
  // avoiding an fsync per progress report; a power loss may lose only the
  // last transactions, never corrupt the database.
  opened.pragma('synchronous = NORMAL')
  opened.exec(DB_SCHEMA)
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
  for (const row of db.prepare('SELECT video_id FROM face_processed').all() as Array<{ video_id: string }>) {
    faceProcessed[row.video_id] = true
  }
  const faces: AppData['faces'] = {}
  for (const row of db.prepare('SELECT data FROM faces').all() as Array<{ data: string }>) {
    try {
      const face = JSON.parse(row.data)
      if (face && typeof face.id === 'string') faces[face.id] = face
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
  for (const row of db.prepare('SELECT video_id, position, duration, watched, last_played_at FROM watch_state').all() as Array<{ video_id: string; position: number; duration: number; watched: number; last_played_at: number }>) {
    watchState[row.video_id] = { position: row.position, duration: row.duration, watched: row.watched !== 0, lastPlayedAt: row.last_played_at }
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
    faceProcessed,
    faces,
    faceClusters,
    watchState,
    collections,
  })
}

// Backups copy the database file after a checkpoint so the snapshot is always
// self-contained; WAL recovery data never matters for a backup.
function backupDatabaseFile(): string | null {
  if (!fs.existsSync(DB_FILE)) return null
  ensureDataDir()
  db.pragma('wal_checkpoint(TRUNCATE)')
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = `${DB_FILE}.bak-${stamp}`
  fs.copyFileSync(DB_FILE, backupPath)
  const backups = listDbBackups()
  while (backups.length > DB_BACKUP_KEEP) {
    try { fs.unlinkSync(path.join(DATA_DIR, backups.shift()!)) } catch { /* already gone */ }
  }
  return backupPath
}

function maybeAutoBackupDatabase(): void {
  const now = Date.now()
  if (now - lastBackupCheckAt < DB_BACKUP_CHECK_INTERVAL_MS) return
  lastBackupCheckAt = now
  const backups = listDbBackups()
  if (backups.length) {
    const stamp = backups[backups.length - 1].slice('videovault.db.bak-'.length)
    const [y, mo, d, h, mi, s] = stamp.split('-').map(Number)
    // The stamp is UTC but parses as local time; the few hours of skew do not
    // matter to a 24h cadence.
    const age = now - new Date(y, mo - 1, d, h, mi, s).getTime()
    if (age < DB_BACKUP_INTERVAL_MS) return
  }
  try {
    backupDatabaseFile()
  } catch (err) {
    // A failed snapshot must never block the persist itself.
    console.error('[data] auto-backup failed:', err)
  }
}

// Flush pending WAL content and release the file handle. Exported for the
// VM-based test harness, which must close the database before deleting the
// temporary fixture directory (Windows keeps open files locked).
function closeDatabase(): void {
  try { db.pragma('wal_checkpoint(TRUNCATE)') } catch { /* already closed */ }
  try { db.close() } catch { /* already closed */ }
}

if (typeof module !== 'undefined' && module && typeof (module as { exports?: Record<string, unknown> }).exports === 'object') {
  (module as { exports: Record<string, unknown> }).exports.__closeDatabase = closeDatabase
  ;(module as { exports: Record<string, unknown> }).exports.__test = {
    backupDatabaseFile, listDbBackups, closeDatabase,
    getState: (): AppData => data,
    getSnapshot: () => readLibrarySnapshotRows(),
    // Raw escape hatch for test fixtures that must plant values JSON cannot
    // carry (e.g. Infinity descriptors), followed by a memory reload.
    exec: (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params),
    reload: () => { data = loadAllData() },
    // Simulates time passing so a persist re-evaluates the daily backup gate.
    resetBackupCheckGate: () => { lastBackupCheckAt = 0 },
    // Test seeding: replaces every table and the in-memory state in one
    // transaction, like an import. Values JSON cannot represent (Infinity)
    // are normalized exactly like a real restart would.
    setState: (next: AppData) => {
      const normalized = applyDataMigrations(JSON.parse(JSON.stringify(next)))
      persistAllData(normalized)
      data = loadAllData()
    },
    DB_FILE,
    DATA_DIR,
    // Lets the HLS tests shrink the abandoned-transcode idle window.
    hlsSetIdleMs: (ms: number) => { hlsIdleMs = ms },
    // Test teardown: kill every running transcode, then wait until their
    // close handlers released the processes (Windows locks the fixture dir
    // while an ffmpeg child is alive).
    hlsStopAll: () => {
      for (const job of [...hlsJobs.values()]) abandonHlsJob(job, 'Server stopped')
    },
    hlsWaitIdle: async () => {
      while (hlsJobs.size > 0) await new Promise(resolve => setTimeout(resolve, 100))
    },
  }
}

// --- Persist helpers ---

const upsertMetaRow = () => db.prepare('INSERT INTO video_meta (video_id, meta) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET meta = excluded.meta')
const upsertVideoTagsRow = () => db.prepare('INSERT INTO video_tags (video_id, tags) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET tags = excluded.tags')
const upsertWatchRow = () => db.prepare('INSERT INTO watch_state (video_id, position, duration, watched, last_played_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET position = excluded.position, duration = excluded.duration, watched = excluded.watched, last_played_at = excluded.last_played_at')
const upsertFaceProcessedRow = () => db.prepare('INSERT INTO face_processed (video_id) VALUES (?) ON CONFLICT(video_id) DO NOTHING')
const upsertFaceRow = () => db.prepare('INSERT INTO faces (id, video_id, cluster_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET video_id = excluded.video_id, cluster_id = excluded.cluster_id, data = excluded.data')
const upsertFaceClusterRow = () => db.prepare('INSERT INTO face_clusters (id, name, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data')

function persistSetting(key: 'scanPaths' | 'countries' | 'scenes' | 'persons'): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(data[key]))
  maybeAutoBackupDatabase()
}

function persistTags(): void {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM tags').run()
    const insert = db.prepare('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)')
    for (const tag of data.tags) insert.run(tag.id, tag.name, tag.color)
  })
  write()
  maybeAutoBackupDatabase()
}

function persistVideoTags(videoId: string): void {
  // The row exists whenever the key does, even for an empty tag list, so an
  // explicit "no tags" survives reloads exactly like the legacy JSON shape.
  const tags = data.videoTags[videoId]
  if (tags) {
    upsertVideoTagsRow().run(videoId, JSON.stringify(tags))
  } else {
    db.prepare('DELETE FROM video_tags WHERE video_id = ?').run(videoId)
  }
}

function persistVideoMeta(videoId: string): void {
  const meta = data.videoMeta[videoId]
  if (meta) upsertMetaRow().run(videoId, JSON.stringify(meta))
  else db.prepare('DELETE FROM video_meta WHERE video_id = ?').run(videoId)
}

function persistWatch(videoId: string): void {
  const watch = data.watchState[videoId]
  if (watch) {
    upsertWatchRow().run(videoId, watch.position, watch.duration, watch.watched ? 1 : 0, watch.lastPlayedAt)
  } else {
    db.prepare('DELETE FROM watch_state WHERE video_id = ?').run(videoId)
  }
}

function clearWatchRows(): void {
  db.prepare('DELETE FROM watch_state').run()
}

// Replace the whole library snapshot table from the given map.
function saveLibrarySnapshot(snapshot: Record<string, { path: string; name: string; size: number }>): void {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM library_snapshot').run()
    const insert = db.prepare('INSERT INTO library_snapshot (video_id, path, name, size) VALUES (?, ?, ?, ?)')
    for (const [videoId, entry] of Object.entries(snapshot)) insert.run(videoId, entry.path, entry.name, entry.size)
  })
  write()
}

function readLibrarySnapshotRows(): Record<string, { path: string; name: string; size: number }> {
  const snapshot: Record<string, { path: string; name: string; size: number }> = {}
  for (const row of db.prepare('SELECT video_id, path, name, size FROM library_snapshot').all() as Array<{ video_id: string; path: string; name: string; size: number }>) {
    snapshot[row.video_id] = { path: row.path, name: row.name, size: row.size }
  }
  return snapshot
}

function persistCollections(): void {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM collections').run()
    db.prepare('DELETE FROM collection_items').run()
    const insertCollection = db.prepare('INSERT INTO collections (id, name, created_at, position) VALUES (?, ?, ?, ?)')
    const insertItem = db.prepare('INSERT INTO collection_items (collection_id, video_id, position, added_at) VALUES (?, ?, ?, ?)')
    data.collections.forEach((collection, index) => {
      insertCollection.run(collection.id, collection.name, collection.createdAt, index)
      collection.items.forEach((item, itemIndex) => {
        insertItem.run(collection.id, item.videoId, itemIndex, item.addedAt)
      })
    })
  })
  write()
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
    if (data.faceProcessed[videoId]) upsertFaceProcessedRow().run(videoId)
    else db.prepare('DELETE FROM face_processed WHERE video_id = ?').run(videoId)
  }
})

function persistFaces(faceIds: Iterable<string>, clusterIds: Iterable<string>, processedVideoIds: Iterable<string>): void {
  persistFacesTx()(faceIds, clusterIds, processedVideoIds)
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
  db.prepare('DELETE FROM watch_state WHERE video_id = ?').run(oldId)
  const watch = data.watchState[newId]
  if (watch) upsertWatchRow().run(newId, watch.position, watch.duration, watch.watched ? 1 : 0, watch.lastPlayedAt)
  db.prepare('DELETE FROM face_processed WHERE video_id = ?').run(oldId)
  if (data.faceProcessed[newId]) upsertFaceProcessedRow().run(newId)
  db.prepare('UPDATE faces SET video_id = ? WHERE video_id = ?').run(newId, oldId)
  db.prepare('UPDATE collection_items SET video_id = ? WHERE video_id = ?').run(newId, oldId)
})

function persistVideoMigration(oldId: string, newId: string): void {
  persistVideoMigrationTx()(oldId, newId)
}

// Remove every persisted trace of a deleted video. Caller has already applied
// the memory-side purge (purgeVideoData).
const persistVideoPurgeTx = () => db.transaction((videoId: string, affectedClusterIds: string[]) => {
  for (const table of ['video_meta', 'video_tags', 'watch_state', 'face_processed']) {
    db.prepare(`DELETE FROM ${table} WHERE video_id = ?`).run(videoId)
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

function persistVideoPurge(videoId: string, affectedClusterIds: string[]): void {
  persistVideoPurgeTx()(videoId, affectedClusterIds)
  persistCollections()
}

// Replace every table from an AppData-shaped object (import + legacy JSON
// migration). Runs in one transaction so an interrupted import leaves the
// previous state untouched.
function persistAllData(next: AppData): void {
  const write = db.transaction(() => {
    // library_snapshot is deliberately untouched: the snapshot tracks the last
    // on-disk scan and is independent of the imported metadata, exactly like
    // the legacy import never rewrote library-snapshot.json.
    for (const table of ['settings', 'tags', 'video_tags', 'video_meta', 'face_processed', 'faces', 'face_clusters', 'watch_state', 'collections', 'collection_items']) {
      db.prepare(`DELETE FROM ${table}`).run()
    }
    const insertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    insertSetting.run('scanPaths', JSON.stringify(next.scanPaths))
    insertSetting.run('countries', JSON.stringify(next.countries))
    insertSetting.run('scenes', JSON.stringify(next.scenes))
    insertSetting.run('persons', JSON.stringify(next.persons))
    const insertTag = db.prepare('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)')
    for (const tag of next.tags) insertTag.run(tag.id, tag.name, tag.color)
    const insertVideoTag = db.prepare('INSERT INTO video_tags (video_id, tags) VALUES (?, ?)')
    for (const [videoId, tagIds] of Object.entries(next.videoTags)) {
      insertVideoTag.run(videoId, JSON.stringify(tagIds))
    }
    const insertMeta = db.prepare('INSERT INTO video_meta (video_id, meta) VALUES (?, ?)')
    for (const [videoId, meta] of Object.entries(next.videoMeta)) insertMeta.run(videoId, JSON.stringify(meta))
    const insertProcessed = db.prepare('INSERT INTO face_processed (video_id) VALUES (?)')
    for (const videoId of Object.keys(next.faceProcessed)) insertProcessed.run(videoId)
    const insertFace = db.prepare('INSERT INTO faces (id, video_id, cluster_id, data) VALUES (?, ?, ?, ?)')
    for (const face of Object.values(next.faces)) {
      insertFace.run(face.id, face.videoId, face.clusterId, JSON.stringify(face))
    }
    const insertCluster = db.prepare('INSERT INTO face_clusters (id, name, data) VALUES (?, ?, ?)')
    for (const cluster of Object.values(next.faceClusters)) {
      insertCluster.run(cluster.id, cluster.name, JSON.stringify(cluster))
    }
    const insertWatch = db.prepare('INSERT INTO watch_state (video_id, position, duration, watched, last_played_at) VALUES (?, ?, ?, ?, ?)')
    for (const [videoId, watch] of Object.entries(next.watchState)) {
      insertWatch.run(videoId, watch.position, watch.duration, watch.watched ? 1 : 0, watch.lastPlayedAt)
    }
    const insertCollection = db.prepare('INSERT INTO collections (id, name, created_at, position) VALUES (?, ?, ?, ?)')
    const insertItem = db.prepare('INSERT INTO collection_items (collection_id, video_id, position, added_at) VALUES (?, ?, ?, ?)')
    next.collections.forEach((collection, index) => {
      insertCollection.run(collection.id, collection.name, collection.createdAt, index)
      collection.items.forEach((item, itemIndex) => {
        insertItem.run(collection.id, item.videoId, itemIndex, item.addedAt)
      })
    })
    db.prepare("INSERT INTO settings (key, value) VALUES ('initialized', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
  })
  write()
}

// --- Legacy JSON migration (one-time, runs only while app-data.json exists) ---

// Backup names carry a dash-separated timestamp because ':' is illegal in
// Windows filenames; the rotation filter must match exactly that shape.
const DB_BACKUP_NAME_RE = /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/
const LEGACY_BACKUP_NAME_RE = /^app-data\.json\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

function listDbBackups(): string[] {
  if (!fs.existsSync(DATA_DIR)) return []
  return fs.readdirSync(DATA_DIR).filter(name => DB_BACKUP_NAME_RE.test(name)).sort()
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
  db = openDatabase()
  const hasInitialized = !!db.prepare("SELECT value FROM settings WHERE key = 'initialized'").get()
  if (!hasInitialized) {
    const legacy = readLegacyAppData()
    if (legacy) {
      persistAllData(legacy)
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
        watchState: {},
        collections: [],
      })
      persistAllData(seed)
    }
  }
  data = loadAllData()
  loadRecentlyDeleted()
  lastBackupCheckAt = Date.now()
}

initializePersistence()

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
interface DeletedVideoRecord {
  videoId: string
  path: string
  name: string
  size: number
  deletedAt: number
  meta: VideoMeta | null
  tagIds: string[]
  watch: WatchState | null
  collectionIds: string[]
}

function loadRecentlyDeleted(): void {
  recentlyDeleted = (db.prepare(
    'SELECT video_id, path, name, size, deleted_at, meta, tag_ids, watch, collection_ids FROM recently_deleted'
  ).all() as Array<{
    video_id: string; path: string; name: string; size: number; deleted_at: number;
    meta: string | null; tag_ids: string; watch: string | null; collection_ids: string
  }>).map(row => ({
    videoId: row.video_id,
    path: row.path,
    name: row.name,
    size: row.size,
    deletedAt: row.deleted_at,
    meta: row.meta ? JSON.parse(row.meta) : null,
    tagIds: JSON.parse(row.tag_ids) as string[],
    watch: row.watch ? JSON.parse(row.watch) : null,
    collectionIds: JSON.parse(row.collection_ids) as string[],
  })).sort((a, b) => b.deletedAt - a.deletedAt)
}

const upsertDeletedRow = () => db.prepare(
  'INSERT INTO recently_deleted (video_id, path, name, size, deleted_at, meta, tag_ids, watch, collection_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) '
  + 'ON CONFLICT(video_id) DO UPDATE SET path = excluded.path, name = excluded.name, size = excluded.size, deleted_at = excluded.deleted_at, '
  + 'meta = excluded.meta, tag_ids = excluded.tag_ids, watch = excluded.watch, collection_ids = excluded.collection_ids'
)

function persistDeletedRecord(record: DeletedVideoRecord): void {
  upsertDeletedRow().run(
    record.videoId, record.path, record.name, record.size, record.deletedAt,
    record.meta ? JSON.stringify(record.meta) : null,
    JSON.stringify(record.tagIds),
    record.watch ? JSON.stringify(record.watch) : null,
    JSON.stringify(record.collectionIds),
  )
}

function deleteDeletedRow(videoId: string): void {
  db.prepare('DELETE FROM recently_deleted WHERE video_id = ?').run(videoId)
}

// Stash metadata for a video that is about to be recycled.
function stashDeletedVideo(data: AppData, video: VideoInfo): void {
  const collectionIds = (data.collections ?? [])
    .filter(collection => collection.items.some(item => item.videoId === video.id))
    .map(collection => collection.id)
  const record: DeletedVideoRecord = {
    videoId: video.id,
    path: video.path,
    name: video.name,
    size: video.size,
    deletedAt: Date.now(),
    meta: data.videoMeta[video.id] ?? null,
    tagIds: data.videoTags[video.id] ?? [],
    watch: data.watchState[video.id] ?? null,
    collectionIds,
  }
  recentlyDeleted = [record, ...recentlyDeleted.filter(entry => entry.videoId !== video.id)]
  persistDeletedRecord(record)
}

// --- Helpers ---

function generateVideoId(filePath: string): string {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

// Mirror of the frontend duration classifier, used when the server fills
// in duration itself (e.g. during device probing).
function classifyDuration(seconds: number): string {
  const minutes = seconds / 60
  if (minutes < 1) return '<1min'
  if (minutes < 5) return '1-5min'
  if (minutes < 10) return '5-10min'
  if (minutes < 30) return '10-30min'
  if (minutes < 60) return '30-60min'
  return '>60min'
}

// --- Face clustering helpers ---
const FACE_DISTANCE_THRESHOLD = 0.55
// Suggestions require explicit confirmation and do not change automatic matching.
const FACE_MERGE_SUGGESTION_THRESHOLD = 0.65

function isValidFaceDescriptor(descriptor: unknown): descriptor is number[] {
  if (!Array.isArray(descriptor) || descriptor.length !== 128) return false
  for (const value of descriptor) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false
  }
  return true
}

function computeFaceCentroid(descriptors: number[][]): number[] {
  if (descriptors.length === 0) return []
  return descriptors[0].map((_, i) =>
    descriptors.reduce((sum, descriptor) => sum + descriptor[i] / descriptors.length, 0)
  )
}

function compareStableIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function euclideanDistance(a: number[], b: number[]): number {
  let sum = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = a[i] - b[i]
    sum += d * d
  }
  return Math.sqrt(sum)
}

function getFaceThumbPath(faceId: string): string {
  return path.join(FACES_DIR, `${faceId}.jpg`)
}

function saveFaceThumb(faceId: string, dataUrl: string): boolean {
  const base64 = dataUrl.split(',')[1]
  if (!base64) return false
  ensureDataDir()
  fs.writeFileSync(getFaceThumbPath(faceId), Buffer.from(base64, 'base64'))
  return true
}

const defaultMeta: VideoMeta = { rating: 0, country: '', scene: '', person: '' }

interface WatchState {
  position: number
  duration: number
  watched: boolean
  lastPlayedAt: number
}

interface VideoInfo {
  id: string
  name: string
  path: string
  size: number
  extension: string
  lastModified: number
  tagIds: string[]
  meta: VideoMeta
  watch: WatchState | null
}

// --- Library scan cache ---
// A recursive scan stats every file below a scan path. Repeating it on every
// request blocked the event loop for seconds on larger libraries, and the video
// endpoint re-scanned on every range request issued while seeking. Cache the raw
// file entries (no tags / meta / watch state) per scan path and decorate them on
// each call, so metadata updates never invalidate the cache.
interface RawVideoEntry {
  id: string
  name: string
  path: string
  size: number
  extension: string
  lastModified: number
}

interface ScanCacheEntry {
  entries: RawVideoEntry[]
  rootSignature: string
}

const scanCache = new Map<string, ScanCacheEntry>()

// Signature of the whole tree below a scan path: one readdir per directory plus
// a stat per directory, but no per-file stats, so it stays far cheaper than the
// full scan it guards. Directory mtimes change whenever a direct child is
// created, deleted or renamed, so every add, delete and move anywhere below the
// scan path is caught immediately. The signature stays a plain string: it is
// only ever compared, never digested.
function computeRootSignature(dirPath: string): string | null {
  try {
    let signature = ''
    const visit = (dir: string, prefix: string) => {
      const items = fs.readdirSync(dir, { withFileTypes: true })
      for (const item of items) {
        if (item.isDirectory()) {
          const sub = path.join(dir, item.name)
          let mtimeMs = 0
          try { mtimeMs = fs.statSync(sub).mtimeMs } catch { /* unreadable: the name still distinguishes it */ }
          signature += `${prefix}${item.name}|d|${mtimeMs}\n`
          visit(sub, `${prefix}${item.name}/`)
        } else {
          signature += `${prefix}${item.name}|${item.isFile() ? 'f' : 'o'}\n`
        }
      }
    }
    visit(dirPath, '')
    return signature
  } catch {
    return null
  }
}

function getCachedEntries(dirPath: string): RawVideoEntry[] | null {
  const cached = scanCache.get(dirPath)
  const signature = computeRootSignature(dirPath)
  // An unreadable path counts as changed, so stale entries never outlive it.
  if (signature === null || !cached || signature !== cached.rootSignature) {
    scanCache.delete(dirPath)
    return null
  }
  return cached.entries
}

function scanDirectoryRaw(dirPath: string): RawVideoEntry[] {
  const cached = getCachedEntries(dirPath)
  if (cached) return cached

  const entries: RawVideoEntry[] = []

  function walk(dir: string) {
    try {
      const items = fs.readdirSync(dir, { withFileTypes: true })
      for (const entry of items) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(fullPath)
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase()
          if (VIDEO_EXTENSIONS.has(ext)) {
            const stat = fs.statSync(fullPath)
            entries.push({
              id: generateVideoId(fullPath),
              name: entry.name,
              path: fullPath,
              size: stat.size,
              extension: ext.slice(1),
              lastModified: stat.mtimeMs,
            })
          }
        }
      }
    } catch {
      // Skip directories we can't read
    }
  }

  walk(dirPath)
  scanCache.set(dirPath, {
    entries,
    rootSignature: computeRootSignature(dirPath) ?? '',
  })
  return entries
}

// Drop cached entries for one scan path (or all of them when omitted).
function invalidateScanCache(dirPath?: string): void {
  if (dirPath) scanCache.delete(dirPath)
  else scanCache.clear()
  videoRawIndex = null
}

// --- Library watching ---
// The scan signature already catches tree changes lazily, but clients only
// refetch when told to. Watching the scan paths turns every add/delete/move
// into a version bump that the client polls and follows with a refresh.
let libraryVersion = 0
let libraryWatchedKey = ''
let libraryWatcher: FSWatcher | null = null
let libraryChangeTimer: NodeJS.Timeout | null = null

// Bursts (a move, a batch delete, a download finishing) settle before the
// version bumps, so one change window costs a single client refresh.
function noteLibraryChanged(): void {
  if (libraryChangeTimer) return
  const timer = setTimeout(() => {
    libraryChangeTimer = null
    invalidateScanCache()
    libraryVersion++
  }, 800)
  // The bump must never delay shutdown or test exit by itself.
  timer.unref?.()
  libraryChangeTimer = timer
}

// Watching starts only once the production listener is up. The VM-based tests
// stub app.listen, so the chokidar handles never exist in test runners (and
// with persistent handles they would otherwise keep those runners alive).
let productionListening = false

function syncLibraryWatchers(scanPaths: string[]): void {
  if (!productionListening) return
  const key = JSON.stringify(scanPaths)
  if (key === libraryWatchedKey) return
  libraryWatchedKey = key
  const closing = libraryWatcher
  libraryWatcher = null
  void closing?.close().catch(() => {})
  if (!scanPaths.length) return
  const watcher = chokidar.watch(scanPaths, {
    ignoreInitial: true,
    depth: 16,
    // Express already holds the event loop, so the watcher does not need to
    // keep it alive; persistent handles would otherwise pin test runners.
    persistent: false,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
  })
  const relevant = new Set(['add', 'change', 'unlink', 'addDir', 'unlinkDir'])
  watcher.on('all', (event: string) => {
    if (relevant.has(event)) noteLibraryChanged()
  })
  watcher.on('error', (err: unknown) => console.error('[watch]', err instanceof Error ? err.message : err))
  libraryWatcher = watcher
}

app.get('/api/library-version', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ success: true, data: { version: libraryVersion } })
})

function scanDirectory(
  dirPath: string,
  videoTags: Record<string, string[]>,
  videoMeta: Record<string, VideoMeta>,
  watchState?: Record<string, WatchState>,
): VideoInfo[] {
  return scanDirectoryRaw(dirPath).map(entry => ({
    id: entry.id,
    name: entry.name,
    path: entry.path,
    size: entry.size,
    extension: entry.extension,
    lastModified: entry.lastModified,
    tagIds: videoTags[entry.id] || [],
    meta: videoMeta[entry.id] || { ...defaultMeta },
    watch: watchState?.[entry.id] ?? null,
  }))
}

function getActiveVideoIds(data: AppData): Set<string> {
  const ids = new Set<string>()
  for (const scanPath of data.scanPaths) {
    for (const video of scanDirectory(scanPath, data.videoTags, data.videoMeta)) {
      ids.add(video.id)
    }
  }
  return ids
}

function getActiveFaceClusters(data: AppData, videoIds: Set<string>, calculateCentroid = true): FaceCluster[] {
  return Object.values(data.faceClusters).flatMap(cluster => {
    const faces = cluster.faceIds
      .map(id => data.faces[id])
      .filter(face => face && videoIds.has(face.videoId))
    if (faces.length === 0) return []
    return [{
      ...cluster,
      faceIds: faces.map(face => face.id),
      centroid: calculateCentroid ? faces[0].descriptor.map((_, i) =>
        faces.reduce((sum, face) => sum + face.descriptor[i], 0) / faces.length
      ) : [],
    }]
  })
}

interface FaceMergePerson {
  id: string
  name: string
  faceCount: number
  videoCount: number
  faceUrls: string[]
}

interface FaceMergeSuggestion {
  left: FaceMergePerson
  right: FaceMergePerson
  distance: number
}

function selectRepresentativeFaces(faces: FaceRecord[], centroid: number[]): FaceRecord[] {
  // Sorting first also resolves ties in each subsequent greedy selection.
  const remaining = [...faces].sort((a, b) => compareStableIds(a.id, b.id))
  const selected: FaceRecord[] = []
  while (remaining.length > 0 && selected.length < 3) {
    let bestIndex = 0
    let bestScore = -Infinity
    for (let i = 0; i < remaining.length; i++) {
      const descriptor = remaining[i].descriptor
      const score = selected.length === 0
        ? -euclideanDistance(descriptor, centroid)
        : Math.min(...selected.map(face => euclideanDistance(descriptor, face.descriptor)))
      if (score > bestScore) {
        bestScore = score
        bestIndex = i
      }
    }
    selected.push(remaining.splice(bestIndex, 1)[0])
  }
  return selected
}

function meanNearestFaceDistance(representatives: FaceRecord[], faces: FaceRecord[]): number {
  let total = 0
  for (const representative of representatives) {
    let nearest = Infinity
    for (const face of faces) {
      nearest = Math.min(nearest, euclideanDistance(representative.descriptor, face.descriptor))
    }
    total += nearest
  }
  return total / representatives.length
}

function getFaceMergeSuggestions(data: AppData): { suggestions: FaceMergeSuggestion[], total: number } {
  // Validate historical descriptors before calculating suggestion centroids.
  const clusters = getActiveFaceClusters(data, getActiveVideoIds(data), false)
    .sort((a, b) => compareStableIds(a.id, b.id))
    .flatMap(cluster => {
      const faces = [...new Set(cluster.faceIds)]
        .map(id => data.faces[id])
        .filter(face => face && isValidFaceDescriptor(face.descriptor))
        .sort((a, b) => compareStableIds(a.id, b.id))
      if (faces.length === 0) return []
      const centroid = computeFaceCentroid(faces.map(face => face.descriptor))
      const representatives = selectRepresentativeFaces(faces, centroid)
      const person: FaceMergePerson = {
        id: cluster.id,
        name: cluster.name,
        faceCount: faces.length,
        videoCount: new Set(faces.map(face => face.videoId)).size,
        faceUrls: representatives.map(face => `/api/face-thumbs/${face.id}`),
      }
      return [{ person, faces, representatives }]
    })

  const suggestions: FaceMergeSuggestion[] = []
  for (let i = 0; i < clusters.length; i++) {
    for (let j = i + 1; j < clusters.length; j++) {
      const left = clusters[i]
      const right = clusters[j]
      if (left.person.id === right.person.id) continue
      // Each representative is compared with all valid active faces opposite it.
      const distance = Math.max(
        meanNearestFaceDistance(left.representatives, right.faces),
        meanNearestFaceDistance(right.representatives, left.faces)
      )
      if (Number.isFinite(distance) && distance <= FACE_MERGE_SUGGESTION_THRESHOLD) {
        suggestions.push({ left: left.person, right: right.person, distance })
      }
    }
  }
  suggestions.sort((a, b) => a.distance - b.distance
    || compareStableIds(a.left.id, b.left.id)
    || compareStableIds(a.right.id, b.right.id))
  return {
    suggestions: suggestions.slice(0, 20).map(suggestion => ({
      ...suggestion,
      distance: Math.round(suggestion.distance * 1000) / 1000,
    })),
    total: suggestions.length,
  }
}

// --- Read-only duplicate detection ---
interface DuplicateFile {
  id: string
  path: string
  root: string
  size: number
  key: string
}

interface DuplicateSnapshot {
  files: DuplicateFile[]
  rejected: string[]
  signature: string
}

interface DuplicateRun {
  snapshot: DuplicateSnapshot
  generation: string
  bySize: Map<number, DuplicateFile[]>
  scheduledSizes: Set<number>
  pendingSizes: Set<number>
  confirmed: Map<string, DuplicateFile[]>
  groups: DuplicateFile[][]
  processed: Set<string>
  failed: Set<string>
  total: number
  done: boolean
  stream?: fs.ReadStream
  resume?: () => void
}

let duplicatePaused = process.env.VIDEOVAULT_DUPLICATES_PAUSED === '1'
let duplicateCheckAll = false
let duplicateAllowedIds: Set<string> | null = null
const duplicateRequestedIds = new Set<string>()
const DUPLICATE_SAMPLE_BYTES = 64 * 1024
const duplicateHashes = new Map<string, { sample?: string; full?: string }>()
let duplicatePathsKey = ''
let duplicatePathVersion = 0
let duplicateRun: DuplicateRun | null = null
let duplicateWorker: Promise<void> | null = null
let duplicateSnapshotJob: { version: number; promise: Promise<DuplicateSnapshot> } | null = null

function canonicalVideoPath(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideVideoRoot(filePath: string, root: string): boolean {
  const relative = path.relative(root, filePath)
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function videoStatKey(filePath: string, stat: fs.BigIntStats): string {
  // ctime catches replacements whose size and restored mtime would otherwise reuse a digest.
  return JSON.stringify([canonicalVideoPath(filePath), ...[
    stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino, stat.dev, stat.mode,
  ].map(value => value.toString())])
}

function scanPathsKey(scanPaths: string[]): string {
  return JSON.stringify(scanPaths)
}

function cancelDuplicateRun() {
  duplicateRun?.stream?.destroy(new Error('Duplicate snapshot invalidated'))
  duplicateRun?.resume?.()
  duplicateRun = null
}

function syncDuplicatePaths(scanPaths: string[]) {
  const key = scanPathsKey(scanPaths)
  if (key === duplicatePathsKey) return
  duplicatePathsKey = key
  duplicatePathVersion++
  cancelDuplicateRun()
  duplicateSnapshotJob = null
  duplicateRequestedIds.clear()
  duplicateCheckAll = false
  duplicateAllowedIds = null
}

async function validateDuplicateFile(file: DuplicateFile): Promise<void> {
  const realPath = await fs.promises.realpath(file.path)
  if (canonicalVideoPath(realPath) !== canonicalVideoPath(file.path)
    || !isInsideVideoRoot(realPath, file.root)) throw new Error('Unsafe video path')
  await fs.promises.access(file.path, fs.constants.R_OK)
  const stat = await fs.promises.lstat(file.path, { bigint: true })
  if (stat.isSymbolicLink() || !stat.isFile() || videoStatKey(file.path, stat) !== file.key
    || !VIDEO_EXTENSIONS.has(path.extname(file.path).toLowerCase())) throw new Error('Video changed')
}

async function scanDuplicateSnapshot(scanPaths: string[], version: number): Promise<DuplicateSnapshot> {
  const files = new Map<string, DuplicateFile>()
  const rejected = new Set<string>()
  const seen = new Set<string>()
  const visited = new Set<string>()
  const current = () => version === duplicatePathVersion
  async function walk(directory: string, root: string): Promise<void> {
    if (!current() || visited.has(directory)) return
    visited.add(directory)
    try {
      const stat = await fs.promises.lstat(directory)
      const realDirectory = await fs.promises.realpath(directory)
      if (!current()) return
      if (stat.isSymbolicLink() || !stat.isDirectory()
        || canonicalVideoPath(realDirectory) !== canonicalVideoPath(directory)) throw new Error('Unsafe directory')
      const entries = await fs.promises.readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        if (!current()) return
        const filePath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          await walk(filePath, root)
        } else if (VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          const id = generateVideoId(filePath)
          if (seen.has(id)) continue
          seen.add(id)
          try {
            const stat = await fs.promises.lstat(filePath, { bigint: true })
            if (!current()) return
            if (!entry.isFile() || !stat.isFile() || stat.isSymbolicLink()
              || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Unsafe video')
            await fs.promises.access(filePath, fs.constants.R_OK)
            const absolutePath = path.resolve(filePath)
            files.set(id, { id, path: absolutePath, root, size: Number(stat.size), key: videoStatKey(absolutePath, stat) })
          } catch {
            rejected.add(filePath)
          }
        } else if (entry.isSymbolicLink()) {
          rejected.add(filePath)
        }
      }
    } catch {
      rejected.add(directory)
    }
  }
  for (const scanPath of scanPaths) await walk(scanPath, path.resolve(scanPath))
  const sortedFiles = [...files.values()].sort((a, b) => compareStableIds(a.id, b.id))
  const sortedRejected = [...rejected].sort(compareStableIds)
  return {
    files: sortedFiles,
    rejected: sortedRejected,
    signature: JSON.stringify([sortedFiles.map(file => [file.id, file.key]), sortedRejected]),
  }
}

function getDuplicateSnapshot(scanPaths: string[]): Promise<DuplicateSnapshot> {
  if (duplicateSnapshotJob?.version === duplicatePathVersion) return duplicateSnapshotJob.promise
  // Share metadata traversal across simultaneous polls; no media is read by the request.
  const job = { version: duplicatePathVersion, promise: scanDuplicateSnapshot(scanPaths, duplicatePathVersion) }
  duplicateSnapshotJob = job
  void job.promise.finally(() => {
    if (duplicateSnapshotJob === job) duplicateSnapshotJob = null
  }).catch(() => {})
  return job.promise
}

function requireCurrentDuplicateRun(run: DuplicateRun) {
  if (duplicateRun !== run) throw new Error('Duplicate snapshot invalidated')
}

async function waitForDuplicateResume(run: DuplicateRun): Promise<void> {
  requireCurrentDuplicateRun(run)
  while (duplicatePaused) {
    await new Promise<void>(resolve => { run.resume = resolve })
    run.resume = undefined
    requireCurrentDuplicateRun(run)
  }
}

async function hashDuplicateFile(file: DuplicateFile, run: DuplicateRun, sample: boolean): Promise<string> {
  await waitForDuplicateResume(run)
  await validateDuplicateFile(file)
  requireCurrentDuplicateRun(run)
  const cached = duplicateHashes.get(file.key)
  const digest = sample ? cached?.sample : cached?.full
  if (digest !== undefined) return digest
  const handle = await fs.promises.open(file.path,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
  let result: string
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || videoStatKey(file.path, opened) !== file.key) throw new Error('Video changed')
    await validateDuplicateFile(file)
    requireCurrentDuplicateRun(run)
    const hash = createHash('sha256')
    if (sample) {
      const length = Math.min(file.size, DUPLICATE_SAMPLE_BYTES)
      const buffer = Buffer.alloc(length)
      for (const position of [0, Math.floor((file.size - length) / 2), file.size - length]) {
        let offset = 0
        while (offset < length) {
          await waitForDuplicateResume(run)
          const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset)
          if (!bytesRead) throw new Error('Video changed')
          offset += bytesRead
        }
        hash.update(buffer)
      }
    } else if (file.size > 0) {
      const stream = handle.createReadStream({ autoClose: false, start: 0, end: file.size - 1, highWaterMark: 256 * 1024 })
      run.stream = stream
      let bytes = 0
      try {
        for await (const chunk of stream) {
          await waitForDuplicateResume(run)
          bytes += chunk.length
          hash.update(chunk)
        }
        if (bytes !== file.size) throw new Error('Video changed')
      } finally {
        run.stream = undefined
      }
    }
    await waitForDuplicateResume(run)
    const after = await handle.stat({ bigint: true })
    if (videoStatKey(file.path, after) !== file.key) throw new Error('Video changed')
    await validateDuplicateFile(file)
    requireCurrentDuplicateRun(run)
    result = hash.digest('hex')
  } finally {
    await handle.close()
  }
  requireCurrentDuplicateRun(run)
  duplicateHashes.set(file.key, { ...cached, [sample ? 'sample' : 'full']: result })
  return result
}

function rejectDuplicateFile(run: DuplicateRun, file: DuplicateFile) {
  run.failed.add(file.path)
  run.processed.add(file.path)
  duplicateHashes.delete(file.key)
  run.groups = run.groups.map(group => group.filter(member => member.id !== file.id)).filter(group => group.length > 1)
}

async function detectDuplicates(run: DuplicateRun): Promise<void> {
  const confirmed = run.confirmed
  while (run.pendingSizes.size) {
    await waitForDuplicateResume(run)
    const size = run.pendingSizes.values().next().value!
    run.pendingSizes.delete(size)
    const files = run.bySize.get(size)!
    if (files.length < 2) {
      run.processed.add(files[0].path)
      continue
    }
    const bySample = new Map<string, DuplicateFile[]>()
    for (const file of files) {
      try {
        const sample = file.size > DUPLICATE_SAMPLE_BYTES * 3 ? await hashDuplicateFile(file, run, true) : 'small'
        requireCurrentDuplicateRun(run)
        const group = bySample.get(sample) || []
        group.push(file)
        bySample.set(sample, group)
      } catch {
        requireCurrentDuplicateRun(run)
        rejectDuplicateFile(run, file)
      }
    }
    for (const candidates of bySample.values()) {
      if (candidates.length < 2) {
        run.processed.add(candidates[0].path)
        continue
      }
      for (const file of candidates) {
        try {
          const digest = await hashDuplicateFile(file, run, false)
          await waitForDuplicateResume(run)
          const key = `${file.size}:${digest}`
          const group = confirmed.get(key) || []
          group.push(file)
          confirmed.set(key, group)
          run.processed.add(file.path)
          run.groups = [...confirmed.values()]
            .map(members => members.filter(member => !run.failed.has(member.path)))
            .filter(members => members.length > 1)
            .map(members => members.sort((a, b) => compareStableIds(a.id, b.id)))
            .sort((a, b) => compareStableIds(a[0].id, b[0].id))
        } catch {
          requireCurrentDuplicateRun(run)
          rejectDuplicateFile(run, file)
        }
      }
    }
  }
}

function startDuplicateWorker() {
  if (duplicatePaused || duplicateWorker || !duplicateRun || duplicateRun.done) return
  const run = duplicateRun
  duplicateWorker = (async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    requireCurrentDuplicateRun(run)
    await detectDuplicates(run)
  })().catch(() => {
    if (duplicateRun !== run) return
    for (const size of run.scheduledSizes) {
      for (const file of run.bySize.get(size)!) {
        if (!run.processed.has(file.path)) rejectDuplicateFile(run, file)
      }
    }
    run.pendingSizes.clear()
  }).finally(() => {
    run.done = run.pendingSizes.size === 0
    duplicateWorker = null
    // A replacement waits for cancellation/handle cleanup, never overlaps a reader.
    startDuplicateWorker()
  })
}

function enqueueDuplicateFiles(run: DuplicateRun) {
  for (const file of run.snapshot.files) {
    if (duplicateAllowedIds && !duplicateAllowedIds.has(file.id)) continue
    if ((!duplicateCheckAll && !duplicateRequestedIds.has(file.id)) || run.scheduledSizes.has(file.size)) continue
    run.scheduledSizes.add(file.size)
    run.pendingSizes.add(file.size)
    run.total += run.bySize.get(file.size)!.length
    run.done = false
  }
  if (duplicateCheckAll) {
    for (const rejected of run.snapshot.rejected) {
      if (!run.failed.has(rejected)) {
        run.processed.add(rejected)
        run.failed.add(rejected)
        run.total++
      }
    }
  }
  startDuplicateWorker()
}

function scheduleDuplicateSnapshot(snapshot: DuplicateSnapshot): DuplicateRun {
  if (!duplicateRun || duplicateRun.snapshot.signature !== snapshot.signature) {
    cancelDuplicateRun()
    const activeKeys = new Set(snapshot.files.map(file => file.key))
    for (const key of duplicateHashes.keys()) {
      if (!activeKeys.has(key)) duplicateHashes.delete(key)
    }
    const bySize = new Map<number, DuplicateFile[]>()
    for (const file of snapshot.files) {
      if (duplicateAllowedIds && !duplicateAllowedIds.has(file.id)) continue
      const group = bySize.get(file.size) || []
      group.push(file)
      bySize.set(file.size, group)
    }
    duplicateRun = {
      snapshot, generation: uuidv4(), bySize, scheduledSizes: new Set(), pendingSizes: new Set(),
      confirmed: new Map(), groups: [], processed: new Set(), failed: new Set(), total: 0, done: true,
    }
    enqueueDuplicateFiles(duplicateRun)
  }
  return duplicateRun
}

// --- Routes ---

app.get('/api/video-duplicates', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  try {
    const data = loadData(true)
    syncDuplicatePaths(data.scanPaths)
    const version = duplicatePathVersion
    const snapshot = await getDuplicateSnapshot(data.scanPaths)
    if (version !== duplicatePathVersion) {
      res.json({ success: true, data: {
        groups: [], running: false, paused: duplicatePaused, processed: 0, total: 0, failed: 0,
        generation: '', scope: duplicateCheckAll ? 'all' : duplicateAllowedIds ? 'filtered' : 'visible', libraryTotal: 0,
      } })
      return
    }
    const run = scheduleDuplicateSnapshot(snapshot)
    const publishedGroups = run.groups
    const groups: string[][] = []
    for (const group of publishedGroups) {
      const ids: string[] = []
      for (const file of group) {
        if (duplicateRun !== run) break
        try {
          await validateDuplicateFile(file)
          ids.push(file.id)
        } catch {
          if (duplicateRun === run) rejectDuplicateFile(run, file)
        }
      }
      if (ids.length > 1) groups.push(ids)
    }
    syncDuplicatePaths(loadData(true).scanPaths)
    if (duplicateRun !== run) {
      res.json({ success: true, data: {
        groups: [], running: false, paused: duplicatePaused, processed: 0, total: 0, failed: 0,
        generation: '', scope: duplicateCheckAll ? 'all' : duplicateAllowedIds ? 'filtered' : 'visible', libraryTotal: 0,
      } })
      return
    }
    const failedIds = new Set(snapshot.files.filter(file => run.failed.has(file.path)).map(file => file.id))
    res.json({ success: true, data: {
      groups: groups.map(group => group.filter(id => !failedIds.has(id))).filter(group => group.length > 1)
        .sort((a, b) => compareStableIds(a[0], b[0])),
      // Validation yields to the worker; an older group view cannot signal completion.
      running: (!run.done || run.groups !== publishedGroups) && !duplicatePaused,
      paused: duplicatePaused,
      processed: run.processed.size,
      total: run.total,
      failed: run.failed.size,
      generation: run.generation,
      scope: duplicateCheckAll ? 'all' : duplicateAllowedIds ? 'filtered' : 'visible',
      libraryTotal: snapshot.files.length + snapshot.rejected.length,
    } })
  } catch {
    res.status(500).json({ success: false, error: 'Video duplicates could not be read' })
  }
})

function isLocalControlRequest(req: express.Request): boolean {
  const address = req.socket.remoteAddress || ''
  if (address !== '::1' && !/^(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address)) return false
  const origin = req.get('Origin')
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.origin === origin
  } catch {
    return false
  }
}

// Metadata writes are also trusted from same-origin LAN clients: the SPA
// served by this very server (a phone at http://192.168.x.x:3001) either sends
// no Origin header (same-origin PUT) or one whose host matches the request's
// Host. A foreign page driving a visitor's browser cross-origin carries a
// mismatching Origin and is rejected, closing the CSRF route the local-only
// guard used to close. Process-launching and file-touching routes keep the
// strict local rule.
function isTrustedWriteRequest(req: express.Request): boolean {
  if (isLocalControlRequest(req)) return true
  const origin = req.get('Origin')
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && url.host === req.get('Host')
      && url.origin === origin
  } catch {
    return false
  }
}

app.post('/api/video-duplicates/check', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan control is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2
    || typeof body.generation !== 'string' || !body.generation.length || body.generation.length > 64
    || !(body.all === true || (Array.isArray(body.videoIds) && body.videoIds.length > 0 && body.videoIds.length <= 100
      && body.videoIds.every((id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id))))) {
    res.status(400).json({ success: false, error: 'Provide a generation and 1–100 video IDs, or all: true' })
    return
  }
  syncDuplicatePaths(loadData(true).scanPaths)
  let run = duplicateRun
  if (!run || run.generation !== body.generation) {
    res.status(409).json({ success: false, error: 'The video index changed; refresh before requesting checks' })
    return
  }
  if (body.all === true) {
    duplicateCheckAll = true
    if (duplicateAllowedIds) {
      duplicateAllowedIds = null
      cancelDuplicateRun()
      run = scheduleDuplicateSnapshot(run.snapshot)
    }
  } else {
    const activeIds = new Set(run.snapshot.files.map(file => file.id))
    for (const id of body.videoIds) {
      if (activeIds.has(id) && (!duplicateAllowedIds || duplicateAllowedIds.has(id))) duplicateRequestedIds.add(id)
    }
  }
  enqueueDuplicateFiles(run)
  res.json({ success: true, data: { generation: run.generation } })
})

app.post('/api/video-duplicates/scope', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan control is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== (body.resume === true ? 3 : 2)
    || typeof body.generation !== 'string' || !body.generation.length || body.generation.length > 64
    || !Array.isArray(body.videoIds) || body.videoIds.length > 100000
    || !body.videoIds.every((id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id))) {
    res.status(400).json({ success: false, error: 'Provide a generation, up to 100000 video IDs and optional resume: true' })
    return
  }
  syncDuplicatePaths(loadData(true).scanPaths)
  let run = duplicateRun
  if (!run || run.generation !== body.generation) {
    res.status(409).json({ success: false, error: 'The video index changed; refresh before setting the check scope' })
    return
  }
  const activeIds = new Set(run.snapshot.files.map(file => file.id))
  const allowed = new Set<string>(body.videoIds.filter((id: string) => activeIds.has(id)))
  if (!duplicateAllowedIds || allowed.size !== duplicateAllowedIds.size
    || [...allowed].some(id => !duplicateAllowedIds!.has(id))) {
    duplicateAllowedIds = allowed
    duplicateCheckAll = false
    duplicateRequestedIds.clear()
    cancelDuplicateRun()
    run = scheduleDuplicateSnapshot(run.snapshot)
  }
  if (body.resume === true) {
    duplicatePaused = false
    run.resume?.()
    startDuplicateWorker()
  }
  res.json({ success: true, data: { generation: run.generation, paused: duplicatePaused } })
})

app.post('/api/video-duplicates/state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan control is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || typeof body.paused !== 'boolean') {
    res.status(400).json({ success: false, error: 'Provide a paused boolean' })
    return
  }
  duplicatePaused = body.paused
  if (!duplicatePaused) {
    duplicateRun?.resume?.()
    startDuplicateWorker()
  }
  res.json({ success: true, data: { paused: duplicatePaused } })
})

app.post('/api/videos/:videoId/reveal', async (req, res) => {
  // CORS alone does not prevent a foreign page from launching a local application.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Reveal is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  const body = req.body === undefined ? {} : req.body
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId) || !body || typeof body !== 'object'
    || Array.isArray(body) || Object.keys(body).length > 0) {
    res.status(400).json({ success: false, error: 'Provide a valid video id and an empty JSON object, not a file path' })
    return
  }
  if (process.platform !== 'win32') {
    res.status(501).json({ success: false, error: 'Reveal in Explorer is only supported on Windows' })
    return
  }
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video) {
      res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
      return
    }
    const absolutePath = path.resolve(video.path)
    const root = data.scanPaths.map(scanPath => path.resolve(scanPath)).find(scanPath => isInsideVideoRoot(absolutePath, scanPath))
    try {
      if (!root) throw new Error('Inactive video')
      const stat = await fs.promises.lstat(absolutePath, { bigint: true })
      await validateDuplicateFile({ id: videoId, path: absolutePath, root, size: Number(stat.size), key: videoStatKey(absolutePath, stat) })
      if (scanPathsKey(loadData(true).scanPaths) !== scanPathsKey(data.scanPaths)) throw new Error('Loaded folders changed')
    } catch {
      res.status(404).json({ success: false, error: 'Video is missing, changed, or outside loaded folders' })
      return
    }
    // Explorer needs literal quotes after /select, for filenames containing commas.
    const child = spawn('C:\\Windows\\explorer.exe', [`/select,"${absolutePath}"`], {
      shell: false, windowsVerbatimArguments: true, stdio: 'ignore', detached: true,
    })
    child.once('error', () => {
      if (!res.headersSent) res.status(500).json({ success: false, error: 'Windows Explorer could not be started' })
    })
    child.once('spawn', () => {
      child.unref()
      res.json({ success: true, data: null })
    })
  } catch {
    res.status(500).json({ success: false, error: 'Windows Explorer could not be started' })
  }
})

// Get all scanned videos
app.get('/api/videos', (_req, res) => {
  const data = loadData()
  // Restarts and imports change the folder list without touching the endpoints
  // above; the no-op key check keeps this free in the steady state.
  syncLibraryWatchers(data.scanPaths)
  const allVideos: VideoInfo[] = []

  for (const scanPath of data.scanPaths) {
    if (fs.existsSync(scanPath)) {
      const videos = scanDirectory(scanPath, data.videoTags, data.videoMeta, data.watchState)
      allVideos.push(...videos)
    }
  }

  const seen = new Set<string>()
  const unique = allVideos.filter(v => {
    if (seen.has(v.id)) return false
    seen.add(v.id)
    return true
  })

  const migrations = reconcileLibrary(data, unique)
  if (migrations.length) {
    // The scan projected each video before the migration moved tags, meta and
    // watch state onto the new ids; re-project the affected entries.
    const migratedIds = new Set(migrations.map(m => m.videoId))
    for (const video of unique) {
      if (!migratedIds.has(video.id)) continue
      video.tagIds = data.videoTags[video.id] || []
      video.meta = data.videoMeta[video.id] || { ...defaultMeta }
      video.watch = data.watchState[video.id] ?? null
    }
  }

  unique.sort((a, b) => b.lastModified - a.lastModified)
  res.json({ success: true, data: { videos: unique, total: unique.length, migrations } })
})

// --- Scan paths ---
app.get('/api/scan-paths', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scanPaths })
})

app.post('/api/scan-paths', (req, res) => {
  const { path: scanPath } = req.body
  if (!scanPath || typeof scanPath !== 'string') {
    res.status(400).json({ success: false, error: 'Path is required' })
    return
  }
  const normalizedPath = path.resolve(scanPath)
  if (!fs.existsSync(normalizedPath)) {
    res.status(400).json({ success: false, error: 'Path does not exist' })
    return
  }
  const data = loadData()
  if (!data.scanPaths.includes(normalizedPath)) {
    data.scanPaths.push(normalizedPath)
    persistSetting('scanPaths')
    syncDuplicatePaths(data.scanPaths)
    syncLibraryWatchers(data.scanPaths)
  }
  res.json({ success: true, data: data.scanPaths })
})

app.delete('/api/scan-paths', (req, res) => {
  const { path: scanPath } = req.body
  const data = loadData()
  data.scanPaths = data.scanPaths.filter(p => p !== scanPath)
  persistSetting('scanPaths')
  // Files under a removed path stay on disk unlisted; they must not pose as
  // "vanished" candidates when identical files show up elsewhere later.
  pruneLibrarySnapshot(path.resolve(scanPath))
  // The removed folder must not keep serving cached entries.
  invalidateScanCache(path.resolve(scanPath))
  syncDuplicatePaths(data.scanPaths)
  syncLibraryWatchers(data.scanPaths)
  res.json({ success: true, data: data.scanPaths })
})

// --- Tags ---
app.get('/api/tags', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.tags })
})

app.post('/api/tags', (req, res) => {
  const { name, color } = req.body
  if (!name || typeof name !== 'string') {
    res.status(400).json({ success: false, error: 'Name is required' })
    return
  }
  const data = loadData()
  const tag: Tag = { id: uuidv4(), name: name.trim(), color: color || 'blue' }
  data.tags.push(tag)
  persistTags()
  res.json({ success: true, data: tag })
})

app.put('/api/tags/:id', (req, res) => {
  const { id } = req.params
  const { name, color } = req.body
  const data = loadData()
  const tag = data.tags.find(t => t.id === id)
  if (!tag) { res.status(404).json({ success: false, error: 'Tag not found' }); return }
  if (name) tag.name = name.trim()
  if (color) tag.color = color
  persistTags()
  res.json({ success: true, data: tag })
})

app.delete('/api/tags/:id', (req, res) => {
  const { id } = req.params
  const data = loadData()
  data.tags = data.tags.filter(t => t.id !== id)
  for (const videoId of Object.keys(data.videoTags)) {
    data.videoTags[videoId] = data.videoTags[videoId].filter(tid => tid !== id)
  }
  persistTags()
  res.json({ success: true })
})

// --- Collections (ordered manual lists) ---

function findCollection(data: AppData, id: string): Collection | undefined {
  return data.collections.find(c => c.id === id)
}

// Collection items tolerate dangling video ids (files can be deleted or moved
// between scans); the client hides entries whose video is no longer loaded.
function validCollectionVideoIds(videoIds: unknown): videoIds is string[] {
  return Array.isArray(videoIds) && videoIds.length > 0 && videoIds.length <= 5000
    && videoIds.every(id => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id))
}

app.get('/api/collections', (_req, res) => {
  // Even a first request with no data file must not create records or directories.
  const data = loadData(true)
  res.json({ success: true, data: data.collections })
})

app.post('/api/collections', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  if (!name || name.length > 200) {
    res.status(400).json({ success: false, error: 'A name of 1-200 characters is required' })
    return
  }
  const data = loadData()
  const collection: Collection = { id: uuidv4(), name, createdAt: Date.now(), items: [] }
  data.collections.push(collection)
  persistCollections()
  res.json({ success: true, data: collection })
})

app.put('/api/collections/:id', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  if (!name || name.length > 200) {
    res.status(400).json({ success: false, error: 'A name of 1-200 characters is required' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  collection.name = name
  persistCollections()
  res.json({ success: true, data: collection })
})

app.delete('/api/collections/:id', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  const data = loadData()
  const before = data.collections.length
  data.collections = data.collections.filter(c => c.id !== req.params.id)
  if (data.collections.length === before) {
    res.status(404).json({ success: false, error: 'Collection not found' })
    return
  }
  persistCollections()
  res.json({ success: true })
})

// Append videos to the end of a collection, keeping the item order unique.
app.post('/api/collections/:id/videos', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoIds } = req.body ?? {}
  if (!validCollectionVideoIds(videoIds)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  const present = new Set(collection.items.map(item => item.videoId))
  for (const videoId of new Set<string>(videoIds)) {
    if (!present.has(videoId)) {
      collection.items.push({ videoId, addedAt: Date.now() })
      present.add(videoId)
    }
  }
  persistCollections()
  res.json({ success: true, data: collection })
})

app.delete('/api/collections/:id/videos', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoIds } = req.body ?? {}
  if (!validCollectionVideoIds(videoIds)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  const removed = new Set<string>(videoIds)
  collection.items = collection.items.filter(item => !removed.has(item.videoId))
  persistCollections()
  res.json({ success: true, data: collection })
})

// Replace the whole ordered item list: powers reordering and clearing.
app.put('/api/collections/:id/videos', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoIds } = req.body ?? {}
  if (!Array.isArray(videoIds) || videoIds.length > 5000
    || videoIds.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]{1,16}$/.test(id))) {
    res.status(400).json({ success: false, error: 'videoIds must be an array of video ids' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  const now = Date.now()
  const seen = new Set<string>()
  const items: CollectionItem[] = []
  for (const videoId of videoIds as string[]) {
    if (seen.has(videoId)) continue
    seen.add(videoId)
    items.push({ videoId, addedAt: collection.items.find(item => item.videoId === videoId)?.addedAt ?? now })
  }
  collection.items = items
  persistCollections()
  res.json({ success: true, data: collection })
})

// --- Video tags ---
app.put('/api/videos/:id/tags', (req, res) => {
  const { id } = req.params
  const { tagIds } = req.body
  if (!Array.isArray(tagIds)) {
    res.status(400).json({ success: false, error: 'tagIds must be an array' })
    return
  }
  const data = loadData()
  data.videoTags[id] = tagIds
  persistVideoTags(id)
  res.json({ success: true, data: { id, tagIds } })
})

app.put('/api/videos/:id/classification', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Video editing is only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  const { id } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(id) || !body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 2 || !Array.isArray(body.tagIds)
    || body.tagIds.some((tagId: unknown) => typeof tagId !== 'string')
    || !body.meta || typeof body.meta !== 'object' || Array.isArray(body.meta)) {
    res.status(400).json({ success: false, error: 'Valid tagIds and classification metadata are required' })
    return
  }
  const choices: Record<string, readonly string[]> = {
    resolution: ['4K', '2K', '1080p', '720p', '480p', 'other'],
    orientation: ['landscape', 'portrait', 'square'],
    durationCategory: ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min'],
  }
  for (const [key, value] of Object.entries(body.meta)) {
    const valid = Object.hasOwn(choices, key) ? typeof value === 'string' && choices[key].includes(value)
      : key === 'rating' ? typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5
      : ['country', 'scene', 'person'].includes(key) && typeof value === 'string'
    if (!valid) {
      res.status(400).json({ success: false, error: `Invalid classification field: ${key}` })
      return
    }
  }
  const data = loadData()
  if (!findVideo(data, id)) {
    res.status(404).json({ success: false, error: 'Video is no longer in the loaded folders. Refresh the library.' })
    return
  }
  const knownTags = new Set(data.tags.map(tag => tag.id))
  if (body.tagIds.some((tagId: string) => !knownTags.has(tagId))) {
    res.status(400).json({ success: false, error: 'A selected tag no longer exists. Reopen the editor.' })
    return
  }
  const tagIds = [...new Set<string>(body.tagIds)]
  const meta = { ...(data.videoMeta[id] || defaultMeta), ...body.meta }
  data.videoTags[id] = tagIds
  data.videoMeta[id] = meta
  persistVideoTags(id)
  persistVideoMeta(id)
  res.json({ success: true, data: { id, tagIds, meta } })
})

// --- Video meta (resolution, rating, country, scene) ---
app.put('/api/videos/:id/meta', (req, res) => {
  const { id } = req.params
  const meta = req.body
  const data = loadData()
  data.videoMeta[id] = { ...(data.videoMeta[id] || { ...defaultMeta }), ...meta }
  persistVideoMeta(id)
  res.json({ success: true, data: data.videoMeta[id] })
})

// Batch update meta (for auto-detected resolution/orientation)
app.post('/api/videos/batch-meta', (req, res) => {
  const { updates } = req.body
  if (!updates || typeof updates !== 'object') {
    res.status(400).json({ success: false, error: 'updates object required' })
    return
  }
  const data = loadData()
  for (const [videoId, meta] of Object.entries(updates as Record<string, Partial<VideoMeta>>)) {
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), ...meta }
    persistVideoMeta(videoId)
  }
  res.json({ success: true })
})

// Batch tag assignment for the multi-select tooling: union into or replace each video's tags.
app.post('/api/videos/batch-tags', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Video editing is only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  const { videoIds, mode, tagIds } = body
  const validId = (id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id)
  if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > 5000 || !videoIds.every(validId)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return
  }
  if (mode !== 'add' && mode !== 'replace') {
    res.status(400).json({ success: false, error: 'mode must be "add" or "replace"' })
    return
  }
  if (!Array.isArray(tagIds) || tagIds.length > 100 || !tagIds.every((t: unknown) => typeof t === 'string')) {
    res.status(400).json({ success: false, error: 'tagIds must be an array of tag ids' })
    return
  }
  const data = loadData()
  const knownTags = new Set(data.tags.map(tag => tag.id))
  if (tagIds.some((tagId: string) => !knownTags.has(tagId))) {
    res.status(400).json({ success: false, error: 'A selected tag no longer exists. Reopen the editor.' })
    return
  }
  const updated: Record<string, string[]> = {}
  const uniqueTagIds = [...new Set<string>(tagIds)]
  for (const videoId of new Set<string>(videoIds)) {
    const current = mode === 'add' ? new Set(data.videoTags[videoId] || []) : new Set<string>()
    for (const tagId of uniqueTagIds) current.add(tagId)
    data.videoTags[videoId] = [...current]
    updated[videoId] = [...current]
    persistVideoTags(videoId)
  }
  res.json({ success: true, data: { updated } })
})

// --- Batch file management (delete to recycle bin, move between folders) ---

// Shared validation for the file-mutating batch endpoints: every id must
// resolve to a real file inside the loaded folders.
function resolveVideosForFileOps(res: express.Response, videoIds: unknown): VideoInfo[] | null {
  const validId = (id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id)
  if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > 5000 || !videoIds.every(validId)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return null
  }
  const data = loadData(true)
  const videos: VideoInfo[] = []
  for (const videoId of new Set<string>(videoIds as string[])) {
    const video = findVideo(data, videoId)
    const root = video && data.scanPaths
      .map(scanPath => path.resolve(scanPath))
      .find(scanPath => isInsideVideoRoot(path.resolve(video.path), scanPath))
    if (!video || !root || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: `Video ${videoId} is missing or outside loaded folders` })
      return null
    }
    videos.push(video)
  }
  return videos
}

// PowerShell's VisualBasic FileIO is the only reliable per-file way into the
// recycle bin; "in use" errors surface as dialogs the local user can dismiss.
function deleteToRecycleBin(paths: string[]): Promise<void> {
  const list = paths.map(p => `'${p.replace(/'/g, "''")}'`).join(',')
  const script = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    `foreach ($p in @(${list})) {`,
    '  if (Test-Path -LiteralPath $p) {',
    '    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::DoNothing)',
    '  }',
    '}',
  ].join('\r\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin request timed out'))
    }, 120000)
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`recycle-bin command failed (${code}): ${stderr.trim().slice(0, 300)}`))
    })
  })
}

// Remove every trace of deleted videos: metadata, tags, watch history, face
// records and caches, and the library snapshot entry so a future same-size
// file never adopts the deleted video's identity.
function purgeVideoData(data: AppData, videoId: string) {
  delete data.videoMeta[videoId]
  delete data.videoTags[videoId]
  delete data.watchState[videoId]
  delete data.faceProcessed[videoId]
  for (const collection of data.collections ?? []) {
    collection.items = collection.items.filter(item => item.videoId !== videoId)
  }
  const removedFaces = Object.entries(data.faces)
    .filter(([, face]) => face && face.videoId === videoId)
    .map(([faceId]) => faceId)
  const affectedClusters = new Set<string>()
  for (const faceId of removedFaces) {
    const face = data.faces[faceId]
    if (face) affectedClusters.add(face.clusterId)
    delete data.faces[faceId]
    try { fs.rmSync(getFaceThumbPath(faceId), { force: true }) } catch { /* best effort */ }
  }
  for (const cluster of Object.values(data.faceClusters)) {
    if (cluster) cluster.faceIds = cluster.faceIds.filter(id => !removedFaces.includes(id))
  }
  for (const suffix of ['.jpg', '.cover.jpg']) {
    try { fs.rmSync(path.join(THUMB_DIR, `${videoId}${suffix}`), { force: true }) } catch { /* best effort */ }
  }
  try { fs.rmSync(path.join(SHOTS_DIR, videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  try { fs.rmSync(getRemuxPath(videoId), { force: true }) } catch { /* best effort */ }
  try { fs.rmSync(getHlsDir(videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  hlsProgress.delete(videoId)
  persistVideoPurge(videoId, [...affectedClusters])
}

// Permanently destroys a recycled file: locates the $I/$R metadata pair that
// Windows stores for the original path and removes both, freeing the space and
// making the file unrecoverable. Returns how many bin entries were purged
// (0 when the user already emptied the recycle bin).
function purgeFromRecycleBin(originalPath: string): Promise<number> {
  const target = originalPath.replace(/'/g, "''")
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$target = '${target}'`,
    `$binRoot = Join-Path ($target.Substring(0,2)) '$Recycle.Bin'`,
    '$purged = 0',
    `Get-ChildItem -LiteralPath $binRoot -Force -Recurse -Filter '$I*' | ForEach-Object {`,
    '  $iPath = $_.FullName',
    '  $bytes = [System.IO.File]::ReadAllBytes($iPath)',
    '  if (-not $bytes -or $bytes.Length -lt 32) { return }',
    '  $version = [BitConverter]::ToInt64($bytes, 0)',
    '  if ($version -ge 2) {',
    '    $nameLen = [BitConverter]::ToInt32($bytes, 24)',
    '    if ($bytes.Length -lt 28 + $nameLen * 2) { return }',
    '    $orig = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $nameLen * 2).TrimEnd([char]0)',
    '  } else {',
    '    $orig = ([System.Text.Encoding]::ASCII.GetString($bytes, 24, $bytes.Length - 24)).TrimEnd([char]0)',
    '  }',
    '  if ($orig -ieq $target) {',
    "    Remove-Item -LiteralPath $iPath.Replace('$I', '$R') -Force",
    '    Remove-Item -LiteralPath $iPath -Force',
    '    $script:purged++',
    '  }',
    '}',
    "Write-Output ('PURGED ' + $purged)",
  ].join('\r\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin purge timed out'))
    }, 120000)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('close', () => {
      clearTimeout(timer)
      if (stderr.trim()) console.error('[purge]', stderr.trim())
      const match = stdout.match(/PURGED (\d+)/)
      resolve(match ? Number(match[1]) : 0)
    })
    child.on('error', (err: Error) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

// --- Orphaned data: records and caches whose video no longer exists on disk ---

function listOnDiskVideoIds(): Set<string> {
  const onDisk = new Set<string>()
  const data = loadData(true)
  for (const scanPath of data.scanPaths) {
    if (fs.existsSync(scanPath)) {
      for (const entry of scanDirectoryRaw(scanPath)) onDisk.add(entry.id)
    }
  }
  return onDisk
}

function listOrphanEntries(): Array<{ id: string; name: string; path: string | null; size: number | null; kinds: string[] }> {
  const onDisk = listOnDiskVideoIds()
  const data = loadData()
  // Trash records are intentional: their files live in the recycle bin.
  const recycled = new Set(recentlyDeleted.map(entry => entry.videoId))
  const labels = readLibrarySnapshotRows()
  const kindsOf = new Map<string, Set<string>>()
  const add = (id: string, kind: string) => {
    if (onDisk.has(id) || recycled.has(id)) return
    const kinds = kindsOf.get(id)
    if (kinds) kinds.add(kind)
    else kindsOf.set(id, new Set([kind]))
  }
  for (const id of Object.keys(data.videoMeta)) add(id, 'meta')
  for (const id of Object.keys(data.videoTags)) add(id, 'tags')
  for (const id of Object.keys(data.watchState)) add(id, 'watch')
  for (const id of Object.keys(data.faceProcessed)) add(id, 'faces')
  for (const face of Object.values(data.faces)) if (face) add(face.videoId, 'faces')
  try {
    for (const file of fs.readdirSync(THUMB_DIR)) {
      const id = file.replace(/\.cover\.jpg$/, '').replace(/\.jpg$/, '')
      if (id !== file) add(id, file.endsWith('.cover.jpg') ? 'cover' : 'thumbnail')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const file of fs.readdirSync(REMUX_DIR)) {
      if (file.endsWith('.mp4')) add(file.replace(/\.mp4$/, ''), 'remux')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const dir of fs.readdirSync(SHOTS_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'shots')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const dir of fs.readdirSync(HLS_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'hls')
    }
  } catch { /* no cache dir yet */ }
  return [...kindsOf.entries()]
    .map(([id, kinds]) => ({
      id,
      name: labels[id]?.name ?? id,
      path: labels[id]?.path ?? null,
      size: labels[id]?.size ?? null,
      kinds: [...kinds].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function deleteSnapshotRow(videoId: string): void {
  db.prepare('DELETE FROM library_snapshot WHERE video_id = ?').run(videoId)
}

// A permanent delete must not survive in the daily backups either: open each
// backup and drop every row referencing the video. Best-effort — a backup that
// cannot be opened is skipped and logged. Returns how many backups were
// scrubbed.
function scrubVideoFromBackups(videoIds: string[]): number {
  let scrubbed = 0
  for (const name of listDbBackups()) {
    try {
      const backupDb = new Database(path.join(DATA_DIR, name))
      backupDb.transaction(() => {
        for (const table of ['video_meta', 'video_tags', 'watch_state', 'face_processed', 'library_snapshot']) {
          backupDb.prepare(`DELETE FROM ${table} WHERE video_id = ?`).run(videoIds)
        }
        backupDb.prepare('DELETE FROM faces WHERE video_id = ?').run(videoIds)
        backupDb.prepare('DELETE FROM collection_items WHERE video_id = ?').run(videoIds)
      })()
      backupDb.close()
      scrubbed++
    } catch (err) {
      console.error('[backup scrub]', name, err instanceof Error ? err.message : err)
    }
  }
  return scrubbed
}

// Cross-device renames fail, so a move falls back to copy + verify + unlink.
function moveVideoFile(from: string, to: string) {
  try {
    fs.renameSync(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    fs.copyFileSync(from, to)
    if (fs.statSync(from).size !== fs.statSync(to).size) {
      try { fs.rmSync(to, { force: true }) } catch { /* best effort */ }
      throw new Error('cross-drive copy could not be verified')
    }
    fs.rmSync(from, { force: true })
  }
}

app.post('/api/videos/batch-delete', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Deleting videos is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const videos = resolveVideosForFileOps(res, (req.body ?? {}).videoIds)
  if (!videos) return
  if (process.platform !== 'win32') {
    res.status(501).json({ success: false, error: 'Recycle bin deletion is only supported on Windows' })
    return
  }
  try {
    await deleteToRecycleBin(videos.map(video => path.resolve(video.path)))
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle bin deletion failed' })
    return
  }
  const data = loadData()
  const deleted: string[] = []
  const kept: Array<{ id: string; error: string }> = []
  const snapshot = loadLibrarySnapshot()
  let snapshotChanged = false
  for (const video of videos) {
    if (fs.existsSync(video.path)) {
      kept.push({ id: video.id, error: 'file still exists (locked or cancelled)' })
      continue
    }
    deleted.push(video.id)
    stashDeletedVideo(data, video)
    purgeVideoData(data, video.id)
    if (snapshot[video.id]) { delete snapshot[video.id]; snapshotChanged = true }
  }
  if (snapshotChanged) {
    saveLibrarySnapshot(snapshot)
  }
  invalidateScanCache()
  res.json({ success: true, data: { deleted, kept } })
})

app.post('/api/videos/batch-move', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Moving videos is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  const videos = resolveVideosForFileOps(res, body.videoIds)
  if (!videos) return
  const { targetPath } = body
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    res.status(400).json({ success: false, error: 'A targetPath is required' })
    return
  }
  const target = path.resolve(targetPath.trim())
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    res.status(400).json({ success: false, error: 'Target folder does not exist' })
    return
  }
  const data = loadData()
  if (!data.scanPaths.some(scanPath => isInsideVideoRoot(target, path.resolve(scanPath)) || path.resolve(scanPath) === target)) {
    res.status(400).json({ success: false, error: 'Target folder is not inside the loaded folders' })
    return
  }
  const moved: Array<{ oldId: string; newId: string; name: string; path: string }> = []
  const failed: Array<{ id: string; error: string }> = []
  const snapshot = loadLibrarySnapshot()
  let snapshotChanged = false
  for (const video of videos) {
    const source = path.resolve(video.path)
    const destination = path.join(target, video.name)
    try {
      if (source === destination) throw new Error('already in the target folder')
      if (fs.existsSync(destination)) throw new Error('a file with the same name exists in the target folder')
      moveVideoFile(source, destination)
    } catch (err) {
      failed.push({ id: video.id, error: err instanceof Error ? err.message : 'move failed' })
      continue
    }
    const newId = generateVideoId(destination)
    migrateVideoData(data, video.id, newId)
    if (snapshot[video.id]) {
      delete snapshot[video.id]
      snapshot[newId] = { path: destination, name: video.name, size: fs.statSync(destination).size }
      snapshotChanged = true
    }
    moved.push({ oldId: video.id, newId, name: video.name, path: destination })
  }
  if (snapshotChanged) {
    saveLibrarySnapshot(snapshot)
  }
  invalidateScanCache()
  res.json({ success: true, data: { moved, failed } })
})

// --- Watch state (progress + watched) ---

// Near the end counts as finished, so slightly inaccurate browser durations still complete.
function isWatchComplete(position: number, duration: number): boolean {
  if (!(duration > 0)) return false
  return position / duration >= 0.95 || duration - position <= 5
}

app.put('/api/videos/:id/progress', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Progress updates are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { id } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(id)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const body = req.body ?? {}
  const { position, duration } = body
  if (!Number.isFinite(position) || position < 0 || position > 2592000
    || (duration !== undefined && (!Number.isFinite(duration) || duration <= 0 || duration > 2592000))) {
    res.status(400).json({ success: false, error: 'Valid position and optional duration are required' })
    return
  }
  const data = loadData()
  const previous = data.watchState[id]
  const safeDuration = duration ?? previous?.duration ?? 0
  const watched = (Number.isFinite(safeDuration) && isWatchComplete(position, safeDuration)) || previous?.watched === true
  const state: WatchState = {
    position,
    duration: safeDuration,
    watched,
    lastPlayedAt: Date.now(),
  }
  data.watchState[id] = state
  persistWatch(id)
  res.json({ success: true, data: state })
})

app.put('/api/videos/:id/watched', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Watch state changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { id } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(id)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const { watched } = req.body ?? {}
  if (typeof watched !== 'boolean') {
    res.status(400).json({ success: false, error: 'watched boolean is required' })
    return
  }
  const data = loadData()
  if (!watched) {
    // Marking unwatched clears progress and removes the video from history views.
    delete data.watchState[id]
    persistWatch(id)
    res.json({ success: true, data: null })
    return
  }
  const previous = data.watchState[id]
  const state: WatchState = {
    position: previous?.position ?? 0,
    duration: previous?.duration ?? 0,
    watched: true,
    lastPlayedAt: previous?.lastPlayedAt ?? Date.now(),
  }
  data.watchState[id] = state
  persistWatch(id)
  res.json({ success: true, data: state })
})

// Clear the entire play history: every position, watched flag and timestamp.
app.post('/api/watch-state/clear', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Watch state changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const data = loadData()
  const cleared = Object.keys(data.watchState).length
  if (cleared > 0) {
    data.watchState = {}
    clearWatchRows()
  }
  res.json({ success: true, data: { cleared } })
})

// Re-apply stashed metadata for a restored video (same path → same id).
function reinstateDeletedVideo(data: AppData, record: DeletedVideoRecord): void {
  if (record.meta) data.videoMeta[record.videoId] = record.meta
  if (record.tagIds.length > 0) data.videoTags[record.videoId] = record.tagIds
  if (record.watch) data.watchState[record.videoId] = record.watch
  for (const collectionId of record.collectionIds) {
    const collection = data.collections?.find(entry => entry.id === collectionId)
    if (collection && !collection.items.some(item => item.videoId === record.videoId)) {
      collection.items.push({ videoId: record.videoId, addedAt: Date.now() })
    }
  }
  persistVideoMeta(record.videoId)
  persistVideoTags(record.videoId)
  persistWatch(record.videoId)
  persistCollections()
}

// Restore a recycled file by working directly with the recycle bin's
// on-disk format: every deletion is a `$I<id>` metadata record (original name,
// size, time) next to a `$R<id>` content file on the same volume. Matching by
// name + size and moving the content file back is deterministic, synchronous
// and language-neutral — no Shell COM dialogs involved.
function restoreFromRecycleBin(name: string, size: number, targetPath: string): Promise<boolean> {
  const esc = (value: string) => value.replace(/'/g, "''")
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$name = '" + esc(name) + "'",
    "$size = [long]" + size,
    "$target = '" + esc(targetPath) + "'",
    "foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {",
    "  if (-not $drive.IsReady) { continue }",
    "  $binRoot = Join-Path $drive.RootDirectory.FullName '$Recycle.Bin'",
    "  if (-not (Test-Path -LiteralPath $binRoot)) { continue }",
    "  foreach ($sid in Get-ChildItem -Force -LiteralPath $binRoot -Directory -ErrorAction SilentlyContinue) {",
    "    foreach ($metaFile in Get-ChildItem -Force -LiteralPath $sid.FullName -Filter '$I*' -File -ErrorAction SilentlyContinue) {",
    "      try {",
    "        $bytes = [System.IO.File]::ReadAllBytes($metaFile.FullName)",
    "        if ($bytes.Length -lt 28) { continue }",
    "        $nameLen = [BitConverter]::ToInt32($bytes, 24)",
    "        if ($nameLen -le 0 -or $nameLen -gt 4096) { continue }",
    "        if ($bytes.Length -lt 28 + $nameLen * 2) { continue }",
    "        $origName = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $nameLen * 2).TrimEnd([char]0)",
    "        $origSize = [BitConverter]::ToInt64($bytes, 8)",
    "        if ($origSize -ne $size) { continue }",
    "        # v1 records carry the bare name, v2 records the full original path.",
    "        if ($origName.Contains('\')) { if ($origName -ine $target) { continue } } elseif ($origName -cne $name) { continue }",
    "        $rPath = $metaFile.FullName.Replace('$I', '$R')",
    "        if (-not (Test-Path -LiteralPath $rPath)) { continue }",
    "        $targetDir = Split-Path -Parent $target",
    "        if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }",
    "        if (Test-Path -LiteralPath $target) { exit 4 }",
    "        Move-Item -Force -LiteralPath $rPath -Destination $target",
    "        Remove-Item -Force -LiteralPath $metaFile.FullName",
    "        exit 0",
    "      } catch { continue }",
    "    }",
    "  }",
    "}",
    "exit 3",
  ].join('\r\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin restore timed out'))
    }, 30000)
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(true)
      else reject(new Error(code === 3 ? 'No matching file found in the recycle bin (matched by name and size — it may have been emptied or permanently deleted)'
        : code === 4 ? 'A file with the same name already exists at the original location. Resolve the conflict or restore manually from the recycle bin.'
        : `recycle-bin restore failed (${code}): ${stderr.trim().slice(0, 200)}`))
    })
  })
}

function waitForFile(filePath: string, timeoutMs = 10000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  return new Promise(resolve => {
    const tick = () => {
      if (fs.existsSync(filePath)) { resolve(true); return }
      if (Date.now() >= deadline) { resolve(false); return }
      setTimeout(tick, 400)
    }
    tick()
  })
}

app.get('/api/trash', (_req, res) => {
  res.json({ success: true, data: {
    items: recentlyDeleted.map(record => ({
      videoId: record.videoId, path: record.path, name: record.name,
      size: record.size, deletedAt: record.deletedAt,
    })),
  } })
})

app.post('/api/trash/:videoId/restore', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Restore is only available to local clients' })
    return
  }
  const { videoId } = req.params
  const record = recentlyDeleted.find(entry => entry.videoId === videoId)
  if (!record) { res.status(404).json({ success: false, error: 'Trash record not found' }); return }
  try {
    if (!fs.existsSync(record.path)) {
      await restoreFromRecycleBin(record.name, record.size, record.path)
      const back = await waitForFile(record.path)
      if (!back) {
        res.status(409).json({ success: false, error: 'Restore did not finish: the file never reappeared at its original location (the folder may be gone, or there is a name conflict). Restore it manually from the recycle bin.' })
        return
      }
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle-bin restore failed' })
    return
  }
  const data = loadData()
  reinstateDeletedVideo(data, record)
  recentlyDeleted = recentlyDeleted.filter(entry => entry.videoId !== videoId)
  deleteDeletedRow(videoId)
  invalidateScanCache()
  res.json({ success: true, data: { videoId, path: record.path, name: record.name } })
})

app.delete('/api/trash/:videoId', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Trash changes are only available to local clients' })
    return
  }
  const { videoId } = req.params
  const before = recentlyDeleted.length
  recentlyDeleted = recentlyDeleted.filter(entry => entry.videoId !== videoId)
  if (recentlyDeleted.length === before) {
    res.status(404).json({ success: false, error: 'Trash record not found' })
    return
  }
  deleteDeletedRow(videoId)
  res.json({ success: true })
})

// Opens the folder that held a recycled file in Windows Explorer — the file
// itself lives in the recycle bin, so the parent folder is what remains to
// inspect. Host-only by design.
app.post('/api/trash/:videoId/reveal', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Reveal is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  const record = recentlyDeleted.find(entry => entry.videoId === videoId)
  if (!record) {
    res.status(404).json({ success: false, error: 'Trash record not found' })
    return
  }
  if (process.platform !== 'win32') {
    res.status(501).json({ success: false, error: 'Reveal is only supported on Windows' })
    return
  }
  const folder = path.dirname(path.resolve(record.path))
  if (!fs.existsSync(folder)) {
    res.status(404).json({ success: false, error: 'The folder no longer exists' })
    return
  }
  const child = spawn('C:\\Windows\\explorer.exe', [folder], { shell: false, stdio: 'ignore', detached: true })
  child.once('error', () => {
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Windows Explorer could not be started' })
  })
  child.once('spawn', () => {
    child.unref()
    res.json({ success: true, data: null })
  })
})

// Destroys the recycled file permanently: the recycle bin entry is purged from
// disk (unrecoverable) and the restore record is removed. Host-only by design.
app.post('/api/trash/:videoId/purge', async (req, res) => {  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Purging is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  const record = recentlyDeleted.find(entry => entry.videoId === videoId)
  if (!record) {
    res.status(404).json({ success: false, error: 'Trash record not found' })
    return
  }
  try {
    const purged = await purgeFromRecycleBin(record.path)
    // The metadata and caches must not survive either — this is the point of
    // the purge. The daily backups get scrubbed as well, so "archaeology" in
    // videovault.db.bak-* finds nothing.
    purgeVideoData(loadData(), videoId)
    const backupsScrubbed = scrubVideoFromBackups([videoId])
    recentlyDeleted = recentlyDeleted.filter(entry => entry.videoId !== videoId)
    deleteDeletedRow(videoId)
    res.json({ success: true, data: { purged, backupsScrubbed } })
  } catch (err) {
    res.status(500).json({ success: false, error: `Purge failed: ${(err as Error).message}` })
  }
})

// --- Orphaned data report + cleanup ---

app.get('/api/library/orphans', (req, res) => {
  res.json({ success: true, data: { entries: listOrphanEntries() } })
})

app.post('/api/library/orphans/cleanup', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Cleanup is only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const ids = (req.body ?? {}).ids
  if (!Array.isArray(ids) || ids.length === 0
    || ids.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]{1,16}$/.test(id))) {
    res.status(400).json({ success: false, error: 'A non-empty ids array of valid video ids is required' })
    return
  }
  const data = loadData(true)
  const onDisk = listOnDiskVideoIds()
  const cleaned: string[] = []
  for (const id of ids as string[]) {
    if (onDisk.has(id)) continue // a live video is never a cleanup target
    purgeVideoData(data, id)
    deleteSnapshotRow(id)
    cleaned.push(id)
  }
  const backupsScrubbed = cleaned.length > 0 ? scrubVideoFromBackups(cleaned) : 0
  if (cleaned.length > 0) noteLibraryChanged()
  res.json({ success: true, data: { cleaned: cleaned.length, backupsScrubbed } })
})

// --- Countries & Scenes lists ---
app.get('/api/countries', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.countries })
})

app.put('/api/countries', (req, res) => {
  const { countries } = req.body
  if (!Array.isArray(countries)) {
    res.status(400).json({ success: false, error: 'countries array required' })
    return
  }
  const data = loadData()
  data.countries = countries
  persistSetting('countries')
  res.json({ success: true, data: data.countries })
})

app.get('/api/scenes', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scenes })
})

app.put('/api/scenes', (req, res) => {
  const { scenes } = req.body
  if (!Array.isArray(scenes)) {
    res.status(400).json({ success: false, error: 'scenes array required' })
    return
  }
  const data = loadData()
  data.scenes = scenes
  persistSetting('scenes')
  res.json({ success: true, data: data.scenes })
})

app.get('/api/persons', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.persons })
})

app.put('/api/persons', (req, res) => {
  const { persons } = req.body
  if (!Array.isArray(persons)) {
    res.status(400).json({ success: false, error: 'persons array required' })
    return
  }
  const data = loadData()
  data.persons = persons
  persistSetting('persons')
  res.json({ success: true, data: data.persons })
})

interface NameEvidence {
  kind: 'filename' | 'subtitle' | 'providedText' | 'manualLabel'
  source: string
  excerpt: string
}

interface NameCandidate {
  name: string
  evidence: NameEvidence[]
}

function personNameKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

function normalizePersonName(value: unknown): string | null {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value)) return null
  const name = value.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  if (name.length < 2 || name.length > 80 || name.split(' ').length > 6
    || !/^[\p{L}][\p{L}\p{M} '’·・.\-]*$/u.test(name)
    || /^(?:other|unknown|新人物|person(?:\s+(?:\d+|n))?|cast|starring|actors?|actress(?:es)?|主演|演员|出演|人物|角色|姓名|名字|name|配音|演出)$/iu.test(name)) return null
  return name
}

function nameMatchText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[_.]/g, ' ').replace(/\s+/gu, ' ').trim()
}

function findTextName(text: string, name: string): number {
  let start = 0
  while (start <= text.length - name.length) {
    const index = text.indexOf(name, start)
    if (index < 0) return -1
    if ((!/[a-z]/.test(name[0]) || !/[a-z]/.test(text[index - 1] || ''))
      && (!/[a-z]/.test(name[name.length - 1]) || !/[a-z]/.test(text[index + name.length] || ''))) return index
    start = index + 1
  }
  return -1
}

function readNameSubtitle(filePath: string, directory: string): string {
  const limit = 512 * 1024
  const before = fs.lstatSync(filePath)
  if (before.isSymbolicLink() || !before.isFile()
    || path.dirname(fs.realpathSync(filePath)) !== directory) throw new Error('unsafe subtitle')
  if (before.size > limit) throw new Error('oversized subtitle')
  const file = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
  let bytes: Buffer
  try {
    const opened = fs.fstatSync(file)
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino
      || fs.lstatSync(filePath).isSymbolicLink()
      || path.dirname(fs.realpathSync(filePath)) !== directory) throw new Error('unsafe subtitle')
    if (opened.size > limit) throw new Error('oversized subtitle')
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    while (length < buffer.length) {
      const count = fs.readSync(file, buffer, length, buffer.length - length, length)
      if (!count) break
      length += count
    }
    if (length > limit) throw new Error('oversized subtitle')
    bytes = buffer.subarray(0, length)
  } finally {
    fs.closeSync(file)
  }
  let text: string
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    const littleEndian = bytes[0] === 0xff
    bytes = bytes.subarray(2)
    if (bytes.length % 2) throw new Error('unsupported subtitle encoding')
    if (!littleEndian) bytes = Buffer.from(bytes).swap16()
    text = bytes.toString('utf16le')
  } else {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3)
    text = bytes.toString('utf8')
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('unsupported subtitle encoding')
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\uD800-\uDFFF]/u.test(text)) throw new Error('unsupported subtitle encoding')
  return text
}

function getNameSuggestions(data: AppData, video: VideoInfo, providedText?: string) {
  const warnings = new Set<string>()
  const candidates = new Map<string, NameCandidate>()
  const vocabulary = new Map<string, string>()
  const basename = path.basename(video.path)
  const stem = path.basename(basename, path.extname(basename))
  const manualName = normalizePersonName(video.meta.person)
  for (const value of [manualName, ...(Array.isArray(data.persons) ? data.persons : [])]) {
    const name = normalizePersonName(value)
    if (name && !vocabulary.has(personNameKey(name))) vocabulary.set(personNameKey(name), name)
  }
  const knownNames = [...vocabulary.values()].map(name => ({ name, match: nameMatchText(name) }))
  let scannedSources = 0
  const add = (name: string, kind: NameEvidence['kind'], source: string, text: string, start = 0) => {
    const key = personNameKey(name)
    const candidate = candidates.get(key) || { name, evidence: [] }
    const excerptText = text.replace(/\s+/gu, ' ').trim()
    if (excerptText.length > 240) warnings.add('Evidence excerpts truncated to 240 characters.')
    const evidence = { kind, source: path.basename(source), excerpt: excerptText.slice(start, start + 240) }
    if (candidate.evidence.some(item => item.kind === evidence.kind
      && personNameKey(item.source) === personNameKey(evidence.source)
      && personNameKey(item.excerpt) === personNameKey(evidence.excerpt))) return
    if (candidate.evidence.length < 5) candidate.evidence.push(evidence)
    else warnings.add('Evidence truncated to 5 entries per candidate.')
    candidates.set(key, candidate)
  }
  const scan = (kind: NameEvidence['kind'], source: string, text: string) => {
    scannedSources++
    for (const rawLine of text.split(/\r\n|[\n\r\u2028\u2029]/u)) {
      const line = rawLine.normalize('NFKC').replace(/\s+/gu, ' ').trim()
      if (!line) continue
      const displayLine = line.replace(/[_.]/g, ' ').replace(/\s+/gu, ' ').trim()
      const matchedText = displayLine.toLowerCase()
      for (const known of knownNames) {
        const index = findTextName(matchedText, known.match)
        const start = line.length <= 240 ? 0 : Math.max(0, index - 60)
        if (index >= 0) add(known.name, kind, source, line.length <= 240 ? line : displayLine, start)
      }
      const label = kind === 'filename'
        ? /(?:^|[_.\s-])(?:主演|演员|出演|cast|starring)\s*:\s*(.+)$/iu.exec(line)
        : /^(?:主演|演员|出演|cast|starring)\s*:\s*(.+)$/iu.exec(line)
      if (!label) continue
      const names = kind === 'filename' ? label[1].replace(/[_.]/g, ' ') : label[1]
      let offset = 0
      for (const value of names.split(/[,、;；&/|。]+/u)) {
        const index = names.indexOf(value, offset)
        offset = index + value.length
        const name = normalizePersonName(value)
        const start = line.length <= 240 ? 0 : Math.max(0, label.index + label[0].length - label[1].length + index - 60)
        if (name) add(vocabulary.get(personNameKey(name)) || name, kind, source, line, start)
      }
    }
  }
  if (manualName) {
    scannedSources++
    add(manualName, 'manualLabel', basename, video.meta.person)
  }
  scan('filename', basename, stem)
  if (providedText !== undefined) scan('providedText', 'providedText', providedText)
  try {
    const directory = fs.realpathSync(path.dirname(video.path))
    const sidecars = fs.readdirSync(directory).filter(name => {
      const extension = path.extname(name)
      if (!/^\.(?:srt|vtt)$/i.test(extension)) return false
      const candidateStem = name.slice(0, -extension.length).toLowerCase()
      const videoStem = stem.toLowerCase()
      return candidateStem === videoStem || (candidateStem.startsWith(videoStem)
        && /^\.[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(candidateStem.slice(videoStem.length)))
    }).sort(compareStableIds)
    if (sidecars.length > 6) warnings.add('Subtitle sidecars truncated to 6 files.')
    for (const sidecar of sidecars.slice(0, 6)) {
      try {
        scan('subtitle', sidecar, readNameSubtitle(path.join(directory, sidecar), directory))
      } catch (error) {
        const reason = error instanceof Error && ['unsafe subtitle', 'oversized subtitle', 'unsupported subtitle encoding'].includes(error.message)
          ? error.message : 'unreadable subtitle'
        warnings.add(`${sidecar}: skipped ${reason}.`)
      }
    }
  } catch {
    warnings.add(`${basename}: subtitle directory could not be read.`)
  }
  const sorted = [...candidates.values()].sort((a, b) => b.evidence.length - a.evidence.length
    || compareStableIds(personNameKey(a.name), personNameKey(b.name)) || compareStableIds(a.name, b.name))
  if (sorted.length > 20) warnings.add('Candidates truncated to 20 names.')
  return { candidates: sorted.slice(0, 20), warnings: [...warnings], scannedSources }
}

app.post('/api/videos/:videoId/name-suggestions', (req, res) => {
  const { videoId } = req.params
  const body = req.body === undefined ? {} : req.body
  if (!/^v_[a-z0-9]+$/.test(videoId) || !body || typeof body !== 'object' || Array.isArray(body)
    || (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > 20000))) {
    res.status(400).json({ success: false, error: 'Invalid video id or text (maximum 20000 characters)' })
    return
  }
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video) {
      res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
      return
    }
    res.json({ success: true, data: getNameSuggestions(data, video, body.text) })
  } catch {
    res.status(500).json({ success: false, error: 'Name suggestions could not be read' })
  }
})

app.put('/api/videos/:videoId/person-name', (req, res) => {
  const { videoId } = req.params
  const body = req.body
  if (!/^v_[a-z0-9]+$/.test(videoId) || !body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ success: false, error: 'Invalid video id or confirmation body' })
    return
  }
  const name = normalizePersonName(body.name)
  const { expectedPerson, clusterId, expectedClusterName } = body
  if (!name || typeof expectedPerson !== 'string'
    || (clusterId !== undefined && (typeof clusterId !== 'string' || !clusterId.trim() || clusterId.length > 100
      || typeof expectedClusterName !== 'string'))
    || (expectedClusterName !== undefined && typeof expectedClusterName !== 'string')) {
    res.status(400).json({ success: false, error: 'A valid name and expected current names are required' })
    return
  }
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video) {
      res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
      return
    }
    if ((video.meta.person || '') !== expectedPerson) {
      res.status(409).json({ success: false, error: 'Video person has changed' })
      return
    }
    let cluster: FaceCluster | null = null
    if (clusterId !== undefined) {
      cluster = Object.prototype.hasOwnProperty.call(data.faceClusters, clusterId) ? data.faceClusters[clusterId] : null
      const activeVideoIds = getActiveVideoIds(data)
      // Membership records, not cached faceIds or identity similarity, establish activity.
      if (!cluster || !Object.values(data.faces).some(face => face && face.clusterId === clusterId && activeVideoIds.has(face.videoId))) {
        res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
        return
      }
      if (cluster.name !== expectedClusterName) {
        res.status(409).json({ success: false, error: 'Cluster name has changed' })
        return
      }
    }
    data.videoMeta[videoId] = { ...video.meta, person: name }
    const persons = Array.isArray(data.persons) ? data.persons : []
    if (!persons.some(person => typeof person === 'string' && personNameKey(person) === personNameKey(name))) {
      data.persons = [...persons, name]
    }
    if (cluster) cluster.name = name
    persistVideoMeta(videoId)
    persistSetting('persons')
    if (cluster) persistFaces([], [cluster.id], [])
    res.json({ success: true, data: {
      person: name,
      persons: data.persons.filter(person => typeof person === 'string'),
      cluster: cluster ? { id: cluster.id, name: cluster.name } : null,
    } })
  } catch {
    res.status(500).json({ success: false, error: 'Person name could not be saved' })
  }
})

// --- Safe file streaming ---
// Destroy the read stream when the client disconnects mid-stream; otherwise
// aborted range requests leak file handles until the server hits EMFILE.
function streamFile(filePath: string, res: express.Response, options?: { start?: number; end?: number }) {
  const stream = fs.createReadStream(filePath, options)
  // Without this handler a read error (file replaced, drive gone) surfaces as an
  // unhandled 'error' event and the response hangs until the socket times out.
  stream.on('error', (err: Error) => {
    if (!stream.destroyed) stream.destroy()
    if (res.headersSent) res.destroy(err)
    else res.status(500).json({ success: false, error: 'Failed to read file' })
  })
  stream.pipe(res)
  res.on('close', () => { if (!stream.destroyed) stream.destroy() })
}

// --- Range header parsing ---
// Returns null when the header should be ignored (reply with the full body),
// 'unsatisfiable' when it is a byte range we cannot serve (reply 416).
type RangeSpec = { start: number; end: number }

function parseRangeHeader(header: string | undefined, fileSize: number): RangeSpec | null | 'unsatisfiable' {
  if (!header) return null
  const match = /^bytes=(.*)$/.exec(header.trim())
  // RFC 7233: a range unit we do not understand must be ignored.
  if (!match) return null
  const spec = match[1].trim()
  // Multi-range responses are not implemented; ignoring the header is allowed.
  if (spec.includes(',')) return null

  const dash = spec.indexOf('-')
  if (dash < 0) return 'unsatisfiable'
  const rawStart = spec.slice(0, dash).trim()
  const rawEnd = spec.slice(dash + 1).trim()
  if (!rawStart && !rawEnd) return 'unsatisfiable'
  if (rawStart && !/^\d+$/.test(rawStart)) return 'unsatisfiable'
  if (rawEnd && !/^\d+$/.test(rawEnd)) return 'unsatisfiable'

  let start: number
  let end: number
  if (!rawStart) {
    // suffix-byte-range-spec: the last N bytes of the representation.
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, fileSize - suffix)
    end = fileSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Math.min(Number(rawEnd), fileSize - 1) : fileSize - 1
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'unsatisfiable'
  if (start > end || start >= fileSize) return 'unsatisfiable'
  return { start, end }
}

// --- Video streaming ---
app.get('/video-stream/:videoId', async (req, res) => {
  const { videoId } = req.params
  // Hot path: an index lookup plus one stat — no full scan walk, no entry
  // decoration, no ensureDataDir or defaults write.
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }

  let servePath = resolved.path
  const mimeTypes: Record<string, string> = {
    mp4: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
    mov: 'video/quicktime', wmv: 'video/x-ms-wmv', flv: 'video/x-flv',
    webm: 'video/webm', m4v: 'video/x-m4v', mpg: 'video/mpeg',
    mpeg: 'video/mpeg', '3gp': 'video/3gpp', ts: 'video/mp2t',
  }
  let contentType = mimeTypes[resolved.extension] || 'video/mp4'

  // A generated MP4 twin always beats the original container; ?remux=1 asks
  // for one to be created on the spot (the browser retries with this flag
  // after the native container failed to decode).
  const remuxedPath = getRemuxPath(videoId)
  if (REMUX_EXTENSIONS.has(resolved.extension) && fs.existsSync(remuxedPath)) {
    servePath = remuxedPath
    contentType = 'video/mp4'
  } else if (req.query.remux === '1') {
    if (!REMUX_EXTENSIONS.has(resolved.extension)) {
      res.status(409).json({ success: false, error: 'This file already uses a browser-friendly container; remuxing cannot help' })
      return
    }
    // A legacy codec survives any remux — refuse fast instead of converting
    // gigabytes into another unplayable file.
    if (typeof loadData().videoMeta[videoId]?.codec !== 'string') await captureVideoCodec(videoId, resolved.path)
    const codec = loadData().videoMeta[videoId]?.codec
    if (typeof codec === 'string' && LEGACY_VIDEO_CODECS.has(codec)) {
      res.status(409).json({ success: false, error: `The video codec (${codec.toUpperCase()}) cannot be decoded by browsers, so remuxing cannot help — use the system player` })
      return
    }
    const duration = loadData().videoMeta[videoId]?.duration
    const ok = await remuxToMp4(videoId, resolved.path, duration)
    if (!ok) {
      res.status(409).json({ success: false, error: 'The streams in this file cannot be remuxed into a browser-compatible container' })
      return
    }
    servePath = remuxedPath
    contentType = 'video/mp4'
  }

  const fileSize = fs.statSync(servePath).size
  const range = parseRangeHeader(req.headers.range, fileSize)
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${fileSize}`, 'Accept-Ranges': 'bytes' })
    res.end()
    return
  }

  if (range) {
    const { start, end } = range
    const chunkSize = end - start + 1
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
    })
    streamFile(servePath, res, { start, end })
  } else {
    res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': contentType })
    streamFile(servePath, res)
  }
})

// --- HLS live-transcode playback ---
// The manifest request doubles as the transcode trigger: the first fetcher
// starts ffmpeg and waits for the first segment, later fetchers join the run
// in progress. Both routes refresh the job's idle clock — their traffic is
// what proves somebody is still watching.

app.get('/video-stream/:videoId/hls/index.m3u8', (req, res) => {
  void requestHlsManifest(res, req.params.videoId)
})

app.get('/video-stream/:videoId/hls/:file', (req, res) => {
  const { videoId } = req.params
  const file = String(req.params.file)
  // Only run-token segment names are served; anything else (and any path
  // separator) is a miss. .ts.tmp files stay invisible for the same reason.
  if (!/^seg[a-z0-9]+_\d{5}\.ts$/i.test(file)) {
    res.status(404).json({ success: false, error: 'Not found' })
    return
  }
  touchHlsActivity(videoId)
  const segPath = path.join(getHlsDir(videoId), file)
  let stat: fs.Stats
  try {
    stat = fs.statSync(segPath)
    if (!stat.isFile()) throw new Error('not a file')
  } catch {
    // Normal mid-transcode: the manifest listed a segment ffmpeg has not
    // finished; hls.js retries on its own schedule.
    res.status(404).json({ success: false, error: 'Segment not ready' })
    return
  }
  res.writeHead(200, {
    'Content-Type': 'video/mp2t',
    'Content-Length': stat.size,
    // Segment content for a given run-token URL never changes (temp_file +
    // atomic rename), so aggressive caching is safe — even across rewinds.
    'Cache-Control': 'public, max-age=31536000, immutable',
  })
  streamFile(segPath, res)
})

// Pollable live-transcode status for the player's progress chip. Polling also
// counts as watching: it refreshes the idle clock like manifest/segment reads.
app.get('/api/videos/:videoId/hls-status', (req, res) => {
  const { videoId } = req.params
  if (!lookupVideoRaw(videoId)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  touchHlsActivity(videoId)
  const progress = hlsProgress.get(videoId)
  if (progress) {
    res.json({ success: true, data: progress })
    return
  }
  res.json({
    success: true,
    data: { running: false, percent: 0, speed: null, done: hlsManifestCompleted(videoId) },
  })
})

// --- Thumbnail cache ---
function getThumbPath(videoId: string): string {
  return path.join(THUMB_DIR, `${videoId}.jpg`)
}

function getCoverPath(videoId: string): string {
  return path.join(THUMB_DIR, `${videoId}.cover.jpg`)
}

// --- Raw video lookup index ---
// Shared by /video-stream (hit per range request) and findVideo (hit by
// thumbnails, shots, progress and every other per-video endpoint). Resolving
// an id through scanDirectory costs a decorated walk of every scan path —
// hundreds of milliseconds of synchronous event-loop blocking per call on
// large libraries, which stalled playback behind the background
// face-detection streams and thumbnail generation. An index hit whose file
// still stats is served immediately; any miss or vanished file falls back to
// exactly one fresh scan, keeping the freshness of a per-request scan for
// moves, renames, new files and removed scan paths.
let videoRawIndex: Map<string, RawVideoEntry> | null = null

function getVideoRawIndex(): Map<string, RawVideoEntry> {
  if (!videoRawIndex) {
    videoRawIndex = new Map()
    for (const scanPath of loadData(true).scanPaths) {
      if (fs.existsSync(scanPath)) {
        for (const entry of scanDirectoryRaw(scanPath)) videoRawIndex.set(entry.id, entry)
      }
    }
  }
  return videoRawIndex
}

// Index hit plus a live file answers immediately; anything else rebuilds once
// from a fresh scan before giving up.
function lookupVideoRaw(videoId: string): RawVideoEntry | null {
  const statEntry = (entry: RawVideoEntry | undefined): RawVideoEntry | null => {
    if (!entry) return null
    try {
      return fs.statSync(entry.path).isFile() ? entry : null
    } catch {
      return null
    }
  }
  const hit = statEntry(videoRawIndex?.get(videoId))
  if (hit) return hit
  videoRawIndex = null
  return statEntry(getVideoRawIndex().get(videoId))
}

function findVideo(data: AppData, videoId: string): VideoInfo | null {
  const raw = lookupVideoRaw(videoId)
  if (!raw) return null
  return {
    id: raw.id,
    name: raw.name,
    path: raw.path,
    size: raw.size,
    extension: raw.extension,
    lastModified: raw.lastModified,
    tagIds: data.videoTags[raw.id] || [],
    meta: data.videoMeta[raw.id] || { ...defaultMeta },
    watch: data.watchState?.[raw.id] ?? null,
  }
}

// --- Library snapshot: tracks the last scan so moves and renames can be detected ---

interface LibrarySnapshotEntry {
  path: string
  name: string
  size: number
}

type LibrarySnapshot = Record<string, LibrarySnapshotEntry>

function loadLibrarySnapshot(): LibrarySnapshot {
  return readLibrarySnapshotRows()
}

function nameSimilarity(a: string, b: string): number {
  if (a === b) return 1
  if (!a.length || !b.length) return 0
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = curr
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length)
}

function migrateVideoData(data: AppData, oldId: string, newId: string) {
  const meta = data.videoMeta[oldId]
  if (meta) data.videoMeta[newId] = { ...(data.videoMeta[newId] || { ...defaultMeta }), ...meta }
  delete data.videoMeta[oldId]
  const oldTags = data.videoTags[oldId]
  if (oldTags) data.videoTags[newId] = [...new Set([...(data.videoTags[newId] || []), ...oldTags])]
  delete data.videoTags[oldId]
  const watch = data.watchState[oldId]
  if (watch) data.watchState[newId] = watch
  delete data.watchState[oldId]
  if (data.faceProcessed[oldId]) data.faceProcessed[newId] = true
  delete data.faceProcessed[oldId]
  // Collection items keep their position; only the video identity moves.
  for (const collection of data.collections ?? []) {
    for (const item of collection.items) {
      if (item.videoId === oldId) item.videoId = newId
    }
  }
  for (const face of Object.values(data.faces)) {
    if (face.videoId === oldId) face.videoId = newId
  }
  // Thumbnail and screenshot caches are keyed by the path-derived id; move them
  // so covers keep working without regeneration.
  for (const suffix of ['.jpg', '.cover.jpg']) {
    const from = path.join(THUMB_DIR, `${oldId}${suffix}`)
    const to = path.join(THUMB_DIR, `${newId}${suffix}`)
    if (fs.existsSync(from) && !fs.existsSync(to)) {
      try { fs.renameSync(from, to) } catch { /* keep the cache under the old id */ }
    }
  }
  const fromDir = path.join(SHOTS_DIR, oldId)
  const toDir = path.join(SHOTS_DIR, newId)
  if (fs.existsSync(fromDir) && !fs.existsSync(toDir)) {
    try { fs.renameSync(fromDir, toDir) } catch { /* keep the cache under the old id */ }
  }
  const fromRemux = getRemuxPath(oldId)
  const toRemux = getRemuxPath(newId)
  if (fs.existsSync(fromRemux) && !fs.existsSync(toRemux)) {
    try { fs.renameSync(fromRemux, toRemux) } catch { /* keep the cache under the old id */ }
  }
  // A live transcode writes into the directory that is about to move, so it is
  // abandoned rather than renamed; a finished VOD cache just follows the id.
  const hlsJob = hlsJobs.get(oldId)
  if (hlsJob) {
    abandonHlsJob(hlsJob, 'The video moved — live transcoding restarts on the next play')
  } else {
    const fromHls = getHlsDir(oldId)
    const toHls = getHlsDir(newId)
    if (fs.existsSync(fromHls) && !fs.existsSync(toHls)) {
      try { fs.renameSync(fromHls, toHls) } catch { /* keep the cache under the old id */ }
    }
  }
  persistVideoMigration(oldId, newId)
}

// Match re-appeared files against vanished ones (moves and renames) and carry
// their labels, ratings, covers, watch state and face records over. Only unique,
// confident matches migrate: equal size is required and the file name must agree,
// because duplicate files of the same size exist legitimately.
function reconcileLibrary(data: AppData, current: VideoInfo[]): Array<{ videoId: string; oldId: string; name: string }> {
  const snapshot = loadLibrarySnapshot()
  const currentIds = new Set(current.map(v => v.id))
  const disappeared = Object.keys(snapshot).filter(id => !currentIds.has(id))
  const added = current.filter(v => !snapshot[v.id])
  const migrations: Array<{ videoId: string; oldId: string; name: string }> = []

  if (disappeared.length && added.length) {
    const norm = (s: string) => s.trim().toLowerCase()
    const candidates = new Map<string, Array<{ oldId: string; score: number; sameName: boolean }>>()
    for (const addedVideo of added) {
      for (const oldId of disappeared) {
        const entry = snapshot[oldId]
        if (entry.size !== addedVideo.size) continue
        const nameA = norm(entry.name)
        const nameB = norm(addedVideo.name)
        const sameName = nameA === nameB
        const similarity = nameSimilarity(nameA, nameB)
        if (!sameName && similarity < 0.5) continue
        let score = sameName ? 2 : similarity
        const oldDuration = data.videoMeta[oldId]?.duration
        const newDuration = addedVideo.meta.duration
        if (oldDuration && newDuration && Math.abs(oldDuration - newDuration) < 2) score += 1
        const list = candidates.get(addedVideo.id) ?? []
        list.push({ oldId, score, sameName })
        candidates.set(addedVideo.id, list)
      }
    }
    const claimed = new Set<string>()
    for (const [newId, list] of candidates) {
      list.sort((a, b) => b.score - a.score)
      const best = list[0]
      // A tie means two vanished files could equally be this one; stay hands-off.
      if (list.length > 1 && list[1].score === best.score) continue
      if (claimed.has(best.oldId)) continue
      claimed.add(best.oldId)
      migrateVideoData(data, best.oldId, newId)
      migrations.push({ videoId: newId, oldId: best.oldId, name: current.find(v => v.id === newId)?.name ?? '' })
    }
  }

  // Rebuild from the fresh scan; ids, paths and sizes may all have changed.
  // mtimes are intentionally excluded so touching files never rewrites the snapshot.
  const nextSnapshot: LibrarySnapshot = {}
  for (const video of current) {
    nextSnapshot[video.id] = { path: video.path, name: video.name, size: video.size }
  }
  if (JSON.stringify(nextSnapshot) !== JSON.stringify(snapshot)) {
    saveLibrarySnapshot(nextSnapshot)
  }
  return migrations
}

function pruneLibrarySnapshot(scanPath: string) {
  const snapshot = loadLibrarySnapshot()
  const prefix = scanPath.endsWith(path.sep) ? scanPath : scanPath + path.sep
  const pruned = Object.fromEntries(
    Object.entries(snapshot).filter(([, entry]) => !entry.path.startsWith(prefix)),
  )
  if (Object.keys(pruned).length !== Object.keys(snapshot).length) {
    saveLibrarySnapshot(pruned)
  }
}

// On-demand server-side thumbnail generation with ffmpeg.
// A capped pool of ffmpeg processes keeps burst scrolls from forking hundreds.
const THUMB_WIDTH = 320
const FFMPEG_MAX_CONCURRENT = 4
let activeFfmpeg = 0
const ffmpegWaiters: Array<() => void> = []
const thumbJobs = new Map<string, Promise<boolean>>()

// Run a pooled ffmpeg process and collect stderr for parsing (scene
// detection, probing). The pool bounds concurrency with thumbnail generation.
function runFfmpegCollect(args: string[], timeoutMs = 60000): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeFfmpeg--
      const next = ffmpegWaiters.shift()
      if (next) next()
      fn()
    }
    let timer: NodeJS.Timeout | undefined
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { finish(() => reject(new Error('ffmpeg is unavailable'))); return }
      activeFfmpeg++
      let output = ''
      const proc = spawn(ffmpegPath, ['-hide_banner', '-nostats', '-y', ...args], { windowsHide: true })
      timer = setTimeout(() => {
        proc.kill()
        finish(() => reject(new Error('ffmpeg timed out')))
      }, timeoutMs)
      proc.stderr?.on('data', (d: Buffer) => { output += d.toString() })
      proc.on('close', () => finish(() => resolve(output)))
      proc.on('error', (err: Error) => finish(() => reject(err)))
    }
    launch()
  })
}

function runFfmpeg(args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { resolve(false); return }
      activeFfmpeg++
      const proc = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true })
      proc.stderr?.on('data', (d: Buffer) => console.error('[ffmpeg]', d.toString().trim()))
      proc.on('close', code => finish(code === 0))
      proc.on('error', (err: Error) => { console.error('[ffmpeg spawn error]', err.message); finish(false) })
      function finish(ok: boolean) {
        activeFfmpeg--
        const next = ffmpegWaiters.shift()
        if (next) next()
        resolve(ok)
      }
    }
    launch()
  })
}

// --- On-demand container remux ---
// Browsers only demux a handful of containers (MP4/WebM). Files in Flash-era
// or other wrappers (FLV, MKV, AVI, MPEG-PS/TS...) usually still carry
// H.264/AAC streams the browser CAN decode, so a lossless `-c copy` remux into
// MP4 makes them playable without re-encoding. Streams whose codecs themselves
// are unsupported (WMV3...) fail the remux and the client falls back to the
// system player. Generated once per video into data/remuxed/<id>.mp4.
const REMUX_EXTENSIONS = new Set([
  'flv', 'mkv', 'avi', 'wmv', 'asf', 'divx', 'mpg', 'mpeg', 'mpe', 'ts', 'm2ts', 'vob', '3gp', '3g2',
])

// Codecs no browser can decode even inside a friendly container. Remuxing a
// file that carries one produces an equally unplayable file, so the attempt is
// refused up front. Keep in sync with LEGACY_VIDEO_CODECS in src/lib/types.ts.
const LEGACY_VIDEO_CODECS = new Set([
  'vp6', 'vp6f', 'vp6a', 'h263', 'h263i', 'flv1', 'wmv1', 'wmv2', 'wmv3',
  'wmv3image', 'wmva', 'vc1', 'mpeg4', 'msmpeg4v1', 'msmpeg4v2', 'msmpeg4v3',
  'rv30', 'rv40', 'theora', 'indeo3', 'indeo4', 'indeo5',
])

function getRemuxPath(videoId: string): string {
  return path.join(REMUX_DIR, `${videoId}.mp4`)
}

// Live remux/convert progress (% of the source duration + encoder speed),
// surfaced through /api/videos/:videoId/remux-progress while a job runs.
// `done`/`error` mark how a finished job ended.
const remuxProgress = new Map<string, { percent: number; speed: number | null; running: boolean; done?: boolean; error?: string }>()

const remuxJobs = new Map<string, Promise<boolean>>()

function remuxToMp4(videoId: string, videoPath: string, durationSeconds: number | undefined): Promise<boolean> {
  const pending = remuxJobs.get(videoId)
  if (pending) return pending
  const job = (async () => {
    const outPath = getRemuxPath(videoId)
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return true
    fs.mkdirSync(REMUX_DIR, { recursive: true })
    const tmpPath = `${outPath}.tmp-${Date.now()}.mp4`
    const ok = await new Promise<boolean>(resolve => {
      const launch = () => {
        if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
          ffmpegWaiters.push(launch)
          return
        }
        if (!ffmpegPath) { resolve(false); return }
        activeFfmpeg++
        let buffer = ''
        // faststart moves the index to the head so playback starts from the
        // first range request; -progress reports out_time for the UI.
        const proc = spawn(ffmpegPath, [
          '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
          '-i', videoPath, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmpPath,
        ], { windowsHide: true })
        proc.stdout?.on('data', (d: Buffer) => {
          buffer += d.toString()
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          const get = (key: string) => lines.find(l => l.startsWith(`${key}=`))
          const outTime = get('out_time_ms') ?? get('out_time_us')
          const speedMatch = get('speed')?.match(/([\d.]+)x/)
          if (outTime !== undefined || speedMatch) {
            // ffmpeg's out_time_ms is misnamed: the value is microseconds.
            const seconds = outTime !== undefined ? Number(outTime.split('=')[1]) / 1e6 : undefined
            const percent = seconds !== undefined && durationSeconds
              ? Math.min(99, Math.max(0, Math.round(seconds / durationSeconds * 100)))
              : 0
            remuxProgress.set(videoId, { percent, speed: speedMatch ? Number(speedMatch[1]) : null, running: true })
          }
        })
        proc.on('close', code => {
          remuxProgress.set(videoId, {
            percent: 100, speed: null, running: false,
            ...(code === 0 ? { done: true } : { error: `ffmpeg exited with code ${code}` }),
          })
          finish(code === 0)
        })
        proc.on('error', err => {
          console.error('[ffmpeg spawn error]', err.message)
          remuxProgress.delete(videoId)
          finish(false)
        })
        function finish(ok: boolean) {
          activeFfmpeg--
          const next = ffmpegWaiters.shift()
          if (next) next()
          resolve(ok)
        }
      }
      launch()
    })
    if (ok && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
      fs.renameSync(tmpPath, outPath)
      return true
    }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch { /* retried next request */ }
    return false
  })()
  remuxJobs.set(videoId, job)
  job.finally(() => remuxJobs.delete(videoId))
  return job
}

// --- Container metadata probing ---
// `ffmpeg -i` prints the input's metadata (duration, EXIF make/model) to
// stderr and exits non-zero because no output file is given. Shares the
// ffmpeg process pool with thumbnail generation.
interface ProbeInfo {
  duration?: number
  device?: string
  /** First video stream's codec name (h264, vp6f, mpeg4...). */
  codec?: string
}

const probeJobs = new Map<string, Promise<ProbeInfo>>()

function parseProbeOutput(stderr: string): ProbeInfo {
  const result: ProbeInfo = {}
  const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (durationMatch) {
    result.duration = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
  }
  // "Stream #0:0[0x1](und): Video: vp6f, yuv420p, ..." — the bare codec name
  // sits right after "Video:" before any profile parentheses.
  const codecMatch = stderr.match(/:\s*Video:\s*([a-zA-Z0-9_]+)/)
  if (codecMatch) result.codec = codecMatch[1].toLowerCase()
  const make = stderr.match(/^\s*make\s*:\s*(.+)$/mi)?.[1]?.trim()
  const model = stderr.match(/^\s*model\s*:\s*(.+)$/mi)?.[1]?.trim()
  if (make && model && make.toLowerCase() !== model.toLowerCase()) {
    result.device = `${make} ${model}`
  } else if (make || model) {
    result.device = model || make
  }
  return result
}

function probeVideoInfo(videoPath: string): Promise<ProbeInfo> {
  return new Promise(resolve => {
    let settled = false
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { resolve({}); return }
      activeFfmpeg++
      const finish = (info: ProbeInfo) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeFfmpeg--
        const next = ffmpegWaiters.shift()
        if (next) next()
        resolve(info)
      }
      const proc = spawn(ffmpegPath, ['-hide_banner', '-i', videoPath], { windowsHide: true })
      let stderr = ''
      proc.stdout?.resume()
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      const timer = setTimeout(() => { try { proc.kill() } catch { /* already gone */ } finish({}) }, 20000)
      proc.on('close', () => finish(parseProbeOutput(stderr)))
      proc.on('error', () => finish({}))
    }
    launch()
  })
}

function probeVideoInfoCached(videoId: string, videoPath: string): Promise<ProbeInfo> {
  const pending = probeJobs.get(videoId)
  if (pending) return pending
  const job = probeVideoInfo(videoPath)
  probeJobs.set(videoId, job)
  job.finally(() => probeJobs.delete(videoId))
  return job
}

// Records the container's video codec once per video so the UI can annotate
// codecs browsers cannot decode (VP6/H.263...). Fire-and-forget from the
// thumbnail path; the write bumps the library version so clients pick the
// badge up on their next refresh.
function captureVideoCodec(videoId: string, videoPath: string): Promise<void> {
  if (typeof loadData().videoMeta[videoId]?.codec === 'string') return Promise.resolve()
  return probeVideoInfoCached(videoId, videoPath).then(info => {
    if (!info.codec) return
    const fresh = loadData()
    const meta = { ...(fresh.videoMeta[videoId] || { ...defaultMeta }) }
    if (typeof meta.codec === 'string') return
    meta.codec = info.codec
    fresh.videoMeta[videoId] = meta
    persistVideoMeta(videoId)
    noteLibraryChanged()
  }, () => { /* probe failed; retried on a later thumbnail request */ })
}

// --- On-the-fly HLS transcoding ("transcode while playing") ---
// Files whose video codec no browser can decode (HEVC, WMV, MPEG-4 part 2...)
// are transcoded into an HLS EVENT playlist — H.264/AAC in short MPEG-TS
// segments — that grows while ffmpeg works: playback starts as soon as the
// first segments exist and keeps pulling segments behind the transcode
// frontier. When the source ends, ffmpeg appends #EXT-X-ENDLIST and the
// directory stays on disk as a VOD cache, so every later play is plain VOD
// with the whole timeline seekable. A run nobody watches (no manifest,
// segment or status request for a while) is killed and its partial output
// discarded — an unfinished EVENT playlist can never complete, so keeping it
// would only waste disk. Segment names carry a per-run token so stale browser
// caches from an abandoned run can never be mixed into a later one.
const HLS_SEGMENT_SECONDS = 4
let hlsIdleMs = 90_000

interface HlsProgress { percent: number; speed: number | null; running: boolean; done?: boolean; error?: string }
const hlsProgress = new Map<string, HlsProgress>()

interface HlsJob {
  videoId: string
  runId: string
  dir: string
  proc: ReturnType<typeof spawn> | null
  launched: boolean
  settled: boolean
  abortReason: string | null
  lastActivity: number
  idleTimer: NodeJS.Timeout | null
}
const hlsJobs = new Map<string, HlsJob>()

function getHlsDir(videoId: string): string {
  return path.join(HLS_DIR, videoId)
}

function hlsManifestPath(videoId: string): string {
  return path.join(getHlsDir(videoId), 'index.m3u8')
}

// A completed transcode is a self-contained VOD: ffmpeg only writes
// #EXT-X-ENDLIST once the whole source has been converted.
function hlsManifestCompleted(videoId: string): boolean {
  try {
    return fs.readFileSync(hlsManifestPath(videoId), 'utf8').includes('#EXT-X-ENDLIST')
  } catch {
    return false
  }
}

function touchHlsActivity(videoId: string): void {
  const job = hlsJobs.get(videoId)
  if (job) job.lastActivity = Date.now()
}

// Wipes the only state a finished-but-never-completed run can leave: a
// directory whose EVENT playlist has no ENDLIST. Called before a fresh
// transcode starts and once at server startup.
function removeUnfinishedHlsDir(videoId: string): void {
  try { fs.rmSync(getHlsDir(videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  hlsProgress.delete(videoId)
}

function settleHlsJob(job: HlsJob, ok: boolean, error?: string): void {
  if (job.settled) return
  job.settled = true
  if (job.idleTimer) { clearInterval(job.idleTimer); job.idleTimer = null }
  if (hlsJobs.get(job.videoId) === job) hlsJobs.delete(job.videoId)
  if (ok && hlsManifestCompleted(job.videoId)) {
    hlsProgress.set(job.videoId, { percent: 100, speed: null, running: false, done: true })
  } else {
    removeUnfinishedHlsDir(job.videoId)
    hlsProgress.set(job.videoId, { percent: 0, speed: null, running: false, error: error ?? 'Transcoding failed' })
  }
}

function abandonHlsJob(job: HlsJob, reason: string): void {
  if (job.settled) return
  job.abortReason = reason
  try { job.proc?.kill() } catch { /* already gone */ }
  // When no process was ever spawned (still waiting for a pool slot) nobody
  // else settles the job; with one, the close handler carries the reason.
  if (!job.launched) settleHlsJob(job, false, reason)
}

function startHlsTranscode(videoId: string, srcPath: string, durationSeconds: number | undefined): HlsJob {
  const existing = hlsJobs.get(videoId)
  if (existing) return existing
  const dir = getHlsDir(videoId)
  fs.mkdirSync(dir, { recursive: true })
  const job: HlsJob = {
    videoId, runId: Date.now().toString(36), dir,
    proc: null, launched: false, settled: false, abortReason: null,
    lastActivity: Date.now(), idleTimer: null,
  }
  hlsJobs.set(videoId, job)
  hlsProgress.set(videoId, { percent: 0, speed: null, running: true })

  const launch = () => {
    if (job.settled) return // abandoned while queued
    if (!ffmpegPath) { settleHlsJob(job, false, 'ffmpeg is unavailable'); return }
    if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) { ffmpegWaiters.push(launch); return }
    job.launched = true
    let released = false
    const releasePool = () => {
      if (released) return
      released = true
      activeFfmpeg--
      const next = ffmpegWaiters.shift()
      if (next) next()
    }
    // CRF 19 + veryfast matches the batch convert; the two chained scalers cap
    // landscape width and portrait height at 1920 without ever upscaling, so
    // even 4K sources stay near realtime on the host CPU.
    const proc = spawn(ffmpegPath, [
      '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
      '-i', srcPath,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'libx264', '-crf', '19', '-preset', 'veryfast',
      '-vf', "scale=w='trunc(min(iw,1920)/2)*2':h=-2,scale=w=-2:h='trunc(min(ih,1920)/2)*2'",
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
      '-sn', '-dn',
      '-force_key_frames', `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
      '-f', 'hls',
      '-hls_time', String(HLS_SEGMENT_SECONDS),
      '-hls_list_size', '0',
      '-hls_playlist_type', 'event',
      '-hls_segment_type', 'mpegts',
      '-hls_flags', 'independent_segments+temp_file',
      '-hls_segment_filename', path.join(dir, `seg${job.runId}_%05d.ts`),
      '-start_number', '0',
      path.join(dir, 'index.m3u8'),
    ], { windowsHide: true })
    job.proc = proc
    job.idleTimer = setInterval(() => {
      if (Date.now() - job.lastActivity > hlsIdleMs) {
        console.log('[hls] abandoning idle transcode:', videoId)
        abandonHlsJob(job, 'Live transcoding stopped because nobody was watching')
      }
      // The tick scales with the idle window so tests can shrink both.
    }, Math.max(250, Math.min(15_000, hlsIdleMs / 3)))
    let buffer = ''
    proc.stdout?.on('data', (d: Buffer) => {
      buffer += d.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      const get = (key: string) => lines.find(l => l.startsWith(`${key}=`))
      const outTime = get('out_time_ms') ?? get('out_time_us')
      const speedMatch = get('speed')?.match(/([\d.]+)x/)
      if (outTime !== undefined || speedMatch) {
        // ffmpeg's out_time_ms is misnamed: the value is microseconds.
        const seconds = outTime !== undefined ? Number(outTime.split('=')[1]) / 1e6 : undefined
        const percent = seconds !== undefined && durationSeconds
          ? Math.min(99, Math.max(0, Math.round(seconds / durationSeconds * 100)))
          : 0
        hlsProgress.set(videoId, { percent, speed: speedMatch ? Number(speedMatch[1]) : null, running: true })
      }
    })
    proc.on('close', code => {
      releasePool()
      if (job.settled) return // abandoned — cleanup already ran
      if (code === 0) settleHlsJob(job, true)
      else {
        // Surface ffmpeg's actual complaint; the partial output is unusable.
        const tail = stderrTail.split('\n').filter(Boolean).slice(-3).join(' | ')
        settleHlsJob(job, false, job.abortReason ?? `ffmpeg exited with code ${code}${tail ? `: ${tail}` : ''}`)
      }
    })
    let stderrTail = ''
    proc.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000)
    })
    proc.on('error', err => {
      console.error('[hls spawn error]', err.message)
      releasePool()
      if (!job.settled) settleHlsJob(job, false, job.abortReason ?? err.message)
    })
  }
  launch()
  return job
}

// A directory left behind by a crashed server or an abandoned run holds an
// EVENT playlist that can never finish — wipe it so a fresh play re-transcodes.
function ensureFreshHlsState(videoId: string): void {
  if (hlsJobs.has(videoId)) return
  if (!fs.existsSync(getHlsDir(videoId))) return
  if (!hlsManifestCompleted(videoId)) removeUnfinishedHlsDir(videoId)
}

async function answerHlsManifest(res: express.Response, videoId: string): Promise<void> {
  const manifestPath = hlsManifestPath(videoId)
  // The playlist is rewritten in place on every segment completion, so one
  // unlucky read can land mid-write; retry briefly before giving up.
  for (let attempt = 0; ; attempt++) {
    try {
      const text = fs.readFileSync(manifestPath, 'utf8')
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': Buffer.byteLength(text),
        // Manifests change while the transcode runs; segments carry their own
        // immutable caching, so a manifest must never be cached.
        'Cache-Control': 'no-store',
      })
      res.end(text)
      return
    } catch {
      if (attempt >= 2) {
        res.status(404).json({ success: false, error: 'The HLS stream for this video is not ready' })
        return
      }
      await new Promise(resolve => setTimeout(resolve, 60))
    }
  }
}

async function requestHlsManifest(res: express.Response, videoId: string): Promise<void> {
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  if (hlsManifestCompleted(videoId)) {
    await answerHlsManifest(res, videoId)
    return
  }
  ensureFreshHlsState(videoId)
  const duration = loadData().videoMeta[videoId]?.duration
  const job = startHlsTranscode(videoId, resolved.path, duration)
  touchHlsActivity(videoId)
  // Gate the first answer on the first finished segment: a manifest with no
  // segments yet is valid HLS but sends the player into a stall-retry loop.
  // The settled check comes second — a short source can legitimately finish
  // before this poll notices, which is just a completed VOD.
  const deadline = Date.now() + 30_000
  const firstSegment = path.join(job.dir, `seg${job.runId}_00000.ts`)
  while (Date.now() < deadline) {
    if (fs.existsSync(firstSegment)) {
      await answerHlsManifest(res, videoId)
      return
    }
    // The player is right here waiting for the stream — that is activity too,
    // or a slow-to-start run would be abandoned mid-startup.
    touchHlsActivity(videoId)
    if (job.settled) {
      const reason = hlsProgress.get(videoId)?.error ?? 'The live transcode could not start'
      res.status(503).json({ success: false, error: reason })
      return
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  res.status(503).json({ success: false, error: 'The live transcode is still starting' })
}

async function writeThumbnailFrame(videoPath: string, seekPos: number | null, outPath: string, width = THUMB_WIDTH): Promise<boolean> {
  const args = seekPos !== null ? ['-ss', seekPos.toFixed(1)] : []
  args.push('-i', videoPath, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', outPath)
  const ok = await runFfmpeg(args)
  return ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 0
}

function ensureThumbnail(video: VideoInfo): Promise<boolean> {
  const thumbPath = getThumbPath(video.id)
  if (fs.existsSync(thumbPath)) return Promise.resolve(true)

  const pending = thumbJobs.get(video.id)
  if (pending) return pending

  const job = (async () => {
    const duration = video.meta.duration
    const candidates: Array<number | null> = duration && duration > 4
      ? [Math.min(duration * 0.25, duration - 2)]
      : duration
        ? [1]
        : [30, null]
    for (const pos of candidates) {
      // Keep a .jpg extension: ffmpeg infers the output format from it
      const tmpPath = `${thumbPath.slice(0, -4)}.tmp.jpg`
      try {
        if (await writeThumbnailFrame(video.path, pos, tmpPath)) {
          fs.renameSync(tmpPath, thumbPath)
          return true
        }
      } finally {
        fs.rmSync(tmpPath, { force: true })
      }
    }
    return false
  })()

  thumbJobs.set(video.id, job)
  job.finally(() => thumbJobs.delete(video.id))
  return job
}

// --- Random preview screenshots ---
const SHOT_COUNT = 36
const SHOT_WIDTH = 1280
type ShotGeneration = { times: number[]; mode: 'scene' | 'random' } | null
const shotJobs = new Map<string, Promise<ShotGeneration>>()

function getShotsDir(videoId: string): string {
  return path.join(SHOTS_DIR, videoId)
}

function getShotMetaPath(videoId: string): string {
  return path.join(getShotsDir(videoId), 'meta.json')
}

function randomShotTimes(duration: number): number[] {
  const lo = Math.min(0.5, duration)
  const hi = Math.max(lo, duration - 0.5)
  const times: number[] = []
  for (let i = 0; i < SHOT_COUNT; i++) {
    times.push(lo + Math.random() * (hi - lo))
  }
  return times.sort((a, b) => a - b)
}

// Detect real scene cuts: sample at low fps and scaled-down, keep frames whose
// difference from the previous one exceeds the scene threshold. Runs a full
// decode, so it is slower than the random fallback — the ffmpeg pool and the
// per-video shot cache bound the cost.
const SCENE_THRESHOLD = 0.4
// Continuous camera recordings rarely produce hard cuts; a single lonely cut
// makes no chapter, so anything below two cuts falls back to random shots.
const SCENE_MIN_CUTS = 2

async function detectSceneCutTimes(videoPath: string): Promise<number[] | null> {
  // skip_frame nokey decodes keyframes only: an order of magnitude less work
  // than a full decode. Cut granularity then follows the GOP spacing, which is
  // fine for chapter marks.
  const args = [
    '-hide_banner', '-nostats', '-skip_frame', 'nokey', '-i', videoPath,
    '-an', '-sn', '-dn',
    '-vf', `scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',showinfo`,
    '-f', 'null', '-',
  ]
  const parseCuts = (output: string): number[] => {
    const times: number[] = []
    const pattern = /pts_time:([0-9]+(?:\.[0-9]+)?)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(output)) !== null) {
      const time = Number(match[1])
      if (Number.isFinite(time) && time >= 0) times.push(time)
    }
    times.sort((a, b) => a - b)
    // Collapse cuts reported within half a second of each other.
    const collapsed: number[] = []
    for (const time of times) {
      if (!collapsed.length || time - collapsed[collapsed.length - 1] > 0.5) collapsed.push(time)
    }
    return collapsed
  }
  return runFfmpegCollect(args, 120000).then(output => {
    const cuts = parseCuts(output)
    return cuts.length >= SCENE_MIN_CUTS ? cuts : null
  }, () => null)
}

async function generateShots(video: VideoInfo, options: { scene: boolean }): Promise<ShotGeneration> {
  let duration = video.meta.duration
  if (!duration || !isFinite(duration) || duration <= 0) {
    const info = await probeVideoInfoCached(video.id, video.path)
    duration = info.duration
  }
  if (!duration || !isFinite(duration) || duration <= 0) return null

  const dir = getShotsDir(video.id)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  // Scene detection decodes the file; it only runs when explicitly requested
  // or from the serialized background upgrader — never on the browse path.
  const detected = options.scene ? await detectSceneCutTimes(video.path) : null
  const scene = !!detected
  const times = scene ? capShotTimes(detected!) : randomShotTimes(duration)
  await Promise.all(times.map((t, i) => captureShot(video.path, t, path.join(dir, `${i + 1}.jpg`))))
  if (!times.some((_, i) => fs.existsSync(path.join(dir, `${i + 1}.jpg`)))) return null
  fs.writeFileSync(getShotMetaPath(video.id), JSON.stringify({ times, width: SHOT_WIDTH, mode: scene ? 'scene' : 'random', generatedAt: Date.now() }))
  return { times, mode: scene ? 'scene' : 'random' }
}

// More cuts than shot slots: keep an evenly spaced subset so chapters span
// the whole video instead of clustering in its first minutes.
function capShotTimes(times: number[]): number[] {
  if (times.length <= SHOT_COUNT) return times
  const picked: number[] = []
  for (let i = 0; i < SHOT_COUNT; i++) {
    picked.push(times[Math.round(i * (times.length - 1) / (SHOT_COUNT - 1))])
  }
  return [...new Set(picked)]
}

async function captureShot(videoPath: string, seekPos: number, outPath: string): Promise<boolean> {
  const tmpPath = outPath.replace(/\.jpg$/, '.tmp.jpg')
  try {
    if (await writeThumbnailFrame(videoPath, seekPos, tmpPath, SHOT_WIDTH)) {
      fs.renameSync(tmpPath, outPath)
      return true
    }
    return false
  } finally {
    fs.rmSync(tmpPath, { force: true })
  }
}



function ensureShots(video: VideoInfo): Promise<ShotGeneration> {
  const metaPath = getShotMetaPath(video.id)
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      // Scene caches may hold fewer than SHOT_COUNT shots; the legacy random
      // format still requires the full count so stale partial caches rebuild.
      const isScene = meta.mode === 'scene'
      const countOk = isScene ? meta.times.length >= 1 : meta.times.length === SHOT_COUNT
      if (Array.isArray(meta.times) && countOk && meta.width === SHOT_WIDTH) {
        return Promise.resolve({ times: meta.times, mode: isScene ? 'scene' : 'random' })
      }
    } catch {
      // Fall through and regenerate
    }
  }
  const pending = shotJobs.get(video.id)
  if (pending) return pending
  // The browse path must stay fast: generate the quick random set now and let
  // the background upgrader replace it with scene chapters later.
  const job = generateShots(video, { scene: false })
  shotJobs.set(video.id, job)
  job.finally(() => shotJobs.delete(video.id))
  enqueueSceneUpgrade(video.id)
  return job
}

async function regenerateShots(video: VideoInfo): Promise<ShotGeneration> {
  // Wait out any in-flight generation before starting a fresh one
  const pending = shotJobs.get(video.id)
  if (pending) await pending.catch(() => {})
  const job = generateShots(video, { scene: true })
  shotJobs.set(video.id, job)
  job.finally(() => shotJobs.delete(video.id))
  return job
}

// --- Background scene upgrade ---
// Browsing must never trigger a full-video decode (it starves playback of disk
// bandwidth), but chapters should still materialize without a manual click.
// A serialized worker upgrades one video at a time, long after the fast random
// set has been served.
const sceneUpgradeQueue: string[] = []
const sceneUpgradeQueued = new Set<string>()
let sceneUpgradeRunning = false

function enqueueSceneUpgrade(videoId: string): void {
  // Test runners (and anyone who prefers it) can disable the upgrader.
  if (process.env.VIDEOVAULT_SCENE_UPGRADE === '0') return
  if (sceneUpgradeQueued.has(videoId)) return
  // Already scene-based: nothing to upgrade.
  try {
    const meta = JSON.parse(fs.readFileSync(getShotMetaPath(videoId), 'utf-8'))
    if (meta.mode === 'scene') return
  } catch { /* no cache yet — upgrade after the fast set is generated */ }
  sceneUpgradeQueued.add(videoId)
  sceneUpgradeQueue.push(videoId)
  runSceneUpgrades()
}

function runSceneUpgrades(): void {
  if (sceneUpgradeRunning) return
  sceneUpgradeRunning = true
  const next = async () => {
    const videoId = sceneUpgradeQueue.shift()
    if (videoId === undefined) {
      sceneUpgradeRunning = false
      return
    }
    sceneUpgradeQueued.delete(videoId)
    try {
      await new Promise(resolve => setTimeout(resolve, 3000))
      const data = loadData(true)
      const video = findVideo(data, videoId)
      // Still loaded, still missing a scene cache, and not mid-shot-job.
      if (video && !shotJobs.has(videoId)) {
        const metaPath = getShotMetaPath(videoId)
        const current = fs.existsSync(metaPath)
          ? JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
          : null
        if (!current || current.mode !== 'scene') {
          await generateShots(video, { scene: true })
        }
      }
    } catch { /* skip this video; the cache stays as-is */ }
    void next()
  }
  void next()
}

function listShots(videoId: string, times: number[]): Array<{ index: number; url: string; time: number }> {
  const dir = getShotsDir(videoId)
  const shots: Array<{ index: number; url: string; time: number }> = []
  times.forEach((time, i) => {
    if (fs.existsSync(path.join(dir, `${i + 1}.jpg`))) {
      shots.push({ index: i + 1, url: `/api/shots/${videoId}/${i + 1}`, time })
    }
  })
  return shots
}

function readShotsVersion(videoId: string): number {
  try {
    const meta = JSON.parse(fs.readFileSync(getShotMetaPath(videoId), 'utf-8'))
    return typeof meta.generatedAt === 'number' ? meta.generatedAt : 0
  } catch {
    return 0
  }
}

app.put('/api/videos/:videoId/cover', (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const { shotIndex, shotVersion } = req.body || {}
  if (!Number.isInteger(shotIndex) || shotIndex < 1 || shotIndex > SHOT_COUNT) {
    res.status(400).json({ success: false, error: 'Invalid shot index' })
    return
  }
  if (typeof shotVersion !== 'number' || !Number.isFinite(shotVersion) || !Number.isInteger(shotVersion) || shotVersion <= 0) {
    res.status(400).json({ success: false, error: 'Invalid shot version' })
    return
  }

  let tmpPath: string | undefined
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    if (shotJobs.has(videoId) || readShotsVersion(videoId) !== shotVersion) {
      res.status(409).json({ success: false, error: 'Screenshots have changed or are being generated' })
      return
    }
    const shotPath = path.join(getShotsDir(videoId), `${shotIndex}.jpg`)
    if (!fs.existsSync(shotPath)) {
      res.status(404).json({ success: false, error: 'Screenshot not found' })
      return
    }

    const previousCover = data.videoMeta[videoId]?.cover
    const cover = { version: Math.max(Date.now(), (previousCover?.version || 0) + 1), shotIndex, shotVersion }
    fs.mkdirSync(THUMB_DIR, { recursive: true })
    tmpPath = path.join(THUMB_DIR, `${videoId}.cover.${uuidv4()}.tmp.jpg`)
    // Keep the chosen bytes independent of screenshot regeneration and auto thumbnails.
    fs.copyFileSync(shotPath, tmpPath)
    fs.renameSync(tmpPath, getCoverPath(videoId))
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), cover }
    persistVideoMeta(videoId)
    res.json({ success: true, data: cover })
  } catch {
    res.status(500).json({ success: false, error: 'Cover could not be saved' })
  } finally {
    if (tmpPath) {
      try { fs.rmSync(tmpPath, { force: true }) } catch (error) { console.error('[cover cleanup]', error) }
    }
  }
})

app.get('/api/thumbnails/:videoId', async (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const coverPath = getCoverPath(videoId)
  const thumbPath = getThumbPath(videoId)

  // Every visible card passes here; opportunistically fill in the codec once
  // so the legacy-codec badge can appear without a full-library scan. Only
  // remux-list containers need the annotation — native containers (mp4...)
  // never fall back.
  const probedMeta = loadData().videoMeta[videoId]
  if (typeof probedMeta?.codec !== 'string') {
    const video = findVideo(loadData(), videoId)
    if (video && REMUX_EXTENSIONS.has(video.extension)) void captureVideoCodec(videoId, video.path)
  }

  if (!fs.existsSync(coverPath) && !fs.existsSync(thumbPath)) {
    const data = loadData()
    const video = findVideo(data, videoId)
    if (!video || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    await ensureThumbnail(video)
  }

  // A cover selected while automatic generation was awaiting must still win.
  const imagePath = fs.existsSync(coverPath) ? coverPath : thumbPath
  if (fs.existsSync(imagePath)) {
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'public, max-age=604800')
    streamFile(imagePath, res)
  } else {
    res.status(404).json({ success: false, error: 'Thumbnail could not be generated' })
  }
})

app.post('/api/thumbnails/:videoId', (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const { dataUrl } = req.body
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    res.status(400).json({ success: false, error: 'Invalid image data' })
    return
  }
  ensureDataDir()
  const base64 = dataUrl.split(',')[1]
  if (!base64) { res.status(400).json({ success: false, error: 'Invalid data URL' }); return }
  const thumbPath = getThumbPath(videoId)
  fs.writeFileSync(thumbPath, Buffer.from(base64, 'base64'))
  res.json({ success: true })
})

// --- Capture device (EXIF make/model) ---
app.get('/api/videos/:videoId/device', async (req, res) => {
  const { videoId } = req.params
  const data = loadData()
  const video = findVideo(data, videoId)
  if (!video || !fs.existsSync(video.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }

  const existing = data.videoMeta[videoId]?.device
  if (typeof existing === 'string') {
    // Device already probed; the codec may still be missing on older entries.
    if (typeof data.videoMeta[videoId]?.codec !== 'string') void captureVideoCodec(videoId, video.path)
    res.json({ success: true, data: { device: existing || null } })
    return
  }

  const info = await probeVideoInfoCached(videoId, video.path)
  // Re-read after the probe: other writes may have landed while it ran
  const fresh = loadData()
  const meta = { ...(fresh.videoMeta[videoId] || { ...defaultMeta }) }
  meta.device = info.device || ''
  if (info.codec && typeof meta.codec !== 'string') meta.codec = info.codec
  if (!meta.duration && info.duration) {
    meta.duration = info.duration
    meta.durationCategory = classifyDuration(info.duration)
  }
  fresh.videoMeta[videoId] = meta
  persistVideoMeta(videoId)
  res.json({ success: true, data: { device: info.device || null } })
})

// Pollable remux progress for the player's "Preparing a compatible stream"
// overlay. Silent while no remux is running.
app.get('/api/videos/:videoId/remux-progress', (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const progress = remuxProgress.get(videoId) ?? { percent: 0, speed: null, running: false }
  res.json({ success: true, data: progress })
})

// --- On-demand transcode: a legacy-codec video becomes a browser-playable
// H.264 copy written next to the source file as "<name> (web).mp4" ---

const CONVERT_SUFFIX = ' (web).mp4'

// --- Sequential batch conversion queue ---
// Single-badge converts and batch selections all go through the same queue so
// only one CPU-bound transcode runs at a time.

interface ConvertQueueItem {
  videoId: string
  name: string
  srcPath: string
  outPath: string
  tmpPath: string
  duration?: number
}

const convertPending: ConvertQueueItem[] = []
let convertCurrent: ConvertQueueItem | null = null
let convertRunning = false

function enqueueConvert(item: ConvertQueueItem): void {
  fs.mkdirSync(path.dirname(item.tmpPath), { recursive: true })
  convertPending.push(item)
  pumpConvertQueue()
}

function pumpConvertQueue(): void {
  if (convertRunning) return
  const item = convertPending.shift()
  if (!item) return
  convertRunning = true
  convertCurrent = item
  void (async () => {
    remuxProgress.set(item.videoId, { percent: 0, speed: null, running: true })
    await runTranscode(item.videoId, item.srcPath, item.tmpPath, item.duration)
    const status = remuxProgress.get(item.videoId)
    try {
      if (status?.done && fs.existsSync(item.tmpPath) && fs.statSync(item.tmpPath).size > 0) {
        moveVideoFile(item.tmpPath, item.outPath)
        // Stamp the copy with the source's modification time so it lands in
        // the same month group as the original instead of "today".
        const srcStat = fs.statSync(item.srcPath)
        fs.utimesSync(item.outPath, srcStat.atime, srcStat.mtime)
        noteLibraryChanged()
      } else {
        try { if (fs.existsSync(item.tmpPath)) fs.unlinkSync(item.tmpPath) } catch { /* best effort */ }
        if (!status?.error) remuxProgress.set(item.videoId, { percent: 0, speed: null, running: false, error: 'Conversion failed' })
      }
    } catch (err) {
      remuxProgress.set(item.videoId, { percent: 0, speed: null, running: false, error: (err as Error).message })
    }
    convertRunning = false
    convertCurrent = null
    pumpConvertQueue()
  })()
}

function convertQueueSnapshot() {
  const current = convertCurrent
  const progress = current ? remuxProgress.get(current.videoId) : undefined
  return {
    running: convertRunning,
    current: current && progress
      ? {
          videoId: current.videoId,
          name: current.name,
          percent: progress.percent,
          speed: progress.speed,
          error: progress.error ?? null,
        }
      : null,
    pending: convertPending.map(item => ({ videoId: item.videoId, name: item.name })),
  }
}

// Validation shared by the single and batch convert endpoints: returns the
// queue item, or the reason the video cannot be converted.
async function buildConvertItem(data: AppData, videoId: string): Promise<ConvertQueueItem | string> {
  const video = findVideo(data, videoId)
  if (!video) return 'Video not found in loaded folders'
  // The codec may not be probed yet — a batch click must not silently skip
  // files just because nobody opened their cards before.
  if (typeof data.videoMeta[videoId]?.codec !== 'string') await captureVideoCodec(videoId, video.path)
  const codec = data.videoMeta[videoId]?.codec
  if (!codec || !LEGACY_VIDEO_CODECS.has(codec)) return `Codec ${codec || 'unknown'} is already browser-friendly — no conversion needed`
  const outPath = path.join(path.dirname(path.resolve(video.path)), `${video.name.replace(/\.[^.]+$/, '')}${CONVERT_SUFFIX}`)
  if (fs.existsSync(outPath)) return `The converted copy already exists: ${path.basename(outPath)}`
  if (convertPending.some(item => item.videoId === videoId) || convertCurrent?.videoId === videoId) return 'Already queued for conversion'
  return {
    videoId,
    name: video.name,
    srcPath: video.path,
    outPath,
    tmpPath: path.join(DATA_DIR, 'convert', `${videoId}.mp4`),
    duration: data.videoMeta[videoId]?.duration,
  }
}

function runTranscode(videoId: string, srcPath: string, outPath: string, durationSeconds: number | undefined): Promise<void> {
  return new Promise(resolve => {
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) {
        remuxProgress.set(videoId, { percent: 0, speed: null, running: false, error: 'ffmpeg is unavailable' })
        resolve()
        return
      }
      activeFfmpeg++
      let buffer = ''
      // CRF 19 + veryfast: constant visual quality at a workable speed; the
      // H.264/AAC pair is what every browser decodes.
      const proc = spawn(ffmpegPath, [
        '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
        '-i', srcPath, '-c:v', 'libx264', '-crf', '19', '-preset', 'veryfast',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-f', 'mp4', outPath,
      ], { windowsHide: true })
      proc.stdout?.on('data', (d: Buffer) => {
        buffer += d.toString()
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        const get = (key: string) => lines.find(l => l.startsWith(`${key}=`))
        const outTime = get('out_time_ms') ?? get('out_time_us')
        const speedMatch = get('speed')?.match(/([\d.]+)x/)
        if (outTime !== undefined || speedMatch) {
          // ffmpeg's out_time_ms is misnamed: the value is microseconds.
          const seconds = outTime !== undefined ? Number(outTime.split('=')[1]) / 1e6 : undefined
          const percent = seconds !== undefined && durationSeconds
            ? Math.min(99, Math.max(0, Math.round(seconds / durationSeconds * 100)))
            : 0
          remuxProgress.set(videoId, { percent, speed: speedMatch ? Number(speedMatch[1]) : null, running: true })
        }
      })
      proc.on('close', code => {
        remuxProgress.set(videoId, {
          percent: 100, speed: null, running: false,
          ...(code === 0 ? { done: true } : { error: `ffmpeg exited with code ${code}` }),
        })
        finish()
      })
      proc.on('error', err => {
        console.error('[ffmpeg spawn error]', err.message)
        remuxProgress.set(videoId, { percent: 0, speed: null, running: false, error: err.message })
        finish()
      })
      function finish() {
        activeFfmpeg--
        const next = ffmpegWaiters.shift()
        if (next) next()
        resolve()
      }
    }
    launch()
  })
}

// Long-running: the endpoint only enqueues the job; the card badge polls
// /remux-progress until it settles. Host-only — it writes into the library
// folders.
app.post('/api/videos/:videoId/convert', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Converting is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const item = await buildConvertItem(loadData(), videoId)
  if (typeof item === 'string') {
    res.status(409).json({ success: false, error: item })
    return
  }
  enqueueConvert(item)
  res.json({ success: true, data: { started: true, queuedBehind: convertPending.length } })
})

// Batch conversion: every eligible selected video is queued (one transcode at
// a time); ineligible ones are skipped with a reason.
app.post('/api/videos/batch-convert', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Converting is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const ids = (req.body ?? {}).videoIds
  if (!Array.isArray(ids) || ids.length === 0
    || ids.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]{1,16}$/.test(id))) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array of valid video ids is required' })
    return
  }
  const data = loadData(true)
  let queued = 0
  const skipped: Array<{ videoId: string; reason: string }> = []
  for (const videoId of ids as string[]) {
    const item = await buildConvertItem(data, videoId)
    if (typeof item === 'string') skipped.push({ videoId, reason: item })
    else { enqueueConvert(item); queued++ }
  }
  res.json({ success: true, data: { queued, skipped } })
})

app.get('/api/videos/convert-queue', (req, res) => {
  res.json({ success: true, data: convertQueueSnapshot() })
})

// --- Random preview screenshots ---
async function handleShotsRequest(req: express.Request, res: express.Response, regenerate: boolean) {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const data = loadData()
  const video = findVideo(data, videoId)
  if (!video || !fs.existsSync(video.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const generation = regenerate ? await regenerateShots(video) : await ensureShots(video)
  if (!generation) {
    res.status(500).json({ success: false, error: 'Screenshots could not be generated' })
    return
  }
  res.json({ success: true, data: {
    shots: listShots(videoId, generation.times),
    version: readShotsVersion(videoId),
    mode: generation.mode,
  } })
}

app.get('/api/videos/:videoId/shots', (req, res) => handleShotsRequest(req, res, false))
app.post('/api/videos/:videoId/shots', (req, res) => handleShotsRequest(req, res, true))

app.get('/api/shots/:videoId/:index', (req, res) => {
  const { videoId, index } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const idx = parseInt(index, 10)
  if (!Number.isInteger(idx) || idx < 1 || idx > SHOT_COUNT) {
    res.status(400).json({ success: false, error: 'Invalid shot index' })
    return
  }
  const shotPath = path.join(SHOTS_DIR, videoId, `${idx}.jpg`)
  if (!fs.existsSync(shotPath)) {
    res.status(404).json({ success: false, error: 'Screenshot not found' })
    return
  }
  res.setHeader('Content-Type', 'image/jpeg')
  res.setHeader('Cache-Control', 'public, max-age=604800')
  streamFile(shotPath, res)
})

// --- Face recognition ---
app.post('/api/faces/batch', (req, res) => {
  const { videoId, faces } = req.body
  if (!videoId || typeof videoId !== 'string') {
    res.status(400).json({ success: false, error: 'videoId is required' })
    return
  }
  if (!Array.isArray(faces)) {
    res.status(400).json({ success: false, error: 'faces array required' })
    return
  }

  const data = loadData()
  const activeVideoIds = getActiveVideoIds(data)
  if (!activeVideoIds.has(videoId)) {
    res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
    return
  }
  const existingClusterIds = new Set(
    Object.values(data.faces).filter(f => f.videoId === videoId).map(f => f.clusterId)
  )
  const created: Array<{ id: string; clusterId: string }> = []
  const touchedFaceIds = new Set<string>()
  const touchedClusterIds = new Set<string>()

  for (const face of faces) {
    if (!face || !Array.isArray(face.descriptor) || face.descriptor.length !== 128) continue
    if (!face.thumbDataUrl || typeof face.thumbDataUrl !== 'string' || !face.thumbDataUrl.startsWith('data:image/')) continue
    const descriptor: number[] = face.descriptor.map(Number)

    // Find the nearest existing cluster
    let bestCluster: FaceCluster | null = null
    let bestDist = Infinity
    for (const cluster of getActiveFaceClusters(data, activeVideoIds)) {
      const dist = euclideanDistance(descriptor, cluster.centroid)
      if (dist < bestDist) { bestDist = dist; bestCluster = data.faceClusters[cluster.id] }
    }

    if (bestCluster && bestDist < FACE_DISTANCE_THRESHOLD) {
      // Person already recorded for this video
      if (existingClusterIds.has(bestCluster.id)) continue
      const faceId = uuidv4()
      const n = bestCluster.faceIds.length
      bestCluster.centroid = bestCluster.centroid.map((c, i) => (c * n + descriptor[i]) / (n + 1))
      bestCluster.faceIds.push(faceId)
      data.faces[faceId] = { id: faceId, videoId, clusterId: bestCluster.id, descriptor, createdAt: Date.now() }
      existingClusterIds.add(bestCluster.id)
      touchedFaceIds.add(faceId)
      touchedClusterIds.add(bestCluster.id)
      if (saveFaceThumb(faceId, face.thumbDataUrl)) created.push({ id: faceId, clusterId: bestCluster.id })
    } else {
      // Create a new person group
      const faceId = uuidv4()
      const clusterId = uuidv4()
      const name = `Person ${Object.keys(data.faceClusters).length + 1}`
      data.faceClusters[clusterId] = { id: clusterId, name, centroid: [...descriptor], faceIds: [faceId], createdAt: Date.now() }
      data.faces[faceId] = { id: faceId, videoId, clusterId, descriptor, createdAt: Date.now() }
      existingClusterIds.add(clusterId)
      touchedFaceIds.add(faceId)
      touchedClusterIds.add(clusterId)
      if (saveFaceThumb(faceId, face.thumbDataUrl)) created.push({ id: faceId, clusterId })
    }
  }

  // Mark as processed even when no faces were detected
  data.faceProcessed[videoId] = true
  persistFaces(touchedFaceIds, touchedClusterIds, [videoId])
  res.json({ success: true, data: { created } })
})

// Match detected face descriptors against known clusters (recommendations only,
// nothing is persisted) so the client can offer "join this person" choices.
app.post('/api/faces/match', (req, res) => {
  const { descriptors } = req.body
  if (!Array.isArray(descriptors) || descriptors.length === 0) {
    res.status(400).json({ success: false, error: 'descriptors array required' })
    return
  }
  const data = loadData()
  const recommendations = getActiveFaceClusters(data, getActiveVideoIds(data))
    .map(cluster => {
      let minDist = Infinity
      for (const d of descriptors) {
        if (!Array.isArray(d) || d.length !== 128) continue
        const dist = euclideanDistance(d.map(Number), cluster.centroid)
        if (dist < minDist) minDist = dist
      }
      return { cluster, distance: minDist }
    })
    // Only matches that would qualify for the cluster itself are worth
    // suggesting; anything looser is noise and reads as a wrong person.
    .filter(r => isFinite(r.distance) && r.distance < FACE_DISTANCE_THRESHOLD)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 6)
    .map(r => ({
      clusterId: r.cluster.id,
      name: r.cluster.name,
      repFaceUrl: r.cluster.faceIds.length > 0 ? `/api/face-thumbs/${r.cluster.faceIds[0]}` : '',
      distance: Math.round(r.distance * 1000) / 1000,
      videoCount: new Set(r.cluster.faceIds.map(fid => data.faces[fid]?.videoId).filter((v): v is string => !!v)).size,
    }))
  res.json({ success: true, data: { recommendations } })
})

// Assign detected faces of a video to a chosen cluster; with no clusterId each
// face seeds its own new cluster (same rule as /api/faces/batch).
app.post('/api/videos/:videoId/face-assign', (req, res) => {
  const { videoId } = req.params
  const { clusterId, faces } = req.body
  if (!Array.isArray(faces) || faces.length === 0) {
    res.status(400).json({ success: false, error: 'faces array required' })
    return
  }
  const data = loadData()
  const activeVideoIds = getActiveVideoIds(data)
  if (!activeVideoIds.has(videoId)) {
    res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
    return
  }
  const existingClusterIds = new Set(
    Object.values(data.faces).filter(f => f.videoId === videoId).map(f => f.clusterId)
  )
  const touchedFaceIds = new Set<string>()
  let target: FaceCluster | null = clusterId ? data.faceClusters[clusterId] ?? null : null
  if (clusterId && (!target || !getActiveFaceClusters(data, activeVideoIds).some(c => c.id === clusterId))) {
    res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
    return
  }
  let created = 0

  for (const face of faces) {
    if (!face || !Array.isArray(face.descriptor) || face.descriptor.length !== 128) continue
    if (!face.thumbDataUrl || typeof face.thumbDataUrl !== 'string' || !face.thumbDataUrl.startsWith('data:image/')) continue
    const descriptor: number[] = face.descriptor.map(Number)

    if (!target) {
      const newClusterId = uuidv4()
      const name = `Person ${Object.keys(data.faceClusters).length + 1}`
      target = { id: newClusterId, name, centroid: [...descriptor], faceIds: [], createdAt: Date.now() }
      data.faceClusters[newClusterId] = target
    }
    if (existingClusterIds.has(target.id)) continue
    const faceId = uuidv4()
    const n = target.faceIds.length
    target.centroid = target.centroid.map((c, i) => (c * n + descriptor[i]) / (n + 1))
    target.faceIds.push(faceId)
    data.faces[faceId] = { id: faceId, videoId, clusterId: target.id, descriptor, createdAt: Date.now() }
    existingClusterIds.add(target.id)
    touchedFaceIds.add(faceId)
    if (saveFaceThumb(faceId, face.thumbDataUrl)) created++
  }

  data.faceProcessed[videoId] = true
  persistFaces(touchedFaceIds, target ? [target.id] : [], [videoId])
  res.json({ success: true, data: { clusterId: target?.id ?? null, name: target?.name ?? null, created } })
})

app.get('/api/faces', (_req, res) => {
  const data = loadData()
  const activeVideoIds = getActiveVideoIds(data)
  const clusters = getActiveFaceClusters(data, activeVideoIds)
    .map(c => {
      const videoIds = [...new Set(c.faceIds.map(fid => data.faces[fid]?.videoId).filter((v): v is string => !!v))]
      return {
        id: c.id,
        name: c.name,
        faceCount: c.faceIds.length,
        videoIds,
        repFaceUrl: c.faceIds.length > 0 ? `/api/face-thumbs/${c.faceIds[0]}` : '',
      }
    })
    .sort((a, b) => b.videoIds.length - a.videoIds.length)
  const processedVideoIds = Object.keys(data.faceProcessed).filter(id => activeVideoIds.has(id))
  res.json({ success: true, data: { clusters, processedVideoIds } })
})

app.get('/api/face-thumbs/:faceId', (req, res) => {
  const { faceId } = req.params
  const thumbPath = getFaceThumbPath(faceId)
  if (fs.existsSync(thumbPath)) {
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'public, max-age=86400')
    streamFile(thumbPath, res)
  } else {
    res.status(404).json({ success: false, error: 'Face thumbnail not found' })
  }
})

app.get('/api/face-clusters/merge-suggestions', (_req, res) => {
  // Even a first request with no data file must not create records or directories.
  const data = loadData(true)
  res.json({ success: true, data: getFaceMergeSuggestions(data) })
})

// --- Cluster name suggestions (metadata inference, nothing leaves the machine) ---
// Performer names travel in filenames: a token that appears in nearly every
// video of one face cluster while staying rare across the rest of the library
// is very likely that performer's name. Studio prefixes and genre words fail
// the concentration test because they repeat across many different clusters.
// No face images are uploaded anywhere; suggestions need explicit confirmation.

const AUTO_CLUSTER_NAME_RE = /^Person\s+\d+$/i

function tokenizeNameCandidates(stem: string): string[] {
  const tokens = new Set<string>()
  for (const raw of stem.split(/[^\p{L}\p{M}]+/u)) {
    if (raw.length < 2 || raw.length > 12) continue
    if (!/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/.test(raw)) continue
    if (!normalizePersonName(raw)) continue
    tokens.add(raw)
  }
  return [...tokens]
}

interface ClusterNameCandidate {
  name: string
  score: number
  inCluster: number
  inLibrary: number
}

interface ClusterNameSuggestion {
  clusterId: string
  clusterName: string
  repFaceUrl: string
  faceCount: number
  videoCount: number
  confidence: 'high' | 'medium' | 'low'
  candidates: ClusterNameCandidate[]
}

function getClusterNameSuggestions(data: AppData): { suggestions: ClusterNameSuggestion[]; total: number } {
  const activeIds = getActiveVideoIds(data)
  const clusters = getActiveFaceClusters(data, activeIds, false)

  // Tokenize every active video filename once, and count token frequency
  // across the whole library for the concentration signal.
  const tokensByVideo = new Map<string, Set<string>>()
  const tokenLibraryCount = new Map<string, number>()
  for (const scanPath of data.scanPaths) {
    for (const video of scanDirectory(scanPath, data.videoTags, data.videoMeta)) {
      const stem = path.basename(video.name, path.extname(video.name))
      const tokens = new Set(tokenizeNameCandidates(stem))
      tokensByVideo.set(video.id, tokens)
      for (const token of tokens) tokenLibraryCount.set(token, (tokenLibraryCount.get(token) || 0) + 1)
    }
  }
  const vocabulary = new Set((Array.isArray(data.persons) ? data.persons : []).map(personNameKey))

  const suggestions: ClusterNameSuggestion[] = []
  for (const cluster of clusters) {
    if (!AUTO_CLUSTER_NAME_RE.test(cluster.name)) continue
    const videoIds = [...new Set(cluster.faceIds
      .map(faceId => data.faces[faceId]?.videoId)
      .filter((videoId): videoId is string => !!videoId && activeIds.has(videoId)))]
    if (videoIds.length === 0) continue
    const inCluster = new Map<string, number>()
    for (const videoId of videoIds) {
      for (const token of tokensByVideo.get(videoId) ?? []) {
        inCluster.set(token, (inCluster.get(token) || 0) + 1)
      }
    }
    const candidates: ClusterNameCandidate[] = []
    for (const [name, count] of inCluster) {
      const inLibrary = tokenLibraryCount.get(name) || count
      const coverage = count / videoIds.length
      // A prolific performer legitimately appears in more videos than one
      // cluster covers, so the library-wide share only needs to separate
      // performer names from studio prefixes and genre words (which repeat
      // across hundreds of videos) — hence the gentle, capped penalty.
      const concentration = inLibrary > 0 ? count / inLibrary : 1
      let score = coverage * (0.5 + 0.5 * Math.min(1, concentration * 2))
      if (vocabulary.has(personNameKey(name))) score *= 1.3
      candidates.push({ name, score, inCluster: count, inLibrary })
    }
    candidates.sort((a, b) => b.score - a.score || compareStableIds(a.name, b.name))
    const top = candidates.slice(0, 3)
    if (top.length === 0) continue
    const best = top[0]
    const coverage = best.inCluster / videoIds.length
    const concentration = best.inLibrary > 0 ? best.inCluster / best.inLibrary : 1
    let confidence: ClusterNameSuggestion['confidence'] = 'low'
    if (videoIds.length >= 3 && best.inCluster >= 3 && coverage >= 0.6 && concentration >= 0.3) confidence = 'high'
    else if (best.inCluster >= 2 && coverage >= 0.5) confidence = 'medium'
    suggestions.push({
      clusterId: cluster.id,
      clusterName: cluster.name,
      repFaceUrl: cluster.faceIds.length > 0 ? `/api/face-thumbs/${cluster.faceIds[0]}` : '',
      faceCount: cluster.faceIds.length,
      videoCount: videoIds.length,
      confidence,
      candidates: top,
    })
  }
  const confidenceRank = { high: 0, medium: 1, low: 2 } as const
  suggestions.sort((a, b) => confidenceRank[a.confidence] - confidenceRank[b.confidence]
    || (b.candidates[0]?.score ?? 0) - (a.candidates[0]?.score ?? 0)
    || compareStableIds(a.clusterId, b.clusterId))
  return { suggestions, total: suggestions.length }
}

app.get('/api/face-clusters/name-suggestions', (_req, res) => {
  // Even a first request with no data file must not create records or directories.
  const data = loadData(true)
  res.json({ success: true, data: getClusterNameSuggestions(data) })
})

// Confirm a suggested name: renames the cluster and stamps meta.person on
// every loaded video whose faces belong to it, mirroring the per-video
// person-name confirmation flow.
app.put('/api/face-clusters/:id/apply-name', (req, res) => {
  const { id } = req.params
  const body = req.body ?? {}
  const name = normalizePersonName(body.name)
  if (!name || typeof body.expectedClusterName !== 'string') {
    res.status(400).json({ success: false, error: 'A valid name and expectedClusterName are required' })
    return
  }
  const data = loadData()
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  if (cluster.name !== body.expectedClusterName) {
    res.status(409).json({ success: false, error: 'Cluster name has changed' })
    return
  }
  const activeIds = getActiveVideoIds(data)
  const memberVideos = [...new Set(cluster.faceIds
    .map(faceId => data.faces[faceId]?.videoId)
    .filter((videoId): videoId is string => !!videoId && activeIds.has(videoId)))]
  if (memberVideos.length === 0) {
    res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
    return
  }
  cluster.name = name
  if (!data.persons.some(person => typeof person === 'string' && personNameKey(person) === personNameKey(name))) {
    data.persons = [...(Array.isArray(data.persons) ? data.persons : []), name]
  }
  for (const videoId of memberVideos) {
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), person: name }
    persistVideoMeta(videoId)
  }
  persistSetting('persons')
  persistFaces([], [cluster.id], [])
  res.json({ success: true, data: { cluster: { id: cluster.id, name: cluster.name }, videos: memberVideos.length } })
})

app.put('/api/face-clusters/:id', (req, res) => {
  const { id } = req.params
  const { name } = req.body
  if (!name || typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ success: false, error: 'Name is required' })
    return
  }
  const data = loadData()
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  cluster.name = name.trim()
  persistFaces([], [cluster.id], [])
  res.json({ success: true, data: cluster })
})

app.delete('/api/face-clusters/:id', (req, res) => {
  const { id } = req.params
  const data = loadData()
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  for (const faceId of cluster.faceIds) {
    delete data.faces[faceId]
    const thumb = getFaceThumbPath(faceId)
    if (fs.existsSync(thumb)) fs.unlinkSync(thumb)
  }
  delete data.faceClusters[id]
  persistFaces(cluster.faceIds, [id], [])
  res.json({ success: true })
})

app.post('/api/face-clusters/merge', (req, res) => {
  const { sourceId, targetId } = req.body ?? {}
  if (typeof sourceId !== 'string' || !sourceId.trim()
    || typeof targetId !== 'string' || !targetId.trim() || sourceId === targetId) {
    res.status(400).json({ success: false, error: 'sourceId and targetId must be distinct non-empty strings' })
    return
  }
  const data = loadData(true)
  const source = data.faceClusters[sourceId]
  const target = data.faceClusters[targetId]
  const activeClusterIds = new Set(
    getActiveFaceClusters(data, getActiveVideoIds(data), false).map(cluster => cluster.id)
  )
  if (!source || !target || !activeClusterIds.has(sourceId) || !activeClusterIds.has(targetId)) {
    res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
    return
  }
  // Confirmation merges the whole identity, including unloaded historical faces.
  const targetFaceIds = new Set(target.faceIds)
  const movedFaceIds = new Set<string>()
  for (const face of Object.values(data.faces)) {
    if (face.clusterId !== sourceId) continue
    face.clusterId = targetId
    targetFaceIds.add(face.id)
    movedFaceIds.add(face.id)
  }
  target.faceIds = [...targetFaceIds]
  // Recompute from valid global members, not just the loaded-video projection.
  target.centroid = computeFaceCentroid(target.faceIds
    .map(fid => data.faces[fid]?.descriptor)
    .filter(isValidFaceDescriptor))
  delete data.faceClusters[sourceId]
  persistFaces(movedFaceIds, [targetId, sourceId], [])
  res.json({ success: true, data: target })
})

// --- App data export / import (manual backup for disaster recovery) ---

// Structural gate for imports: a file missing core keys is rejected instead of
// silently replacing live data with defaults. Optional sections are normalized.
function validateImportedAppData(raw: unknown): { data: AppData } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'The import must be a JSON object' }
  }
  const value = raw as Record<string, unknown>
  const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  if (!Array.isArray(value.tags)) return { error: 'Missing tags array' }
  if (value.tags.some(t => !isRecord(t) || typeof t.id !== 'string' || typeof t.name !== 'string')) {
    return { error: 'tags entries need string id and name' }
  }
  if (!isRecord(value.videoTags)) return { error: 'Missing videoTags object' }
  if (!isRecord(value.videoMeta)) return { error: 'Missing videoMeta object' }
  if (!Array.isArray(value.scanPaths) || value.scanPaths.some(p => typeof p !== 'string')) {
    return { error: 'scanPaths must be an array of strings' }
  }
  const data: AppData = {
    tags: (value.tags as Array<{ id: string; name: string; color?: string }>).map(t => ({
      id: t.id,
      name: t.name,
      color: typeof t.color === 'string' ? t.color : 'blue',
    })),
    videoTags: value.videoTags as AppData['videoTags'],
    videoMeta: value.videoMeta as AppData['videoMeta'],
    countries: Array.isArray(value.countries) ? (value.countries as string[]) : DEFAULT_COUNTRIES,
    scenes: Array.isArray(value.scenes) ? (value.scenes as string[]) : DEFAULT_SCENES,
    persons: Array.isArray(value.persons) ? (value.persons as string[]) : DEFAULT_PERSONS,
    scanPaths: value.scanPaths as string[],
    faceProcessed: isRecord(value.faceProcessed) ? (value.faceProcessed as AppData['faceProcessed']) : {},
    faces: isRecord(value.faces) ? (value.faces as AppData['faces']) : {},
    faceClusters: isRecord(value.faceClusters) ? (value.faceClusters as AppData['faceClusters']) : {},
    watchState: isRecord(value.watchState) ? (value.watchState as AppData['watchState']) : {},
    // Collections are optional on import; malformed entries are dropped, not fatal.
    collections: Array.isArray(value.collections)
      ? (value.collections as unknown[]).flatMap(entry => {
          if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string'
            || !Array.isArray(entry.items)) return []
          const items: AppData['collections'][number]['items'] = []
          const seen = new Set<string>()
          for (const item of entry.items) {
            if (!isRecord(item) || typeof item.videoId !== 'string' || seen.has(item.videoId)) continue
            seen.add(item.videoId)
            items.push({ videoId: item.videoId, addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now() })
          }
          return [{
            id: entry.id,
            name: entry.name,
            createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
            items,
          }]
        })
      : [],
  }
  return { data }
}

app.get('/api/app-data/export', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data export is only available to local clients' })
    return
  }
  const data = loadData(true)
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="app-data-${stamp}.json"`)
  res.send(JSON.stringify(data, null, 2))
})

app.post('/api/app-data/import', (req, res) => {
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON file is required' })
    return
  }
  const result = validateImportedAppData(req.body)
  if ('error' in result) {
    res.status(400).json({ success: false, error: result.error })
    return
  }
  // The pre-import backup means a bad import is always recoverable.
  const backupPath = backupDatabaseFile()
  persistAllData(result.data)
  data = result.data
  lastBackupCheckAt = Date.now()
  const imported = result.data
  res.json({
    success: true,
    data: {
      counts: {
        tags: imported.tags.length,
        videos: Object.keys(imported.videoMeta).length,
        faces: Object.keys(imported.faces).length,
        watchRecords: Object.keys(imported.watchState).length,
      },
      backup: backupPath ? path.basename(backupPath) : null,
    },
  })
})

// --- Production static hosting ---
// `npm start` builds the client (tsc -b && vite build) and serves dist/ from
// Express so daily use does not need the vite dev server on :5173. In dev the
// client comes from vite itself and dist may not exist — skip static hosting
// entirely in that case.
const DIST_DIR = path.join(process.cwd(), 'dist')
const servingDist = fs.existsSync(path.join(DIST_DIR, 'index.html'))
if (servingDist) {
  // Vite content-hashes files under assets/, so they are safe to cache forever.
  app.use('/assets', express.static(path.join(DIST_DIR, 'assets'), { maxAge: '365d', immutable: true }))
  app.use(express.static(DIST_DIR, { index: false }))
  // Unmatched API paths must stay JSON for API clients, not fall into the SPA.
  app.use('/api', (_req, res) => {
    res.status(404).json({ success: false, error: 'Not found' })
  })
  // SPA fallback: client-side routes like /video/:id all return index.html.
  app.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache')
    res.sendFile(path.join(DIST_DIR, 'index.html'))
  })
}

// Any HLS directory a previous process left behind holds an unfinished EVENT
// playlist (its ffmpeg is gone), which can never complete — wipe those so the
// next play re-transcodes instead of stalling at a phantom live edge.
try {
  for (const entry of fs.readdirSync(HLS_DIR, { withFileTypes: true })) {
    if (entry.isDirectory() && !hlsManifestCompleted(entry.name)) {
      try { fs.rmSync(path.join(HLS_DIR, entry.name), { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
} catch { /* no hls cache dir yet */ }

// ffmpeg children must not outlive the server — a still-running transcode
// would keep writing into a directory the next startup wipes as stale.
process.on('exit', () => {
  for (const job of hlsJobs.values()) {
    if (job.idleTimer) clearInterval(job.idleTimer)
    try { job.proc?.kill() } catch { /* already gone */ }
  }
})

app.listen(PORT, () => {
  productionListening = true
  // Restarts must resume watching the configured folders without waiting for
  // a first client request; resyncs afterwards are no-op key comparisons.
  syncLibraryWatchers(loadData(true).scanPaths)
  console.log(servingDist
    ? `VideoVault running at http://localhost:${PORT} (production, serving dist/)`
    : `VideoVault API server running at http://localhost:${PORT}`)
})