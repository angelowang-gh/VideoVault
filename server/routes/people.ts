import fs from 'fs'
import path from 'path'
import express from 'express'
import { v4 as uuidv4 } from 'uuid'
import type { AppData, FaceCluster, FaceRecord } from '../core/types'
import { app } from '../app'
import { defaultMeta, getSettingValue, loadData, persistFaces, persistSettingScalar } from '../core/data'
import { FACES_DIR, getFaceThumbPath, saveFaceThumb } from '../core/paths'
import { getActiveVideoIds } from '../core/scan'
import { streamFile } from '../core/media'
import { FACE_ENGINE_ID, FACE_MERGE_SUGGESTION_SIMILARITY, cosineSimilarity, isValidFaceDescriptorForEngine } from '../core/face-engine'
import { FACE_MERGE_EXCLUSIONS_KEY, nextPersonName } from '../core/face-recluster'
import { noteFacesChanged } from '../core/library-version'
import { isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { prepareFaceMerge, listFaceMergeHistory, undoFaceMerge } from '../core/face-merge-history'
import type { MergePair } from '../core/face-merge-history'
import { previewToken, verifyPreviewToken } from '../core/preview-token'

// Route modules register their endpoints at import time.
import './people/people-merge-suggestions'
import './people/people-names'
import './people/people-engine'
import './people/people-single-face'
// Cross-module wiring (symbols moved with their owning state).
import { serveFaceMergeSuggestions } from './people/people-merge-suggestions'
import { AUTO_CLUSTER_NAME_RE, normalizePersonName, personNameKey } from './people/people-names'

// --- Shared write guard ---
// Every route in this module mutates face or person state (or drives the
// engine), so they all pass through the same check: host machine or a
// same-origin client. Without it, any page open in a visitor's browser could
// rename clusters, merge groups or trigger re-analysis on a LAN-shared instance.
const PEOPLE_WRITE_DENIED = 'People changes are only available to the host machine or same-origin clients'

export function guardWrite(req: express.Request, res: express.Response): boolean {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: PEOPLE_WRITE_DENIED })
    return false
  }
  // Face/cluster organization is shared across every member, so it needs the
  // manager role on top of the same-origin trust.
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return false
  }
  return true
}

// Irreversible face/cluster deletions are host-only. The write-level guard
// only proves the request came from the SPA, which on a password-less
// deployment would let any LAN script delete faces and groups permanently.
const PEOPLE_DELETE_DENIED = 'Destructive face changes are only available to local clients'

export function guardDelete(req: express.Request, res: express.Response): boolean {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: PEOPLE_DELETE_DENIED })
    return false
  }
  return true
}

// Engine controls do real work — a ~280 MB model download, a whole-library
// re-analysis, a whole-library re-cluster, or a global pause that also rewrites
// the thread and night-schedule settings. The write-level guard only proves
// the request came from the SPA; on a password-less LAN deployment any local
// script could still pin the CPU and the uplink. Host-only, like deletions.
const PEOPLE_ENGINE_DENIED = 'Face engine controls are only available to local clients'

export function guardEngine(req: express.Request, res: express.Response): boolean {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: PEOPLE_ENGINE_DENIED })
    return false
  }
  return true
}

// --- Face clustering helpers ---

// The legacy browser engine's auto-join threshold, in euclidean distance on
// its raw 128-d descriptors. The server engine joins on cosine similarity
// (FACE_JOIN_SIMILARITY) instead; see face-engine.ts.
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

// Which vector space a record lives in: explicit engine field, derived from
// the descriptor length for rows that predate the field. Malformed historical
// descriptors (planted nulls, non-finite values) resolve to the legacy engine
// instead of throwing — they are filtered out later by shape validation.
export function engineOfDescriptor(descriptor: number[], engine?: string): string {
  if (engine) return engine
  if (!Array.isArray(descriptor)) return 'faceapi'
  return descriptor.length === 512 ? FACE_ENGINE_ID : 'faceapi'
}

export function faceClusterEngine(data: AppData, cluster: FaceCluster): string {
  if (cluster.engine) return cluster.engine
  for (const faceId of cluster.faceIds) {
    const descriptor = data.faces[faceId]?.descriptor
    if (descriptor?.length) return engineOfDescriptor(descriptor)
  }
  return 'faceapi'
}

