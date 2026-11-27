import fs from 'fs'
import { v4 as uuidv4 } from 'uuid'
import type { AppData, FaceCluster, FaceRecord, SuppressedFace } from '../../core/types'
import { app } from '../../app'
import { loadData, persistFaces, persistSuppressedFaces } from '../../core/data'
import { getFaceThumbPath } from '../../core/paths'
import { getActiveVideoIds, findVideo } from '../../core/scan'
import { nextPersonName } from '../../core/face-recluster'
import { previewToken, verifyPreviewToken } from '../../core/preview-token'
// Cross-module wiring (symbols moved with their owning state).
import { compareStableIds, engineOfDescriptor, faceClusterEngine, guardDelete, guardWrite } from '../people'


// --- Single-face management (split clusters, mark false positives) ---

export interface FaceCatalogEntry {
  id: string
  videoId: string
  videoName: string | null
  clusterId: string
  clusterName: string
  thumbUrl: string
  engine: string
  createdAt: number
}

export function toFaceCatalogEntry(data: AppData, face: FaceRecord): FaceCatalogEntry {
  const cluster = data.faceClusters[face.clusterId]
  const video = findVideo(data, face.videoId)
  return {
    id: face.id,
    videoId: face.videoId,
    videoName: video?.name ?? null,
    clusterId: face.clusterId,
    clusterName: cluster?.name ?? '',
    thumbUrl: `/api/face-thumbs/${face.id}`,
    engine: engineOfDescriptor(face.descriptor, face.engine),
    createdAt: face.createdAt,
  }
}

// All faces of one group, for the split/review UI.
app.get('/api/face-clusters/:id/faces', (req, res) => {
  const { id } = req.params
  const data = loadData(true)
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  const faces = cluster.faceIds
    .map(faceId => data.faces[faceId])
    .filter((face): face is FaceRecord => !!face)
    .sort((a, b) => compareStableIds(a.id, b.id))
    .map(face => toFaceCatalogEntry(data, face))
  res.json({ success: true, data: { faces, engine: faceClusterEngine(data, cluster) } })
})

// Every detected face of one video, for the per-video review UI.
app.get('/api/videos/:videoId/faces', (req, res) => {
  const { videoId } = req.params
  const data = loadData(true)
  if (!getActiveVideoIds(data).has(videoId)) {
    res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
    return
  }
  const faces = Object.values(data.faces)
    .filter(face => face && face.videoId === videoId)
    .sort((a, b) => compareStableIds(a.id, b.id))
    .map(face => toFaceCatalogEntry(data, face))
  res.json({ success: true, data: { faces } })
})

// Move faces between groups, or split them out into a new group. All selected
// faces must share one engine: centroids are per vector space.
app.post('/api/faces/move', (req, res) => {
  if (!guardWrite(req, res)) return
  const body = req.body ?? {}
  const { faceIds, clusterId, newClusterName } = body ?? {}
  if (!Array.isArray(faceIds) || faceIds.length === 0 || !faceIds.every(id => typeof id === 'string')
    || (clusterId !== undefined && clusterId !== null && (typeof clusterId !== 'string' || !clusterId.trim()))
    || (newClusterName !== undefined && (typeof newClusterName !== 'string' || newClusterName.length > 80))) {
    res.status(400).json({ success: false, error: 'faceIds array and a target clusterId or newClusterName are required' })
    return
  }
  const data = loadData()
  const faces = [...new Set(faceIds as string[])]
    .map(faceId => data.faces[faceId])
    .filter((face): face is FaceRecord => !!face)
  if (faces.length === 0) {
    res.status(404).json({ success: false, error: 'No matching faces found' })
    return
  }
  const engines = new Set(faces.map(face => engineOfDescriptor(face.descriptor, face.engine)))
  if (engines.size > 1) {
    res.status(400).json({ success: false, error: 'Faces from different engines cannot be moved together' })
    return
  }
  const engine = [...engines][0]

  const sourceClusterIds = new Set<string>()
  let target: FaceCluster | null = null
  if (typeof clusterId === 'string' && clusterId.trim()) {
    target = data.faceClusters[clusterId] ?? null
    if (!target || faceClusterEngine(data, target) !== engine) {
      res.status(400).json({ success: false, error: 'Target group was not found in the same engine' })
      return
    }
    // Moving a face into an existing group is the user vouching for that
    // group's identity: it becomes an anchor for future auto-joins.
    target.anchored = true
  } else {
    const name = typeof newClusterName === 'string' && newClusterName.trim()
      ? newClusterName.trim()
      : nextPersonName(data.faceClusters)
    target = { id: uuidv4(), name, centroid: [], faceIds: [], createdAt: Date.now(), engine }
    data.faceClusters[target.id] = target
  }

  const touchedFaceIds = new Set<string>()
  for (const face of faces) {
    if (face.clusterId === target.id) continue
    sourceClusterIds.add(face.clusterId)
    const previous = data.faceClusters[face.clusterId]
    if (previous) previous.faceIds = previous.faceIds.filter(faceId => faceId !== face.id)
    face.clusterId = target.id
    if (!target.faceIds.includes(face.id)) target.faceIds.push(face.id)
    touchedFaceIds.add(face.id)
  }
  for (const clusterId of sourceClusterIds) {
    const cluster = data.faceClusters[clusterId]
    if (!cluster) continue
    if (cluster.faceIds.length === 0) delete data.faceClusters[clusterId]
  }
  // Centroids are recomputed from members, never nudged: the moved faces'
  // old groups may have lost several faces at once.
  for (const clusterId of [...sourceClusterIds, target.id]) {
    const cluster = data.faceClusters[clusterId]
    if (!cluster) continue
    const descriptors = cluster.faceIds
      .map(faceId => data.faces[faceId]?.descriptor)
      .filter((descriptor): descriptor is number[] => Array.isArray(descriptor) && descriptor.length > 0)
    cluster.centroid = descriptors.length > 0
      ? descriptors[0].map((_, i) => descriptors.reduce((sum, descriptor) => sum + descriptor[i], 0) / descriptors.length)
      : []
  }
  persistFaces(touchedFaceIds, [...sourceClusterIds, target.id], [])
  res.json({ success: true, data: { moved: touchedFaceIds.size, clusterId: target.id, name: target.name } })
})

