// Route module for orphan-cluster cleanup, split out of routes/people.ts: a
// self-contained workflow (detect -> report -> merge -> purge) with its own
// preview tokens. people.ts keeps the clustering primitives borrowed below.
import fs from 'fs'
import path from 'path'
import express from 'express'
import type { AppData, FaceCluster, FaceRecord } from '../core/types'
import { app } from '../app'
import { loadData, persistFaces, reloadData, withDbTransaction } from '../core/data'
import { getFaceThumbPath } from '../core/paths'
import { getActiveVideoIds, scanDirectory } from '../core/scan'
import { faceAnchorJoinSimilarity } from '../core/face-settings'
import { FACE_ENGINE_ID, FACE_MERGE_SUGGESTION_SIMILARITY, cosineSimilarity, isValidFaceDescriptorForEngine } from '../core/face-engine'
import { previewToken, verifyPreviewToken } from '../core/preview-token'
import type { MergePair } from '../core/face-merge-history'
import {
  AUTO_CLUSTER_NAME_RE, compareStableIds, computeFaceCentroid, confirmFaceMerge,
  faceClusterEngine, faceMergeDraft, facesByClusterIndex, getExcludedMergePairs,
  guardDelete, mergePairKey, personNameKey, tokenizeNameCandidates,
} from './people'

// --- Orphan cleanup ---
// Single-face auto-named clusters that no established person claimed are the
// residue of pre-threshold analyses and borderline detections. They never
// disappear on their own: the auto-join bar applies to the *incoming*
// detection, not the stored one, so an old fragment sits forever. This
// workflow triages every orphan against the established clusters (user-named,
// anchored, or multi-face) in three bands:
//   high   — similarity >= the anchored-claim bar: safe to merge in bulk
//   name   — weaker similarity, but the orphan video's filename carries the
//            target person's name: independent evidence, also bulk-safe
//   review — the merge-suggestion band without name evidence: a human decides
// Fragment-to-fragment pairs are deliberately out of scope: the periodic
// average-linkage re-cluster already folds those into each other.

const ORPHAN_NAME_SIMILARITY = 0.3
const ORPHAN_MERGE_PAGE = 500
const ORPHAN_REVIEW_PAGE = 200

export interface OrphanCleanupCandidate {
  orphanId: string
  orphanName: string
  faceUrl: string
  videoName: string
  targetId: string
  targetName: string
  targetFaceUrl: string
  targetFaceCount: number
  targetVideoCount: number
  similarity: number
  band: 'high' | 'name' | 'review'
}

export interface OrphanCleanupReport {
  totals: { orphans: number; mergeHigh: number; mergeName: number; review: number; unmatched: number }
  merges: OrphanCleanupCandidate[]
  review: OrphanCleanupCandidate[]
  // Cluster ids behind `totals.unmatched`, capped at the purge batch size —
  // deleting them is an explicit, reviewable action.
  unmatchedIds: string[]
}

interface OrphanEntry { cluster: FaceCluster; face: FaceRecord }
interface AnchorEntry {
  cluster: FaceCluster
  centroid: number[]
  repFaceId: string
  activeFaceCount: number
  activeVideoCount: number
}

// Server-engine clusters only: the legacy browser-engine clusters are frozen
// history being replaced by the pipeline, and their raw euclidean numbers do
// not share a scale with these cosine thresholds.
function classifyFaceClusters(data: AppData, activeIds: Set<string>, facesByCluster: Map<string, FaceRecord[]>): { orphans: OrphanEntry[]; anchors: AnchorEntry[] } {
  const orphans: OrphanEntry[] = []
  const anchors: AnchorEntry[] = []
  for (const cluster of Object.values(data.faceClusters)) {
    if (!cluster || faceClusterEngine(data, cluster) !== FACE_ENGINE_ID) continue
    const members = (facesByCluster.get(cluster.id) ?? [])
      .filter(face => activeIds.has(face.videoId)
        && isValidFaceDescriptorForEngine(face.descriptor, FACE_ENGINE_ID))
    if (members.length === 0) continue
    const established = !AUTO_CLUSTER_NAME_RE.test(cluster.name) || cluster.anchored === true || members.length >= 2
    if (established) {
      anchors.push({
        cluster,
        centroid: computeFaceCentroid(members.map(face => face.descriptor)),
        repFaceId: members[0].id,
        activeFaceCount: members.length,
        activeVideoCount: new Set(members.map(face => face.videoId)).size,
      })
    } else {
      orphans.push({ cluster, face: members[0] })
    }
  }
  return { orphans, anchors }
}

