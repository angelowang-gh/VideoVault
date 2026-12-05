// Video rows keyed by library identity, split out of data.ts: the rows of the
// last completed scan (scan snapshots), the library snapshot, and the row moves
// a rename or purge performs across every table. Importers keep resolving the
// exported names from './data'.
import type Database from 'better-sqlite3'
import type { AppData } from './types'
import { FACE_ENGINE_ID } from './face-engine'
import { noteFacetsChanged, noteCollectionsChanged } from './library-version'
import { maybeAutoBackupDatabase } from './data-backup'
import {
  db, guardedPersist, data, parseWatchKey, upsertFaceProcessedRow, upsertFaceRow, upsertMetaRow,
  upsertProfileMetaRow, upsertVideoTagsRow, upsertWatchRow, upsertFaceClusterRow,
} from './data-core'
import { scheduleSearchFtsSync, refreshSearchDocument } from './data-search'
import { watchFacetSignatures } from './data-watch'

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

// Replace the whole library snapshot table from the given map.
export function saveLibrarySnapshot(snapshot: Record<string, { path: string; name: string; size: number }>): void {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM library_snapshot').run()
    const insert = db.prepare('INSERT INTO library_snapshot (video_id, path, name, size) VALUES (?, ?, ?, ?)')
    for (const [videoId, entry] of Object.entries(snapshot)) insert.run(videoId, entry.path, entry.name, entry.size)
  })
  guardedPersist(write)
}

export function readLibrarySnapshotRows(): Record<string, { path: string; name: string; size: number }> {
  const snapshot: Record<string, { path: string; name: string; size: number }> = {}
  for (const row of db.prepare('SELECT video_id, path, name, size FROM library_snapshot').all() as Array<{ video_id: string; path: string; name: string; size: number }>) {
    snapshot[row.video_id] = { path: row.path, name: row.name, size: row.size }
  }
  return snapshot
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

export function persistVideoMigration(oldId: string, newId: string): void {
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

export function deleteVideoMergeHistory(database: Database.Database, videoIds: string[]): void {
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

export function persistVideoPurge(videoId: string, affectedClusterIds: string[], suppressedFaceIds: string[] = []): void {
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

export function deleteSnapshotRow(videoId: string): void {
  guardedPersist(() => db.prepare('DELETE FROM library_snapshot WHERE video_id = ?').run(videoId))
}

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