// Per-engine distance for merge suggestions: legacy euclidean on raw
// descriptors, server-engine cosine distance (1 - similarity) on the
// L2-normalized ArcFace vectors. Both land in a comparable 0..2 range.
function faceDistance(a: number[], b: number[], engine: string): number {
  if (engine === FACE_ENGINE_ID) return 1 - cosineSimilarity(a, b)
  return euclideanDistance(a, b)
}

export function mergeSuggestionThreshold(engine: string): number {
  return engine === FACE_ENGINE_ID ? 1 - FACE_MERGE_SUGGESTION_SIMILARITY : FACE_MERGE_SUGGESTION_THRESHOLD
}

export function computeFaceCentroid(descriptors: number[][]): number[] {
  if (descriptors.length === 0) return []
  return descriptors[0].map((_, i) =>
    descriptors.reduce((sum, descriptor) => sum + descriptor[i] / descriptors.length, 0)
  )
}

// The live cluster->members index: cluster.faceIds can lag behind the faces
// table after historical migrations, so membership is read from the records.
// Shared by the orphan cleanup and the per-cluster similarity list.
export function facesByClusterIndex(data: AppData): Map<string, FaceRecord[]> {
  const index = new Map<string, FaceRecord[]>()
  for (const face of Object.values(data.faces)) {
    if (!face) continue
    const members = index.get(face.clusterId)
    if (members) members.push(face)
    else index.set(face.clusterId, [face])
  }
  return index
}

export function compareStableIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function faceMergeDraft(data: AppData): AppData {
  return { ...data, faces: { ...data.faces }, faceClusters: { ...data.faceClusters }, videoMeta: { ...data.videoMeta } }
}

function mergeDraftClusters(data: AppData, sourceId: string, targetId: string): void {
  const target = data.faceClusters[targetId]
  const faceIds = new Set(target.faceIds)
  for (const face of Object.values(data.faces)) {
    if (face.clusterId !== sourceId) continue
    data.faces[face.id] = { ...face, clusterId: targetId }
    faceIds.add(face.id)
  }
  data.faceClusters[targetId] = { ...target, faceIds: [...faceIds], anchored: true }
  delete data.faceClusters[sourceId]
}

export function confirmFaceMerge(req: express.Request, res: express.Response, previewOnly: boolean, before: AppData, after: AppData,
  pairs: MergePair[], activeIds: Set<string>, personVideoIds: string[] = []): boolean {
  for (const targetId of new Set(pairs.map(pair => pair.targetId))) {
    const target = after.faceClusters[targetId]
    const engine = faceClusterEngine(after, target)
    target.centroid = computeFaceCentroid(target.faceIds
      .map(id => after.faces[id]?.descriptor)
      .filter((descriptor): descriptor is number[] => isValidFaceDescriptorForEngine(descriptor, engine)))
  }
  const operation = prepareFaceMerge(before, after, pairs, activeIds, personVideoIds)
  if (previewOnly) {
    res.json({ success: true, data: operation.preview })
    return false
  }
  if ((pairs.length > 0 || req.body?.previewToken !== undefined)
    && req.body?.previewToken !== operation.preview.token) {
    res.status(409).json({ success: false, error: 'Merge preview is missing or has changed. Reload the preview and confirm again.' })
    return false
  }
  operation.commit()
  return true
}

function euclideanDistance(a: number[], b: number[]): number {
  let sum = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = a[i] - b[i]
    sum += d * d
  }
  return Math.sqrt(sum)
}

