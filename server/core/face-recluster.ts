import { getSettingValue, loadData, persistFaces } from './data'
import { FACE_ENGINE_ID } from './face-engine'
import { faceReclusterSimilarity } from './face-settings'
import type { AppData } from './types'

// --- Whole-library re-cluster ---
//
// The detection-time auto-join (>= FACE_JOIN_SIMILARITY of one detection vs a
// centroid) misses every borderline case: two fragments of the same person
// founded in different videos never see each other, so the library slowly
// accumulates near-duplicate clusters. This module merges them after the fact
// with average linkage, which for this data is exact and cheap: insightface
// descriptors are unit vectors and cluster centroids are their arithmetic
// means, so dot(centroidA, centroidB) IS the mean cross-face similarity, and a
// weighted-centroid merge keeps that property through the whole run.

// Bar for automatic merges. The default (0.42) sits between the anchored
// auto-join floor (0.45) and the merge-suggestion floor (0.36); average linkage
// over entire clusters is more robust than one detection vs a centroid, so it
// can safely work lower than the auto-join bar. The value is user-tunable in
// the settings panel (see face-settings.ts).

// Same storage and key format as the merge-suggestion exclusions in
// routes/people.ts — a pair the user dismissed as "not the same person" must
// never be auto-merged either.
export const FACE_MERGE_EXCLUSIONS_KEY = 'faceMergeExclusions'

// Auto-generated names look like "Person 4313"; anything else was chosen by
// the user and anchors the cluster: it may absorb others but never dissolves
// into a different named cluster.

// Default album name for a newly created cluster. Using the cluster count
// (`Person ${count + 1}`) reused numbers after a merge or delete, so a new
// person could inherit the default name of an album that still existed under
// that number. The highest existing number + 1 keeps default names unique for
// the lifetime of the library.
export function nextPersonName(clusters: Record<string, { name: string }>): string {
  let highest = 0
  for (const cluster of Object.values(clusters)) {
    const match = /^Person (\d+)$/.exec(cluster.name)
    if (match) highest = Math.max(highest, Number(match[1]))
  }
  return `Person ${highest + 1}`
}
export function isUserNamedCluster(name: string): boolean {
  return !/^Person \d+$/.test(name)
}

export interface ClusterInput {
  id: string
  name: string
  centroid: number[]
  weight: number
  // An anchored cluster (user-confirmed identity) is as protected as a named
  // one: it absorbs fragments but never dissolves into another cluster.
  anchored?: boolean
}

export interface ClusterMerge {
  sourceId: string
  targetId: string
}

interface Node {
  id: string
  named: boolean
  centroid: Float32Array
  weight: number
  version: number
  live: boolean
}
// Max-heap over candidate pairs, ordered by similarity.
interface PairEntry { sim: number; a: Node; b: Node; va: number; vb: number }

class PairHeap {
  private items: PairEntry[] = []

  get size(): number { return this.items.length }

  push(entry: PairEntry): void {
    const items = this.items
    items.push(entry)
    let i = items.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (items[parent].sim >= items[i].sim) break
      ;[items[parent], items[i]] = [items[i], items[parent]]
      i = parent
    }
  }

  pop(): PairEntry | undefined {
    const items = this.items
    if (items.length === 0) return undefined
    const top = items[0]
    const last = items.pop()!
    if (items.length > 0) {
      items[0] = last
      let i = 0
      for (;;) {
        const left = 2 * i + 1
        const right = left + 1
        let best = i
        if (left < items.length && items[left].sim > items[best].sim) best = left
        if (right < items.length && items[right].sim > items[best].sim) best = right
        if (best === i) break
        ;[items[best], items[i]] = [items[i], items[best]]
        i = best
      }
    }
    return top
  }
}

function pairKey(a: string, b: string): string {
  return a <= b ? `${a}|${b}` : `${b}|${a}`
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve))

