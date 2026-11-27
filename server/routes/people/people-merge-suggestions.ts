import type { AppData, FaceRecord } from '../../core/types'
import { loadData } from '../../core/data'
import { getActiveVideoIds } from '../../core/scan'
import { isValidFaceDescriptorForEngine } from '../../core/face-engine'
import { getFaceVersion } from '../../core/library-version'
// Cross-module wiring (symbols moved with their owning state).
import { FACE_PAGE_DEFAULT, FaceMergePerson, FaceMergeSuggestion, compareStableIds, computeFaceCentroid, engineOfDescriptor, faceClusterEngine, getActiveFaceClusters, getExcludedMergePairs, meanNearestFaceDistance, mergePairKey, mergeSuggestionThreshold, selectRepresentativeFaces } from '../people'


// --- Merge suggestions ---
// The pairwise scan is quadratic in the active cluster count — at a
// fragmented ~8k clusters it is tens of millions of pair evaluations, each a
// handful of 512-d distances. Run synchronously inside an Express handler it
// blocked the whole event loop: one GET froze every API on the server
// (browser, LAN devices, DLNA) for minutes. The scan now runs in
// setImmediate-sliced chunks inside a single-flight background job, memoized
// against the face-data version, and the handler always answers immediately:
// the fresh memo, the stale memo with computing:true, or an empty computing
// response for a first-ever request. Libraries small enough to stay under the
// pair budget keep the old synchronous contract (tests, fresh installs,
// well-merged libraries).

export interface MergeScanCluster {
  person: FaceMergePerson
  faces: FaceRecord[]
  representatives: FaceRecord[]
  engine: string
}

export function buildMergeScanClusters(data: AppData, activeVideoIds: Set<string>): MergeScanCluster[] {
  return getActiveFaceClusters(data, activeVideoIds, false)
    .sort((a, b) => compareStableIds(a.id, b.id))
    .flatMap(cluster => {
      const engine = faceClusterEngine(data, cluster)
      const faces = [...new Set(cluster.faceIds)]
        .map(id => data.faces[id])
        .filter(face => face
          && engineOfDescriptor(face.descriptor, face.engine) === engine
          && isValidFaceDescriptorForEngine(face.descriptor, engine))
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
      return [{ person, faces, representatives, engine }]
    })
}

export function pairSuggestionDistance(left: MergeScanCluster, right: MergeScanCluster): number | null {
  if (left.person.id === right.person.id) return null
  // Different engines live in different vector spaces; their numbers cannot
  // be compared, so such pairs are never suggested.
  if (left.engine !== right.engine) return null
  // Each representative is compared with all valid active faces opposite it.
  const threshold = mergeSuggestionThreshold(left.engine)
  const distance = Math.max(
    meanNearestFaceDistance(left.representatives, right.faces, left.engine),
    meanNearestFaceDistance(right.representatives, left.faces, left.engine)
  )
  return Number.isFinite(distance) && distance <= threshold ? distance : null
}

export function sortSuggestions(suggestions: FaceMergeSuggestion[]): FaceMergeSuggestion[] {
  return suggestions.sort((a, b) => a.distance - b.distance
    || compareStableIds(a.left.id, b.left.id)
    || compareStableIds(a.right.id, b.right.id))
}

// ~200k pairs is a few milliseconds of JS; anything larger goes chunked.
export const MERGE_SUGGESTIONS_SYNC_PAIR_BUDGET = 200_000
// One chunk of pair scanning per event-loop turn: a few ms of work each keeps
// request handling responsive while a multi-minute scan grinds in the
// background.
export const MERGE_SUGGESTIONS_SLICE_MS = 8

export function scanMergeSuggestionsSync(clusters: MergeScanCluster[], excludedPairs: ReadonlySet<string>): FaceMergeSuggestion[] {
  const suggestions: FaceMergeSuggestion[] = []
  for (let i = 0; i < clusters.length; i++) {
    const left = clusters[i]
    for (let j = i + 1; j < clusters.length; j++) {
      const right = clusters[j]
      if (excludedPairs.has(mergePairKey(left.person.id, right.person.id))) continue
      const distance = pairSuggestionDistance(left, right)
      if (distance !== null) suggestions.push({ left: left.person, right: right.person, distance })
    }
  }
  return sortSuggestions(suggestions)
}