export function getActiveFaceClusters(data: AppData, videoIds: Set<string>, calculateCentroid = true, engine?: string): FaceCluster[] {
  return Object.values(data.faceClusters).flatMap(cluster => {
    if (engine && faceClusterEngine(data, cluster) !== engine) return []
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

export interface FaceMergePerson {
  id: string
  name: string
  faceCount: number
  videoCount: number
  faceUrls: string[]
}

export interface FaceMergeSuggestion {
  left: FaceMergePerson
  right: FaceMergePerson
  distance: number
}

export function selectRepresentativeFaces(faces: FaceRecord[], centroid: number[]): FaceRecord[] {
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

export function meanNearestFaceDistance(representatives: FaceRecord[], faces: FaceRecord[], engine: string): number {
  let total = 0
  for (const representative of representatives) {
    let nearest = Infinity
    for (const face of faces) {
      nearest = Math.min(nearest, faceDistance(representative.descriptor, face.descriptor, engine))
    }
    total += nearest
  }
  return total / representatives.length
}

// --- Shared paging contract ---
// The face lists used to hard-code their page size and accept only ?offset=N,
// while /api/videos speaks a cursor+limit dialect. Within this module both
// endpoints now share one offset+limit shape with an explicit default and cap,
// so a client can page them the same way.
export const FACE_PAGE_DEFAULT = 20
const FACE_PAGE_MAX = 100

function parseFacePage(req: express.Request): { offset: number; limit: number } | { error: string } {
  const rawOffset = req.query.offset
  const rawLimit = req.query.limit
  if (rawOffset !== undefined && (typeof rawOffset !== 'string' || !/^\d{1,6}$/.test(rawOffset))) {
    return { error: 'offset must be a non-negative integer' }
  }
  const offset = rawOffset === undefined ? 0 : Number(rawOffset)
  if (!Number.isSafeInteger(offset)) return { error: 'offset must be a non-negative integer' }
  if (rawLimit !== undefined && (typeof rawLimit !== 'string' || !/^\d{1,3}$/.test(rawLimit))) {
    return { error: `limit must be an integer between 1 and ${FACE_PAGE_MAX}` }
  }
  const limit = rawLimit === undefined ? FACE_PAGE_DEFAULT : Number(rawLimit)
  if (limit < 1 || limit > FACE_PAGE_MAX) return { error: `limit must be an integer between 1 and ${FACE_PAGE_MAX}` }
  return { offset, limit }
}

// Pairs the user dismissed as "not the same person" never come back as
// suggestions; stored as sorted "idA|idB" keys in the settings table. The key
// lives in face-recluster.ts so the auto re-cluster respects the same list.
export function mergePairKey(a: string, b: string): string {
  return compareStableIds(a, b) <= 0 ? `${a}|${b}` : `${b}|${a}`
}

export function getExcludedMergePairs(): Set<string> {
  const stored = getSettingValue<unknown>(FACE_MERGE_EXCLUSIONS_KEY, [])
  return new Set(Array.isArray(stored)
    ? stored.filter((value): value is string => typeof value === 'string' && /^[^|]+\|[^|]+$/.test(value))
    : [])
}
// --- Face recognition ---
// Legacy upload path from the old browser-side (face-api) pipeline, kept so
// a stale client cannot corrupt data mid-upgrade: everything it creates is
// explicitly tagged with the legacy engine and only ever clusters within it.
// The server pipeline (face-pipeline) is the active path.
const LEGACY_FACE_ENGINE = 'faceapi'

app.post('/api/faces/batch', (req, res) => {
  if (!guardWrite(req, res)) return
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

    // Find the nearest existing cluster within the same (legacy) vector space
    let bestCluster: FaceCluster | null = null
    let bestDist = Infinity
    for (const cluster of getActiveFaceClusters(data, activeVideoIds, true, LEGACY_FACE_ENGINE)) {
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
      data.faces[faceId] = { id: faceId, videoId, clusterId: bestCluster.id, descriptor, createdAt: Date.now(), engine: LEGACY_FACE_ENGINE }
      existingClusterIds.add(bestCluster.id)
      touchedFaceIds.add(faceId)
      touchedClusterIds.add(bestCluster.id)
      if (saveFaceThumb(faceId, face.thumbDataUrl)) created.push({ id: faceId, clusterId: bestCluster.id })
    } else {
      // Create a new person group
      const faceId = uuidv4()
      const clusterId = uuidv4()
      const name = nextPersonName(data.faceClusters)
      data.faceClusters[clusterId] = { id: clusterId, name, centroid: [...descriptor], faceIds: [faceId], createdAt: Date.now(), engine: LEGACY_FACE_ENGINE }
      data.faces[faceId] = { id: faceId, videoId, clusterId, descriptor, createdAt: Date.now(), engine: LEGACY_FACE_ENGINE }
      existingClusterIds.add(clusterId)
      touchedFaceIds.add(faceId)
      touchedClusterIds.add(clusterId)
      if (saveFaceThumb(faceId, face.thumbDataUrl)) created.push({ id: faceId, clusterId })
    }
  }

  // Mark as processed even when no faces were detected (legacy engine rows
  // never block the server engine from analyzing the same video).
  data.faceProcessed[videoId] = true
  persistFaces(touchedFaceIds, touchedClusterIds, [videoId])
  res.json({ success: true, data: { created } })
})

// Match detected face descriptors against known clusters (recommendations only,
// nothing is persisted) so the client can offer "join this person" choices.
// POST is a transport choice, not a mutation: the 128-d descriptor array does
// not fit a query string, while the route itself writes nothing.
app.post('/api/faces/match', (req, res) => {
  if (!guardWrite(req, res)) return
  const { descriptors } = req.body
  if (!Array.isArray(descriptors) || descriptors.length === 0) {
    res.status(400).json({ success: false, error: 'descriptors array required' })
    return
  }
  const data = loadData()
  const recommendations = getActiveFaceClusters(data, getActiveVideoIds(data), true, LEGACY_FACE_ENGINE)
    .map(cluster => {
      let minDist = Infinity
      let bestIndex = -1
      // Which descriptor drove the match matters: with several people in one
      // frame the minimum alone does not say whose face matched, and binding
      // a different face than the one that matched reads as a wrong person.
      descriptors.forEach((d, index) => {
        if (!Array.isArray(d) || d.length !== 128) return
        const dist = euclideanDistance(d.map(Number), cluster.centroid)
        if (dist < minDist) { minDist = dist; bestIndex = index }
      })
      return { cluster, distance: minDist, descriptorIndex: bestIndex }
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
      descriptorIndex: r.descriptorIndex,
    }))
  res.json({ success: true, data: { recommendations } })
})

// Assign detected faces of a video to a chosen cluster; with no clusterId each
// face seeds its own new cluster (same rule as /api/faces/batch).
app.post('/api/videos/:videoId/face-assign', (req, res) => {
  if (!guardWrite(req, res)) return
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
  if (clusterId && (!target || faceClusterEngine(data, target) !== LEGACY_FACE_ENGINE
    || !getActiveFaceClusters(data, activeVideoIds, true, LEGACY_FACE_ENGINE).some(c => c.id === clusterId))) {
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
      const name = nextPersonName(data.faceClusters)
      target = { id: newClusterId, name, centroid: [...descriptor], faceIds: [], createdAt: Date.now(), engine: LEGACY_FACE_ENGINE }
      data.faceClusters[newClusterId] = target
    }
    if (existingClusterIds.has(target.id)) continue
    const faceId = uuidv4()
    const n = target.faceIds.length
    target.centroid = target.centroid.map((c, i) => (c * n + descriptor[i]) / (n + 1))
    target.faceIds.push(faceId)
    data.faces[faceId] = { id: faceId, videoId, clusterId: target.id, descriptor, createdAt: Date.now(), engine: LEGACY_FACE_ENGINE }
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
        engine: faceClusterEngine(data, c),
        anchored: c.anchored === true,
      }
    })
    .sort((a, b) => b.videoIds.length - a.videoIds.length)
  const processedVideoIds = Object.keys(data.faceProcessed).filter(id => activeVideoIds.has(id))
  res.json({ success: true, data: { clusters, processedVideoIds } })
})