// Greedy average linkage: always merge the most similar allowed pair. Chains
// cannot run away — after every merge the absorbed cluster's weight pulls the
// combined centroid toward the consensus, so a bridge of weakly-similar
// fragments scores below the bar even though consecutive pairs would not.
export async function planClusterMerges(
  items: ClusterInput[],
  options: { threshold: number; excludedPairs?: ReadonlySet<string>; signal?: { aborted: boolean } },
): Promise<ClusterMerge[]> {
  const { threshold, excludedPairs, signal } = options
  const excluded = excludedPairs ?? new Set<string>()
  const nodes = new Map<string, Node>()
  for (const item of items) {
    if (!Array.isArray(item.centroid) || item.centroid.length === 0) continue
    if (!(item.weight > 0)) continue
    nodes.set(item.id, {
      id: item.id,
      named: isUserNamedCluster(item.name) || item.anchored === true,
      centroid: Float32Array.from(item.centroid),
      weight: item.weight,
      version: 0,
      live: true,
    })
  }
  const list = [...nodes.values()]

  const heap = new PairHeap()
  let scanned = 0
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j]
      if (a.named && b.named) continue
      const sim = dot(a.centroid, b.centroid)
      if (sim >= threshold) heap.push({ sim, a, b, va: a.version, vb: b.version })
    }
    if (++scanned % 500 === 0) {
      await yieldToEventLoop()
      if (signal?.aborted) return []
    }
  }

  // source id -> the cluster it dissolved into at merge time; chains are
  // resolved after the loop.
  const absorbedInto = new Map<string, string>()
  for (;;) {
    const entry = heap.pop()
    if (!entry) break
    const { a, b } = entry
    if (!a.live || !b.live) continue
    if (a.version !== entry.va || b.version !== entry.vb) {
      // Stale snapshot: re-evaluate against the current centroids; a merge
      // with anything else shifted one of the two sides.
      if (!(a.named && b.named) && !excluded.has(pairKey(a.id, b.id))) {
        const sim = dot(a.centroid, b.centroid)
        if (sim >= threshold) heap.push({ sim, a, b, va: a.version, vb: b.version })
      }
      continue
    }
    if (excluded.has(pairKey(a.id, b.id))) continue

    // The named side (or, between equals, the heavier side) survives and keeps
    // its name; the other side dissolves into it.
    let target = a
    let source = b
    if (source.named && !target.named) [target, source] = [source, target]
    else if (!source.named && !target.named
      && (source.weight > target.weight
        || (source.weight === target.weight && source.id < target.id))) {
      [target, source] = [source, target]
    }
    const total = target.weight + source.weight
    for (let i = 0; i < target.centroid.length; i++) {
      target.centroid[i] = (target.centroid[i] * target.weight + source.centroid[i] * source.weight) / total
    }
    target.weight = total
    target.version++
    source.live = false
    absorbedInto.set(source.id, target.id)

    for (const other of list) {
      if (!other.live || other === target) continue
      if (target.named && other.named) continue
      const sim = dot(target.centroid, other.centroid)
      if (sim >= threshold) heap.push({ sim, a: target, b: other, va: target.version, vb: other.version })
    }
    await yieldToEventLoop()
    if (signal?.aborted) break
  }

  // Flatten chains: if the surviving cluster itself merged away later, every
  // face must land in that cluster's final home.
  const resolved = new Map<string, string>()
  for (const [sourceId] of absorbedInto) {
    let home = absorbedInto.get(sourceId)!
    while (absorbedInto.has(home)) home = absorbedInto.get(home)!
    resolved.set(sourceId, home)
  }
  return [...resolved].map(([sourceId, targetId]) => ({ sourceId, targetId }))
}

export interface ReclusterResult {
  mergedCount: number
  touchedFaceIds: Set<string>
  touchedClusterIds: Set<string>
}