// Independent evidence beyond similarity: the performer's name appears in the
// orphan video's filename. Same tokenizer as the name suggestions, so
// "Alice_Smith" and "AliceSmith" both validate; auto-generated target names
// ("Person 123") can never match because the tokenizer rejects digits.
function filenameCarriesName(videoName: string, targetName: string): boolean {
  const stem = path.basename(videoName, path.extname(videoName))
  const key = personNameKey(targetName)
  if (!key) return false
  return tokenizeNameCandidates(stem).some(token => personNameKey(token) === key)
}

async function buildOrphanCleanupReport(data: AppData): Promise<OrphanCleanupReport> {
  const activeIds = getActiveVideoIds(data)
  const videoNameById = new Map<string, string>()
  for (const scanPath of data.scanPaths) {
    for (const video of scanDirectory(scanPath, data.videoTags, data.videoMeta)) {
      videoNameById.set(video.id, video.name)
    }
  }
  const { orphans, anchors } = classifyFaceClusters(data, activeIds, facesByClusterIndex(data))
  const excludedPairs = getExcludedMergePairs()
  // One settings read for the whole report: the band each orphan lands in
  // follows the same anchored-join bar the analysis uses.
  const anchorJoinSimilarity = faceAnchorJoinSimilarity()

  const merges: OrphanCleanupCandidate[] = []
  const review: OrphanCleanupCandidate[] = []
  const unmatchedIds: string[] = []
  let unmatched = 0
  let mergeHigh = 0
  let mergeName = 0

  for (let index = 0; index < orphans.length; index++) {
    // Thousands of orphans against thousands of anchors is tens of millions
    // of 512-d dot products; yielding between batches keeps the server alive.
    if (index > 0 && index % 25 === 0) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    const orphan = orphans[index]
    const videoName = videoNameById.get(orphan.face.videoId) ?? ''
    // Anchors the user dismissed as "not the same person" are skipped before
    // the best match is chosen, so the second-best surfaces instead.
    let best: { anchor: AnchorEntry; similarity: number } | null = null
    for (const anchor of anchors) {
      const similarity = cosineSimilarity(orphan.face.descriptor, anchor.centroid)
      if (similarity < ORPHAN_NAME_SIMILARITY) continue
      if (excludedPairs.has(mergePairKey(orphan.cluster.id, anchor.cluster.id))) continue
      if (!best || similarity > best.similarity) best = { anchor, similarity }
    }
    if (!best) {
      unmatched++
      if (unmatchedIds.length < 2000) unmatchedIds.push(orphan.cluster.id)
      continue
    }
    const band: OrphanCleanupCandidate['band'] | null =
      best.similarity >= anchorJoinSimilarity ? 'high'
        : filenameCarriesName(videoName, best.anchor.cluster.name) ? 'name'
        : best.similarity >= FACE_MERGE_SUGGESTION_SIMILARITY ? 'review'
        : null
    if (!band) {
      unmatched++
      if (unmatchedIds.length < 2000) unmatchedIds.push(orphan.cluster.id)
      continue
    }
    const candidate: OrphanCleanupCandidate = {
      orphanId: orphan.cluster.id,
      orphanName: orphan.cluster.name,
      faceUrl: `/api/face-thumbs/${orphan.face.id}`,
      videoName,
      targetId: best.anchor.cluster.id,
      targetName: best.anchor.cluster.name,
      targetFaceUrl: `/api/face-thumbs/${best.anchor.repFaceId}`,
      targetFaceCount: best.anchor.activeFaceCount,
      targetVideoCount: best.anchor.activeVideoCount,
      similarity: Math.round(best.similarity * 1000) / 1000,
      band,
    }
    if (band === 'review') review.push(candidate)
    else {
      merges.push(candidate)
      if (band === 'high') mergeHigh++; else mergeName++
    }
  }

  const bySimilarity = (a: OrphanCleanupCandidate, b: OrphanCleanupCandidate) =>
    b.similarity - a.similarity || compareStableIds(a.orphanId, b.orphanId)
  merges.sort(bySimilarity)
  review.sort(bySimilarity)
  return {
    totals: { orphans: orphans.length, mergeHigh, mergeName, review: review.length, unmatched },
    merges: merges.slice(0, ORPHAN_MERGE_PAGE),
    review: review.slice(0, ORPHAN_REVIEW_PAGE),
    unmatchedIds,
  }
}

app.get('/api/faces/orphan-cleanup', async (_req, res) => {
  // Even a first request with no data file must not create records or directories.
  const data = loadData(true)
  try {
    res.json({ success: true, data: await buildOrphanCleanupReport(data) })
  } catch (err) {
    console.error('[orphan-cleanup] failed:', err)
    res.status(500).json({ success: false, error: 'Orphan cleanup analysis failed' })
  }
})