app.get('/api/face-thumbs/:faceId', (req, res) => {
  const { faceId } = req.params
  // The id is interpolated into a filesystem path below, so it must never
  // carry separators, dots or path-ish characters: ids in the data are plain
  // token strings (UUIDs from the pipeline), and anything else is a probe.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(faceId)) {
    res.status(400).json({ success: false, error: 'Invalid face id' })
    return
  }
  const thumbPath = getFaceThumbPath(faceId)
  // Defense in depth: even a future id shape change cannot push the resolved
  // path outside the faces directory.
  if (!path.resolve(thumbPath).startsWith(path.resolve(FACES_DIR) + path.sep)) {
    res.status(400).json({ success: false, error: 'Invalid face id' })
    return
  }
  if (fs.existsSync(thumbPath)) {
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'public, max-age=86400')
    streamFile(thumbPath, res)
  } else {
    res.status(404).json({ success: false, error: 'Face thumbnail not found' })
  }
})

app.get('/api/face-clusters/merge-suggestions', (req, res) => {
  // Even a first request with no data file must not create records or directories.
  const page = parseFacePage(req)
  if ('error' in page) {
    res.status(400).json({ success: false, error: page.error })
    return
  }
  // Always answers within milliseconds: fresh memo, stale memo with
  // computing:true, or an empty computing response while the chunked
  // background scan grinds. Never blocks the event loop.
  res.json({ success: true, data: serveFaceMergeSuggestions(page.offset, page.limit) })
})