// Plans and applies a whole-library re-cluster against the shared in-memory
// data. Persisting is the caller's job (persistFaces with the returned sets),
// because the script and the request path differ in what happens afterwards.
export async function reclusterFaceClusters(
  data: AppData,
  options: { threshold?: number; signal?: { aborted: boolean } } = {},
): Promise<ReclusterResult> {
  const threshold = options.threshold ?? faceReclusterSimilarity()
  const excludedPairs = new Set(
    (Array.isArray(getSettingValue<unknown>(FACE_MERGE_EXCLUSIONS_KEY, []))
      ? getSettingValue<string[]>(FACE_MERGE_EXCLUSIONS_KEY, [])
      : []
    ).filter((key): key is string => typeof key === 'string'))
  const items: ClusterInput[] = []
  for (const cluster of Object.values(data.faceClusters)) {
    if (!cluster || cluster.centroid.length !== 512) continue
    let weight = 0
    for (const faceId of cluster.faceIds) {
      const face = data.faces[faceId]
      if (face && Array.isArray(face.descriptor) && face.descriptor.length === 512) weight++
    }
    if (weight === 0) continue
    items.push({ id: cluster.id, name: cluster.name, centroid: cluster.centroid, weight, anchored: cluster.anchored === true })
  }

  const merges = await planClusterMerges(items, { threshold, excludedPairs, signal: options.signal })

  const touchedFaceIds = new Set<string>()
  const touchedClusterIds = new Set<string>()
  let applied = 0
  for (const { sourceId, targetId } of merges) {
    const source = data.faceClusters[sourceId]
    const target = data.faceClusters[targetId]
    // The library may have changed under a long plan (re-analysis purges
    // clusters, videos get deleted); applying to a dead id would resurrect it.
    if (!source || !target) continue
    for (const faceId of source.faceIds) {
      const face = data.faces[faceId]
      if (!face) continue
      face.clusterId = targetId
      target.faceIds.push(faceId)
      touchedFaceIds.add(faceId)
    }
    delete data.faceClusters[sourceId]
    touchedClusterIds.add(sourceId)
    touchedClusterIds.add(targetId)
    applied++
  }

  // Recompute merged centroids from their exact faces so the dot-product =
  // average-linkage property survives for the next run. Only engines this
  // module merged in stay 512-d.
  for (const clusterId of touchedClusterIds) {
    const cluster = data.faceClusters[clusterId]
    if (!cluster) continue
    const descriptors = cluster.faceIds
      .map(faceId => data.faces[faceId]?.descriptor)
      .filter((descriptor): descriptor is number[] => Array.isArray(descriptor) && descriptor.length === 512)
    if (descriptors.length === 0) continue
    const centroid = descriptors[0].map((_, i) =>
      descriptors.reduce((sum, descriptor) => sum + descriptor[i] / descriptors.length, 0))
    cluster.centroid = centroid
  }

  return { mergedCount: applied, touchedFaceIds, touchedClusterIds }
}

// Engine id marker for tests and callers that want to assert scope.
export const RECLUSTER_ENGINE = FACE_ENGINE_ID

// One whole-library re-cluster at a time. The periodic pipeline pass and the
// manual settings button used to run independent plans against the same
// in-memory clusters; each applied merges the other had not seen, and the
// second persist could resurrect a cluster the first had just dissolved.
let activeRecluster: Promise<ReclusterResult> | null = null

// The manual trigger acknowledges the kick-off immediately (the run can take
// seconds), so its outcome has to be observable somewhere: this snapshot is
// served by the engine status endpoint and keeps a failure from vanishing into
// a console log.
export interface ReclusterStatus {
  running: boolean
  lastStartedAt: number | null
  lastFinishedAt: number | null
  lastError: string | null
  mergedCount: number | null
}

const reclusterStatus: ReclusterStatus = {
  running: false,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastError: null,
  mergedCount: null,
}

export function getReclusterStatus(): ReclusterStatus { return { ...reclusterStatus } }

export function isReclusterInFlight(): boolean { return activeRecluster !== null }

// Shared entry point: a call while a run is active joins it instead of
// planning a second pass over the same data.
export function runRecluster(threshold = faceReclusterSimilarity()): Promise<ReclusterResult> {
  if (activeRecluster) return activeRecluster
  reclusterStatus.running = true
  reclusterStatus.lastStartedAt = Date.now()
  const work = (async () => {
    const result = await reclusterFaceClusters(loadData(), { threshold })
    if (result.touchedFaceIds.size > 0 || result.touchedClusterIds.size > 0) {
      persistFaces(result.touchedFaceIds, result.touchedClusterIds, [])
    }
    return result
  })().then(result => {
    reclusterStatus.mergedCount = result.mergedCount
    reclusterStatus.lastError = null
    return result
  }, (err: unknown) => {
    reclusterStatus.lastError = err instanceof Error ? err.message : String(err)
    throw err
  }).finally(() => {
    reclusterStatus.running = false
    reclusterStatus.lastFinishedAt = Date.now()
    if (activeRecluster === work) activeRecluster = null
  })
  activeRecluster = work
  return work
}

// Convenience wrapper for the periodic pipeline pass: plan, apply, persist.
export function reclusterAndPersist(threshold = faceReclusterSimilarity()): Promise<ReclusterResult> {
  return runRecluster(threshold)
}