// Bulk-applies the high/name merge bands. Every pair is re-verified against
// the live library at apply time — the report may be minutes old and the
// pipeline keeps mutating clusters underneath it.
function mergeOrphanClusters(req: express.Request, res: express.Response, previewOnly: boolean): void {
  if (!guardDelete(req, res)) return
  const { pairs } = req.body ?? {}
  if (!Array.isArray(pairs) || pairs.length === 0 || pairs.length > 1000
    || !pairs.every((pair: unknown) => !!pair && typeof pair === 'object' && !Array.isArray(pair)
      && typeof (pair as { orphanId?: unknown }).orphanId === 'string'
      && typeof (pair as { targetId?: unknown }).targetId === 'string')) {
    res.status(400).json({ success: false, error: 'pairs must be a non-empty array of { orphanId, targetId } objects (max 1000)' })
    return
  }
  const data = loadData()
  const activeIds = getActiveVideoIds(data)
  const facesByCluster = facesByClusterIndex(data)
  const videoNameById = new Map<string, string>()
  for (const scanPath of data.scanPaths) {
    for (const video of scanDirectory(scanPath, data.videoTags, data.videoMeta)) {
      videoNameById.set(video.id, video.name)
    }
  }
  const { orphans, anchors } = classifyFaceClusters(data, activeIds, facesByCluster)
  const orphanById = new Map(orphans.map(entry => [entry.cluster.id, entry]))
  const anchorById = new Map(anchors.map(entry => [entry.cluster.id, entry]))
  const excludedPairs = getExcludedMergePairs()
  const anchorJoinSimilarity = faceAnchorJoinSimilarity()

  const draft = faceMergeDraft(data)
  const accepted: MergePair[] = []
  const targetMemberships = new Map<string, Set<string>>()
  const skipped: Array<{ orphanId: string; reason: string }> = []
  for (const pair of pairs as Array<{ orphanId: string; targetId: string }>) {
    const orphan = orphanById.get(pair.orphanId)
    const anchor = anchorById.get(pair.targetId)
    // Null checks also cover a repeated orphanId: an earlier iteration already
    // deleted that cluster from the live library.
    const source = orphan ? draft.faceClusters[pair.orphanId] : undefined
    const target = anchor ? draft.faceClusters[pair.targetId] : undefined
    if (!orphan || !anchor || !source || !target) {
      skipped.push({ orphanId: pair.orphanId, reason: 'not-an-orphan' })
      continue
    }
    if (excludedPairs.has(mergePairKey(pair.orphanId, pair.targetId))) {
      skipped.push({ orphanId: pair.orphanId, reason: 'excluded' })
      continue
    }
    const similarity = cosineSimilarity(orphan.face.descriptor, anchor.centroid)
    const qualifies = similarity >= anchorJoinSimilarity
      || (similarity >= ORPHAN_NAME_SIMILARITY
        && filenameCarriesName(videoNameById.get(orphan.face.videoId) ?? '', anchor.cluster.name))
    if (!qualifies) {
      skipped.push({ orphanId: pair.orphanId, reason: 'below-threshold' })
      continue
    }
    let membership = targetMemberships.get(target.id)
    if (!membership) {
      membership = new Set(target.faceIds)
      targetMemberships.set(target.id, membership)
    }
    for (const face of facesByCluster.get(source.id) ?? []) {
      draft.faces[face.id] = { ...face, clusterId: target.id }
      membership.add(face.id)
    }
    delete draft.faceClusters[source.id]
    accepted.push({ sourceId: source.id, targetId: target.id })
  }
  for (const [targetId, faceIds] of targetMemberships) {
    draft.faceClusters[targetId] = { ...data.faceClusters[targetId], faceIds: [...faceIds], anchored: true }
  }
  if (!confirmFaceMerge(req, res, previewOnly, data, draft, accepted, activeIds)) return
  res.json({ success: true, data: { merged: accepted.length, skipped } })
}
app.post('/api/faces/orphan-cleanup/merge', (req, res) => mergeOrphanClusters(req, res, false))
app.post('/api/faces/orphan-cleanup/merge/preview', (req, res) => mergeOrphanClusters(req, res, true))

// Deletes reviewed junk: unmatched orphans the user chose to remove. Every
// listed cluster is re-checked to still be a single-active-face auto-named
// orphan at apply time. Unlike cluster deletion this does NOT clear
// faceProcessed — the video stays analyzed, so the same fragment is not
// immediately re-detected; "Re-analyze all" remains the way back.
const ORPHAN_PURGE_SCOPE = 'face-orphan-purge'