// Marks a suggested pair as "not the same person": stored persistently and
// filtered out of every future suggestion list. Pairs whose clusters have
// since been deleted or merged away are pruned on write.
app.post('/api/face-clusters/merge-suggestions/exclude', (req, res) => {
  if (!guardWrite(req, res)) return
  const { leftId, rightId } = req.body ?? {}
  if (typeof leftId !== 'string' || !leftId.trim()
    || typeof rightId !== 'string' || !rightId.trim() || leftId === rightId) {
    res.status(400).json({ success: false, error: 'leftId and rightId must be distinct non-empty strings' })
    return
  }
  const data = loadData(true)
  if (!data.faceClusters[leftId] || !data.faceClusters[rightId]) {
    res.status(404).json({ success: false, error: 'Cluster not found' })
    return
  }
  const excluded = getExcludedMergePairs()
  excluded.add(mergePairKey(leftId, rightId))
  const live = [...excluded].filter(key => {
    const [a, b] = key.split('|')
    return !!data.faceClusters[a] && !!data.faceClusters[b]
  })
  persistSettingScalar(FACE_MERGE_EXCLUSIONS_KEY, live.sort())
  // The suggestions memo keys on the face version; an exclusion write must
  // retire the cached pairs.
  noteFacesChanged()
  res.json({ success: true, data: { pairKey: mergePairKey(leftId, rightId), excluded: live.length } })
})

// --- Per-cluster "possibly the same person" ---
// The Manage UI's working list for split people: every other active cluster of
// the server engine whose centroid clears the merge-suggestion floor, closest
// first, with the similarity shown so the user can judge the borderline.
// Legacy-engine clusters return an empty list — they are frozen history being
// replaced by the pipeline, and their distances share no scale with these
// thresholds.
const SIMILAR_CLUSTERS_PAGE = 12

export interface SimilarClusterInfo {
  id: string
  name: string
  faceUrl: string
  faceCount: number
  videoCount: number
  similarity: number
  anchored: boolean
}

app.get('/api/face-clusters/:id/similar', (req, res) => {
  const { id } = req.params
  const data = loadData(true)
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  if (faceClusterEngine(data, cluster) !== FACE_ENGINE_ID) {
    res.json({ success: true, data: { clusters: [] } })
    return
  }
  const activeIds = getActiveVideoIds(data)
  const facesByCluster = facesByClusterIndex(data)
  const activeMembers = (facesByCluster.get(id) ?? [])
    .filter(face => activeIds.has(face.videoId)
      && isValidFaceDescriptorForEngine(face.descriptor, FACE_ENGINE_ID))
  if (activeMembers.length === 0) {
    res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
    return
  }
  const centroid = computeFaceCentroid(activeMembers.map(face => face.descriptor))
  const excludedPairs = getExcludedMergePairs()
  const similar: SimilarClusterInfo[] = []
  for (const other of Object.values(data.faceClusters)) {
    if (!other || other.id === cluster.id) continue
    if (faceClusterEngine(data, other) !== FACE_ENGINE_ID) continue
    const otherMembers = (facesByCluster.get(other.id) ?? [])
      .filter(face => activeIds.has(face.videoId)
        && isValidFaceDescriptorForEngine(face.descriptor, FACE_ENGINE_ID))
    if (otherMembers.length === 0) continue
    if (excludedPairs.has(mergePairKey(cluster.id, other.id))) continue
    const similarity = cosineSimilarity(centroid, computeFaceCentroid(otherMembers.map(face => face.descriptor)))
    if (similarity < FACE_MERGE_SUGGESTION_SIMILARITY) continue
    similar.push({
      id: other.id,
      name: other.name,
      faceUrl: `/api/face-thumbs/${otherMembers[0].id}`,
      faceCount: otherMembers.length,
      videoCount: new Set(otherMembers.map(face => face.videoId)).size,
      similarity: Math.round(similarity * 1000) / 1000,
      anchored: other.anchored === true || !AUTO_CLUSTER_NAME_RE.test(other.name),
    })
  }
  similar.sort((a, b) => b.similarity - a.similarity || compareStableIds(a.id, b.id))
  res.json({ success: true, data: { clusters: similar.slice(0, SIMILAR_CLUSTERS_PAGE) } })
})

