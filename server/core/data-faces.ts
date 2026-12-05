// Face rows: detections, clusters, merge state and the suppressed list, split
// out of data.ts. Importers keep resolving the exported names from './data'.
import type { AppData } from './types'
import { FACE_ENGINE_ID } from './face-engine'
import { noteVideoMetaChanged, noteFacetsChanged, noteFacesChanged } from './library-version'
import { maybeAutoBackupDatabase } from './data-backup'
import {
  data, db, upsertFaceClusterRow, upsertFaceProcessedRow, upsertFaceRow, guardedPersist, upsertMetaRow,
  upsertSuppressedFaceRow,
} from './data-core'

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

export function persistFaces(faceIds: Iterable<string>, clusterIds: Iterable<string>, processedVideoIds: Iterable<string>): void {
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
export function persistSuppressedFaces(upsertIds: Iterable<string>, deleteIds: Iterable<string>): void {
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