export async function scanMergeSuggestionsChunked(clusters: MergeScanCluster[], excludedPairs: ReadonlySet<string>): Promise<FaceMergeSuggestion[]> {
  const suggestions: FaceMergeSuggestion[] = []
  let sliceStart = Date.now()
  for (let i = 0; i < clusters.length; i++) {
    const left = clusters[i]
    for (let j = i + 1; j < clusters.length; j++) {
      const right = clusters[j]
      if (excludedPairs.has(mergePairKey(left.person.id, right.person.id))) continue
      const distance = pairSuggestionDistance(left, right)
      if (distance !== null) suggestions.push({ left: left.person, right: right.person, distance })
    }
    if (Date.now() - sliceStart >= MERGE_SUGGESTIONS_SLICE_MS) {
      await new Promise(resolve => setImmediate(resolve))
      sliceStart = Date.now()
    }
  }
  return sortSuggestions(suggestions)
}

// Memoized against the face-data version (bumped by every face persist and by
// exclusion writes); one flight at a time, so polling clients can never stack
// scans on top of each other.
export interface MergeSuggestionsMemo { key: string; suggestions: FaceMergeSuggestion[] }
export let mergeSuggestionsMemo: MergeSuggestionsMemo | null = null
export let mergeSuggestionsJob: Promise<void> | null = null
export let mergeSuggestionsComputations = 0

// Test seam: the memo is transparent by design, so hit behavior is observed
// through how often the scan actually ran.
export function __mergeSuggestionsTest(): { computations: () => number } {
  return { computations: () => mergeSuggestionsComputations }
}

export function serveFaceMergeSuggestions(offset: number, limit: number = FACE_PAGE_DEFAULT): { suggestions: FaceMergeSuggestion[]; total: number; offset: number; computing: boolean } {
  const data = loadData(true)
  const excludedPairs = getExcludedMergePairs()
  // getActiveVideoIds walks the scan folders — the liveness signal the old
  // per-request recompute got for free: a file deleted (or a folder removed)
  // without any persist must retire the cached pairs, so the walk's result
  // is folded into the memo key. The walk is tens of milliseconds; the
  // distance scan it guards is orders of magnitude more expensive. The face
  // version plus the row counts catch every persist and bulk replaces
  // (import, backup restore) that bypass persistFaces.
  const activeIds = getActiveVideoIds(data)
  const key = [
    getFaceVersion(),
    [...activeIds].sort().join(','),
    Object.keys(data.faceClusters).length,
    Object.keys(data.faces).length,
  ].join('|')
  let fresh = mergeSuggestionsMemo?.key === key
  if (!fresh && !mergeSuggestionsJob) {
    const clusters = buildMergeScanClusters(data, activeIds)
    const pairCount = clusters.length * (clusters.length - 1) / 2
    if (pairCount <= MERGE_SUGGESTIONS_SYNC_PAIR_BUDGET) {
      mergeSuggestionsMemo = { key, suggestions: scanMergeSuggestionsSync(clusters, excludedPairs) }
      mergeSuggestionsComputations++
      fresh = true
    } else {
      // Inputs are snapshotted up front: a pipeline persist mid-scan must not
      // corrupt the run. The finished list caches under the starting key, so
      // the next request after any face change recomputes instead of serving
      // silently outdated pairs.
      mergeSuggestionsJob = (async () => {
        try {
          const suggestions = await scanMergeSuggestionsChunked(clusters, excludedPairs)
          mergeSuggestionsMemo = { key, suggestions }
          mergeSuggestionsComputations++
        } finally {
          mergeSuggestionsJob = null
        }
      })()
      mergeSuggestionsJob.catch(err => console.error('[face-merge-suggestions] scan failed:', err))
    }
  }
  const memo = mergeSuggestionsMemo
  const all = memo?.suggestions ?? []
  return {
    // Paged: the closest page first, and pairs the user dismissed as "not the
    // same person" are gone for good instead of re-occupying the top slots.
    suggestions: all.slice(offset, offset + limit).map(suggestion => ({
      ...suggestion,
      distance: Math.round(suggestion.distance * 1000) / 1000,
    })),
    total: all.length,
    offset,
    computing: !fresh && mergeSuggestionsJob !== null,
  }
}