// Confirm a suggested name: renames the cluster and stamps meta.person on
// every loaded video whose faces belong to it, mirroring the per-video
// person-name confirmation flow.
function applyClusterName(req: express.Request<{ id: string }>, res: express.Response, previewOnly: boolean): void {
  if (!guardWrite(req, res)) return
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
  // A confirmed name that matches an existing identified person is the
  // strongest merge signal there is: the user just vouched that this group IS
  // that person. Fold the whole identity into the existing cluster instead of
  // leaving two clusters with one name. Same engine only — mixing vector
  // spaces is meaningless. Prefer a cluster with active members, then the
  // oldest identity, so a split merges back into its senior half.
  const sourceEngine = faceClusterEngine(data, cluster)
  const hasActiveMembers = (candidate: FaceCluster) => candidate.faceIds.some(faceId => {
    const face = data.faces[faceId]
    return !!face && activeIds.has(face.videoId)
  })
  const mergeTarget = Object.values(data.faceClusters)
    .filter((other): other is FaceCluster => !!other && other.id !== cluster.id
      && personNameKey(other.name) === personNameKey(name)
      && faceClusterEngine(data, other) === sourceEngine)
    .sort((a, b) => (hasActiveMembers(a) ? 0 : 1) - (hasActiveMembers(b) ? 0 : 1)
      || a.createdAt - b.createdAt
      || (a.id < b.id ? -1 : 1))[0] ?? null

  const draft = faceMergeDraft(data)
  const survivingId = mergeTarget?.id ?? cluster.id
  const survivingName = mergeTarget?.name ?? name
  const pairs: MergePair[] = mergeTarget ? [{ sourceId: cluster.id, targetId: mergeTarget.id }] : []
  if (mergeTarget) mergeDraftClusters(draft, cluster.id, mergeTarget.id)
  else draft.faceClusters[cluster.id] = { ...cluster, name, anchored: true }
  if (!data.persons.some(person => typeof person === 'string' && personNameKey(person) === personNameKey(survivingName))) {
    draft.persons = [...data.persons, survivingName]
  }
  for (const videoId of memberVideos) {
    draft.videoMeta[videoId] = { ...(data.videoMeta[videoId] || defaultMeta), person: survivingName }
  }
  if (!confirmFaceMerge(req, res, previewOnly, data, draft, pairs, activeIds, memberVideos)) return
  res.json({ success: true, data: { cluster: { id: survivingId, name: survivingName }, videos: memberVideos.length, merged: !!mergeTarget } })
}
app.put('/api/face-clusters/:id/apply-name', (req, res) => applyClusterName(req, res, false))
// Preview shares the verb of the write it previews (so the client can send the
// same payload to either route) but persists nothing: it returns the projected
// clusters and a preview token, and the commit path is what saves.
app.put('/api/face-clusters/:id/apply-name/preview', (req, res) => applyClusterName(req, res, true))

app.put('/api/face-clusters/:id', (req, res) => {
  if (!guardWrite(req, res)) return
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
  cluster.anchored = true
  persistFaces([], [cluster.id], [])
  res.json({ success: true, data: cluster })
})

// A group delete drops every member face and its thumbnail, then resets the
// videos so the pipeline can rebuild groups. That is irreversible, so the
// impact is reported up front and the write only runs against it.
const FACE_CLUSTER_DELETE_SCOPE = 'face-cluster-delete'

function faceClusterDeleteScope(data: AppData, cluster: FaceCluster) {
  const videos = new Set<string>()
  for (const faceId of cluster.faceIds) {
    const face = data.faces[faceId]
    if (face) videos.add(face.videoId)
  }
  return { id: cluster.id, name: cluster.name, faces: cluster.faceIds.length, videos: videos.size }
}

app.get('/api/face-clusters/:id/delete-impact', (req, res) => {
  const { id } = req.params
  const data = loadData(true)
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  const scope = faceClusterDeleteScope(data, cluster)
  res.json({ success: true, data: { ...scope, previewToken: previewToken(FACE_CLUSTER_DELETE_SCOPE, scope) } })
})