function evaluateOrphanPurge(data: AppData, clusterIds: string[]) {
  const activeIds = getActiveVideoIds(data)
  const facesByCluster = facesByClusterIndex(data)
  const accepted: string[] = []
  const skipped: Array<{ clusterId: string; reason: string }> = []
  let faces = 0
  for (const clusterId of [...new Set(clusterIds)]) {
    const cluster = data.faceClusters[clusterId]
    const activeMembers = (facesByCluster.get(clusterId) ?? [])
      .filter(face => activeIds.has(face.videoId)
        && isValidFaceDescriptorForEngine(face.descriptor, FACE_ENGINE_ID))
    if (!cluster || !AUTO_CLUSTER_NAME_RE.test(cluster.name) || cluster.anchored === true
      || activeMembers.length >= 2) {
      skipped.push({ clusterId, reason: 'not-an-orphan' })
      continue
    }
    accepted.push(clusterId)
    faces += (facesByCluster.get(clusterId) ?? []).length
  }
  return { accepted, skipped, faces }
}

function orphanPurgeScope(clusterIds: string[], evaluation: { accepted: string[]; faces: number }) {
  return { ids: [...new Set(clusterIds)].sort(), clusters: evaluation.accepted.length, faces: evaluation.faces }
}

function readClusterIds(req: express.Request, res: express.Response): string[] | null {
  const { clusterIds } = req.body ?? {}
  if (!Array.isArray(clusterIds) || clusterIds.length === 0 || clusterIds.length > 2000
    || !clusterIds.every((id: unknown) => typeof id === 'string')) {
    res.status(400).json({ success: false, error: 'clusterIds must be a non-empty array of cluster ids (max 2000)' })
    return null
  }
  return clusterIds as string[]
}

app.post('/api/faces/orphan-cleanup/purge/preview', (req, res) => {
  if (!guardDelete(req, res)) return
  const clusterIds = readClusterIds(req, res)
  if (!clusterIds) return
  const data = loadData(true)
  const evaluation = evaluateOrphanPurge(data, clusterIds)
  const scope = orphanPurgeScope(clusterIds, evaluation)
  res.json({ success: true, data: { ...scope, skipped: evaluation.skipped, previewToken: previewToken(ORPHAN_PURGE_SCOPE, scope) } })
})

app.post('/api/faces/orphan-cleanup/purge', (req, res) => {
  if (!guardDelete(req, res)) return
  const clusterIds = readClusterIds(req, res)
  if (!clusterIds) return
  const data = loadData()
  const scope = orphanPurgeScope(clusterIds, evaluateOrphanPurge(data, clusterIds))
  if (!verifyPreviewToken(ORPHAN_PURGE_SCOPE, scope, req.body?.previewToken)) {
    res.status(409).json({
      success: false,
      error: `This cleanup removes ${scope.faces} face(s) in ${scope.clusters} group(s) and cannot be undone. Reload the orphan list and confirm again.`,
    })
    return
  }
  const removedFaceIds: string[] = []
  const removedClusterIds: string[] = []
  const skipped: Array<{ clusterId: string; reason: string }> = []
  const facesByCluster = facesByClusterIndex(data)
  const activeIds = getActiveVideoIds(data)
  // Decide first, mutate second: the old loop deleted faces from memory and
  // unlinked thumbnails as it walked, so a later unlink failure (EPERM on a
  // Windows thumbnail that is still open) answered 500 after the first
  // clusters had already vanished from memory without ever reaching disk.
  const accepted: Array<{ clusterId: string; faceIds: string[] }> = []
  for (const clusterId of [...new Set(clusterIds)]) {
    const cluster = data.faceClusters[clusterId]
    const activeMembers = (facesByCluster.get(clusterId) ?? [])
      .filter(face => activeIds.has(face.videoId)
        && isValidFaceDescriptorForEngine(face.descriptor, FACE_ENGINE_ID))
    if (!cluster || !AUTO_CLUSTER_NAME_RE.test(cluster.name) || cluster.anchored === true
      || activeMembers.length >= 2) {
      skipped.push({ clusterId, reason: 'not-an-orphan' })
      continue
    }
    accepted.push({ clusterId, faceIds: (facesByCluster.get(clusterId) ?? []).map(face => face.id) })
  }
  if (accepted.length > 0) {
    // One transaction for the whole purge; a failure rolls every cluster back
    // and the memory is reloaded so it cannot keep the half-applied state.
    try {
      withDbTransaction(() => {
        for (const entry of accepted) {
          for (const faceId of entry.faceIds) delete data.faces[faceId]
          delete data.faceClusters[entry.clusterId]
          removedFaceIds.push(...entry.faceIds)
          removedClusterIds.push(entry.clusterId)
        }
        persistFaces(removedFaceIds, removedClusterIds, [])
      })
    } catch (err) {
      reloadData()
      res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Orphan cleanup failed' })
      return
    }
    // Thumbnails are derived cache: delete them only after the database says
    // the faces are gone, and never let a locked file fail the request.
    for (const faceId of removedFaceIds) {
      try { fs.rmSync(getFaceThumbPath(faceId), { force: true }) } catch { /* leftover cache file */ }
    }
  }
  res.json({ success: true, data: { purged: removedClusterIds.length, skipped } })
})