// Remove a face. By default it is remembered as a false positive: its
// descriptor lands in the suppression list, so re-analyzing the video drops
// the same wrong detection instead of re-adding it. `?suppress=0` deletes the
// record without suppressing (the face may come back on re-analysis).
// Removing a face is irreversible (its descriptor and thumbnail go away), so
// it follows the same preview + token rule as the group delete. The suppress
// flag is part of the scope: "remove but remember the false positive" and
// "remove and allow re-detection" are different commitments.
export const FACE_DELETE_SCOPE = 'face-delete'

export function faceDeleteScope(data: AppData, face: FaceRecord, suppress: boolean) {
  const cluster = data.faceClusters[face.clusterId]
  return {
    faceId: face.id,
    videoId: face.videoId,
    clusterId: face.clusterId ?? '',
    clusterName: cluster?.name ?? '',
    suppress,
  }
}

app.get('/api/faces/:faceId/delete-impact', (req, res) => {
  const { faceId } = req.params
  const suppress = req.query.suppress !== '0'
  const data = loadData(true)
  const face = data.faces[faceId]
  if (!face) { res.status(404).json({ success: false, error: 'Face not found' }); return }
  const scope = faceDeleteScope(data, face, suppress)
  res.json({ success: true, data: { ...scope, previewToken: previewToken(FACE_DELETE_SCOPE, scope) } })
})

app.delete('/api/faces/:faceId', (req, res) => {
  if (!guardDelete(req, res)) return
  const { faceId } = req.params
  const suppress = req.query.suppress !== '0'
  const data = loadData()
  const face = data.faces[faceId]
  if (!face) { res.status(404).json({ success: false, error: 'Face not found' }); return }
  const scope = faceDeleteScope(data, face, suppress)
  if (!verifyPreviewToken(FACE_DELETE_SCOPE, scope, req.body?.previewToken ?? req.query.previewToken)) {
    res.status(409).json({
      success: false,
      error: suppress
        ? `Removing this face from "${scope.clusterName || 'its group'}" is permanent and cannot be undone. Reload the face list and confirm again.`
        : 'Removing this face is permanent and cannot be undone. Reload the face list and confirm again.',
    })
    return
  }
  const engine = engineOfDescriptor(face.descriptor, face.engine)
  const cluster = data.faceClusters[face.clusterId]
  if (cluster) {
    cluster.faceIds = cluster.faceIds.filter(id => id !== faceId)
    const descriptors = cluster.faceIds
      .map(id => data.faces[id]?.descriptor)
      .filter((descriptor): descriptor is number[] => Array.isArray(descriptor) && descriptor.length > 0)
    if (cluster.faceIds.length === 0) delete data.faceClusters[face.clusterId]
    else cluster.centroid = descriptors[0].map((_, i) => descriptors.reduce((sum, descriptor) => sum + descriptor[i], 0) / descriptors.length)
  }
  delete data.faces[faceId]
  const thumb = getFaceThumbPath(faceId)
  if (fs.existsSync(thumb)) fs.unlinkSync(thumb)

  let suppressedEntry: SuppressedFace | null = null
  if (suppress) {
    suppressedEntry = {
      id: uuidv4(),
      videoId: face.videoId,
      descriptor: face.descriptor,
      engine,
      createdAt: Date.now(),
    }
    data.faceSuppressed[suppressedEntry.id] = suppressedEntry
  }
  persistFaces([faceId], cluster ? [cluster.id] : [], [])
  if (suppressedEntry) persistSuppressedFaces([suppressedEntry.id], [])
  res.json({ success: true, data: { suppressed: !!suppressedEntry } })
})