app.delete('/api/face-clusters/:id', (req, res) => {
  if (!guardDelete(req, res)) return
  const { id } = req.params
  const data = loadData()
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  const scope = faceClusterDeleteScope(data, cluster)
  if (!verifyPreviewToken(FACE_CLUSTER_DELETE_SCOPE, scope, req.body?.previewToken ?? req.query.previewToken)) {
    res.status(409).json({
      success: false,
      error: `Deleting "${cluster.name}" removes ${scope.faces} face(s) from ${scope.videos} video(s) and cannot be undone. Reload the person list and confirm again.`,
    })
    return
  }
  const memberVideoIds = new Set<string>()
  for (const faceId of cluster.faceIds) {
    const face = data.faces[faceId]
    if (face) memberVideoIds.add(face.videoId)
    delete data.faces[faceId]
    const thumb = getFaceThumbPath(faceId)
    if (fs.existsSync(thumb)) fs.unlinkSync(thumb)
  }
  delete data.faceClusters[id]
  // Deleting a group must not be a dead end: the member videos become
  // un-processed for every engine, so the pipeline re-detects their faces
  // (minus the ones the user marked as false positives) and can rebuild
  // better groups. Without this reset the videos could never be re-analyzed.
  for (const videoId of memberVideoIds) delete data.faceProcessed[videoId]
  persistFaces(cluster.faceIds, [id], [...memberVideoIds])
  res.json({ success: true })
})

function mergeFaceClusters(req: express.Request, res: express.Response, previewOnly: boolean): void {
  if (!guardWrite(req, res)) return
  const { sourceId, targetId } = req.body ?? {}
  if (typeof sourceId !== 'string' || !sourceId.trim()
    || typeof targetId !== 'string' || !targetId.trim() || sourceId === targetId) {
    res.status(400).json({ success: false, error: 'sourceId and targetId must be distinct non-empty strings' })
    return
  }
  const data = loadData(true)
  const source = data.faceClusters[sourceId]
  const target = data.faceClusters[targetId]
  const activeIds = getActiveVideoIds(data)
  const activeClusterIds = new Set(
    getActiveFaceClusters(data, activeIds, false).map(cluster => cluster.id)
  )
  if (!source || !target || !activeClusterIds.has(sourceId) || !activeClusterIds.has(targetId)) {
    res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
    return
  }
  // Merging mixes two vector spaces into one meaningless centroid; only
  // clusters from the same engine can combine.
  if (faceClusterEngine(data, source) !== faceClusterEngine(data, target)) {
    res.status(400).json({ success: false, error: 'Clusters were built by different engines and cannot be merged' })
    return
  }
  const draft = faceMergeDraft(data)
  mergeDraftClusters(draft, sourceId, targetId)
  if (!confirmFaceMerge(req, res, previewOnly, data, draft, [{ sourceId, targetId }], activeIds)) return
  res.json({ success: true, data: draft.faceClusters[targetId] })
}
app.post('/api/face-clusters/merge', (req, res) => mergeFaceClusters(req, res, false))
app.post('/api/face-clusters/merge/preview', (req, res) => mergeFaceClusters(req, res, true))

app.get('/api/face-clusters/merge-history', (req, res) => {
  const page = parseFacePage(req)
  if ('error' in page) {
    res.status(400).json({ success: false, error: page.error })
    return
  }
  res.json({ success: true, data: listFaceMergeHistory(page.offset, page.limit) })
})

app.post('/api/face-clusters/merge-history/:id/undo', (req, res, next) => {
  if (!guardWrite(req, res)) return
  try {
    undoFaceMerge(req.params.id)
    res.json({ success: true, data: { id: req.params.id } })
  } catch (err) {
    const status = (err as { status?: number }).status
    if (status === 404 || status === 409) res.status(status).json({ success: false, error: (err as Error).message })
    else next(err)
  }
})


export { isValidFaceDescriptor, euclideanDistance }

// Public surface unchanged: existing importers keep resolving these from the entry.
export { __mergeSuggestionsTest } from './people/people-merge-suggestions'
export { AUTO_CLUSTER_NAME_RE, personNameKey, tokenizeNameCandidates } from './people/people-names'
