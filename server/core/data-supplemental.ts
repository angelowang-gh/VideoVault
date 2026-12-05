// Datasets that live outside the AppData shape, split out of data.ts: what an
// export reads beyond it, what an import rewrites (persistAllData), and the
// recycle-bin stash. The stash is the only memory-backed one and persistAllData
// is one of its writers, so they share this module (an imported binding cannot
// be assigned). Importers keep resolving the exported names from './data'.
import type { AppData, VideoInfo, VideoMeta, WatchState } from './types'
import { FACE_ENGINE_ID } from './face-engine'
import {
  db, DEFAULT_CACHE_LIMIT_BYTES, DEFAULT_SHOTS_CACHE_LIMIT_BYTES, parseWatchKey, guardedPersist,
} from './data-core'
import { readLibrarySnapshotRows } from './data-library-rows'
import { scheduleSearchFtsSync } from './data-search'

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
export function persistAllData(next: AppData, supplement?: Partial<SupplementalExport>, faceEngine: string = FACE_ENGINE_ID, engineSettings?: Record<string, unknown>): void {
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

export let recentlyDeleted: DeletedVideoRecord[] = []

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
  // The `$I` file the Windows recycle bin wrote for the recycled file; a
  // restore or purge then goes straight to the entry. Null on rows from
  // before the column, on other platforms, and on imported backups, which
  // locate their entry by searching the bin instead.
  recycleRecord?: string | null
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

export function loadRecentlyDeleted(): void {
  recentlyDeleted = (db.prepare(
    'SELECT video_id, path, name, size, deleted_at, meta, tag_ids, watch, profile_meta, collection_ids, recycle_record FROM recently_deleted'
  ).all() as Array<{
    video_id: string; path: string; name: string; size: number; deleted_at: number;
    meta: string | null; tag_ids: string; watch: string | null; profile_meta: string | null; collection_ids: string;
    recycle_record: string | null;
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
      recycleRecord: row.recycle_record ?? null,
    }
  }).sort((a, b) => b.deletedAt - a.deletedAt)
}

const upsertDeletedRow = () => db.prepare(
  'INSERT INTO recently_deleted (video_id, path, name, size, deleted_at, meta, tag_ids, watch, profile_meta, collection_ids, recycle_record) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
  + 'ON CONFLICT(video_id) DO UPDATE SET path = excluded.path, name = excluded.name, size = excluded.size, deleted_at = excluded.deleted_at, '
  + 'meta = excluded.meta, tag_ids = excluded.tag_ids, watch = excluded.watch, profile_meta = excluded.profile_meta, collection_ids = excluded.collection_ids, '
  + 'recycle_record = excluded.recycle_record'
)

// The stash column keeps this build's per-profile array. The legacy single
// object stays on records that have not been rewritten yet (parseStashedWatch
// reads both shapes).
function stashWatchJson(record: DeletedVideoRecord): string | null {
  if (record.watches.length > 0) return JSON.stringify(record.watches)
  return record.watch ? JSON.stringify(record.watch) : null
}

export function persistDeletedRecord(record: DeletedVideoRecord): void {
  guardedPersist(() => upsertDeletedRow().run(
    record.videoId, record.path, record.name, record.size, record.deletedAt,
    record.meta ? JSON.stringify(record.meta) : null,
    JSON.stringify(record.tagIds),
    stashWatchJson(record),
    record.profileMetas.length > 0 ? JSON.stringify(record.profileMetas) : null,
    JSON.stringify(record.collectionIds),
    record.recycleRecord ?? null,
  ))
}

export function deleteDeletedRow(videoId: string): void {
  guardedPersist(() => db.prepare('DELETE FROM recently_deleted WHERE video_id = ?').run(videoId))
}

// Stash metadata for a video that is about to be recycled. `recycleRecord`
// is the Windows bin's `$I` path for it, when the caller has one.
export function stashDeletedVideo(data: AppData, video: VideoInfo, recycleRecord?: string | null): void {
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
    recycleRecord: recycleRecord ?? null,
  }
  recentlyDeleted = [record, ...recentlyDeleted.filter(entry => entry.videoId !== video.id)]
  persistDeletedRecord(record)
}

export function getRecentlyDeleted(): DeletedVideoRecord[] { return recentlyDeleted }
export function setRecentlyDeleted(list: DeletedVideoRecord[]): void { recentlyDeleted = list }
