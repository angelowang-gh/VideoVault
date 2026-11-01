import { createHash, randomUUID } from 'node:crypto'
import type { AppData, FaceCluster, FaceRecord, VideoMeta } from './types'
import { defaultMeta, execSql, getState, persistFaceMergeState, selectSql } from './data'

export interface MergePair { sourceId: string; targetId: string }

interface PreviewPerson {
  id: string
  name: string
  faceUrl: string
  faceCount: number
  videoCount: number
  loadedFaceCount: number
  loadedVideoCount: number
}

export interface FaceMergePreview {
  token: string
  merges: Array<{
    source: PreviewPerson
    target: PreviewPerson
    combinedFaceCount: number
    combinedVideoCount: number
  }>
  personUpdates: number
}

interface PersonChange {
  videoId: string
  before: { present: boolean; person: string }
  after: { present: boolean; person: string }
  afterOtherHash: string
}

interface MergeRecord {
  version: 1
  merges: FaceMergePreview['merges']
  personUpdates: number
  clusters: Record<string, FaceCluster | null>
  ownership: Record<string, string>
  faceIds: string[]
  videoIds: string[]
  people: PersonChange[]
  registry: { before: string[]; after: string[] } | null
  postHash: string
}

interface HistoryRow { id: string; created_at: number; undone_at: number | null; data: string }

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    return Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]]))
  }) ?? 'null'
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }
function unique(ids: Iterable<string>): string[] { return [...new Set(ids)].sort() }
function fail(status: number, message: string): never { throw Object.assign(new Error(message), { status }) }

function changedKeys<T>(before: Record<string, T>, after: Record<string, T>): string[] {
  return unique([...Object.keys(before), ...Object.keys(after)]).filter(id => before[id] !== after[id])
}

function personState(data: AppData, id: string): PersonChange['before'] {
  return { present: !!data.videoMeta[id], person: data.videoMeta[id]?.person ?? '' }
}

function otherMeta(meta: VideoMeta | undefined): Omit<VideoMeta, 'person'> | null {
  if (!meta) return null
  const { person: _person, ...other } = meta
  return other
}

function relevantFaces(data: AppData, clusterIds: string[], savedIds: string[] = []): string[] {
  const ids = new Set(savedIds)
  const clusters = new Set(clusterIds)
  for (const id of clusterIds) {
    for (const faceId of data.faceClusters[id]?.faceIds ?? []) ids.add(faceId)
  }
  // Actual ownership matters even when a cluster's faceIds list is incomplete.
  for (const face of Object.values(data.faces)) {
    if (clusters.has(face.clusterId)) ids.add(face.id)
  }
  return unique(ids)
}

function fingerprint(data: AppData, clusterIds: string[], faceIds: string[], videoIds: string[], registry: boolean): string {
  return hash({
    clusters: clusterIds.map(id => [id, data.faceClusters[id] ?? null]),
    faces: relevantFaces(data, clusterIds, faceIds).map(id => [id, data.faces[id] ?? null]),
    people: videoIds.map(id => [id, personState(data, id)]),
    registry: registry ? data.persons : null,
  })
}

function loadedScope(data: AppData, videoIds: string[], activeIds: Set<string>): unknown {
  return { scanPaths: unique(data.scanPaths), activeIds: videoIds.filter(id => activeIds.has(id)) }
}

function previewMerges(before: AppData, pairs: MergePair[], activeIds: Set<string>): FaceMergePreview['merges'] {
  const members = new Map<string, FaceRecord[]>()
  for (const pair of pairs) {
    members.set(pair.sourceId, [])
    members.set(pair.targetId, [])
  }
  for (const id of Object.keys(before.faces).sort()) {
    const face = before.faces[id]
    members.get(face.clusterId)?.push(face)
  }
  const person = (id: string): PreviewPerson => {
    const faces = members.get(id) ?? []
    const loaded = faces.filter(face => activeIds.has(face.videoId))
    const thumb = loaded[0] ?? faces[0]
    return {
      id, name: before.faceClusters[id].name,
      faceUrl: thumb ? '/api/face-thumbs/' + encodeURIComponent(thumb.id) : '',
      faceCount: faces.length, videoCount: new Set(faces.map(face => face.videoId)).size,
      loadedFaceCount: loaded.length, loadedVideoCount: new Set(loaded.map(face => face.videoId)).size,
    }
  }
  return pairs.map(({ sourceId, targetId }) => {
    const source = person(sourceId)
    const target = person(targetId)
    return {
      source, target, combinedFaceCount: source.faceCount + target.faceCount,
      combinedVideoCount: new Set([...(members.get(sourceId) ?? []), ...(members.get(targetId) ?? [])]
        .map(face => face.videoId)).size,
    }
  })
}

export function prepareFaceMerge(
  before: AppData, after: AppData, pairs: MergePair[], activeIds: Set<string>, personVideoIds: string[] = [],
): { preview: FaceMergePreview; commit: () => void } {
  const requestedPairs = pairs.map(({ sourceId, targetId }) => ({ sourceId, targetId }))
  const sources = new Set<string>()
  for (const { sourceId, targetId } of requestedPairs) {
    if (!before.faceClusters[sourceId] || !before.faceClusters[targetId]) fail(404, 'Person not found')
    if (sourceId === targetId || sources.has(sourceId) || after.faceClusters[sourceId]) {
      fail(400, 'Invalid face merge plan')
    }
    sources.add(sourceId)
  }
  const faceIds = changedKeys(before.faces, after.faces)
  for (const id of faceIds) {
    const previous = before.faces[id]
    const next = after.faces[id]
    if (!previous || !next || !after.faceClusters[next.clusterId] ||
      hash({ ...previous, clusterId: '' }) !== hash({ ...next, clusterId: '' })) {
      fail(400, 'Face merges may only change face ownership')
    }
  }
  const clusterIds = unique([
    ...changedKeys(before.faceClusters, after.faceClusters),
    ...requestedPairs.flatMap(pair => [pair.sourceId, pair.targetId]),
    ...faceIds.flatMap(id => [before.faces[id].clusterId, after.faces[id].clusterId]),
  ])
  const scopedFaceIds = unique([
    ...relevantFaces(before, clusterIds, faceIds), ...relevantFaces(after, clusterIds, faceIds),
  ])
  const metaIds = changedKeys(before.videoMeta, after.videoMeta)
  for (const id of metaIds) {
    if (!after.videoMeta[id] || (before.videoMeta[id] &&
      hash(otherMeta(before.videoMeta[id])) !== hash(otherMeta(after.videoMeta[id])))) {
      fail(400, 'Face merges may only change person metadata')
    }
  }
  const videoIds = unique([...personVideoIds, ...metaIds])
  const people: PersonChange[] = videoIds.filter(id => hash(personState(before, id)) !== hash(personState(after, id)))
    .map(videoId => ({
      videoId, before: personState(before, videoId), after: personState(after, videoId),
      afterOtherHash: hash(otherMeta(after.videoMeta[videoId])),
    }))
  const registry = hash(before.persons) === hash(after.persons) ? null : { before: clone(before.persons), after: clone(after.persons) }
  const scopedVideoIds = unique([
    ...videoIds,
    ...scopedFaceIds.flatMap(id => [before.faces[id]?.videoId, after.faces[id]?.videoId].filter((id): id is string => !!id)),
  ])
  const beforeHash = fingerprint(before, clusterIds, scopedFaceIds, videoIds, !!registry)
  const scopeHash = hash(loadedScope(before, scopedVideoIds, activeIds))
  const preview: FaceMergePreview = {
    token: hash({
      version: 1, before: beforeHash, after: fingerprint(after, clusterIds, scopedFaceIds, videoIds, !!registry),
      pairs: requestedPairs, scope: scopeHash,
    }),
    merges: previewMerges(before, requestedPairs, activeIds),
    personUpdates: people.filter(change => change.before.person !== change.after.person).length,
  }
  const clusters = Object.fromEntries(clusterIds.map(id => [id, clone(before.faceClusters[id] ?? null)]))
  const ownership = Object.fromEntries(faceIds.filter(id => before.faces[id].clusterId !== after.faces[id].clusterId)
    .map(id => [id, before.faces[id].clusterId]))
  const plannedFaces = Object.fromEntries(faceIds.map(id => [id, clone(after.faces[id])]))
  const plannedClusters = Object.fromEntries(clusterIds.map(id => [id, clone(after.faceClusters[id] ?? null)]))
  const plannedMeta = Object.fromEntries(metaIds.map(id => [id, clone(after.videoMeta[id])]))
  const merges = clone(preview.merges)
  const personUpdates = preview.personUpdates
  let committed = false
  return {
    preview,
    commit: () => {
      if (committed) fail(409, 'This face merge plan has already been committed')
      const current = getState()
      if (fingerprint(current, clusterIds, scopedFaceIds, videoIds, !!registry) !== beforeHash ||
        hash(loadedScope(current, scopedVideoIds, activeIds)) !== scopeHash) {
        fail(409, 'The merge preview is stale; preview the changes again')
      }
      const next: AppData = {
        ...current, faces: { ...current.faces, ...plannedFaces }, faceClusters: { ...current.faceClusters },
        videoMeta: { ...current.videoMeta }, persons: registry ? clone(registry.after) : current.persons,
      }
      for (const id of clusterIds) {
        const cluster = plannedClusters[id]
        if (cluster) next.faceClusters[id] = clone(cluster)
        else delete next.faceClusters[id]
      }
      for (const id of metaIds) {
        next.videoMeta[id] = { ...plannedMeta[id], ...current.videoMeta[id], person: plannedMeta[id].person }
      }
      const record: MergeRecord = {
        version: 1, merges, personUpdates, clusters, ownership, faceIds: scopedFaceIds, videoIds: scopedVideoIds, people, registry,
        postHash: fingerprint(next, clusterIds, scopedFaceIds, people.map(change => change.videoId), !!registry),
      }
      persistFaceMergeState(next, faceIds, clusterIds, metaIds, !!registry, () => {
        if (requestedPairs.length) {
          execSql('INSERT INTO face_merge_history (id, created_at, undone_at, data) VALUES (?, ?, NULL, ?)',
            randomUUID(), Date.now(), JSON.stringify(record))
        }
      })
      committed = true
    },
  }
}

function readRecord(row: HistoryRow): MergeRecord | null {
  try {
    const record = JSON.parse(row.data) as MergeRecord
    if (record.version !== 1 || !Array.isArray(record.merges) || !Array.isArray(record.people) ||
      !Array.isArray(record.faceIds) || !record.clusters || !record.ownership || typeof record.postHash !== 'string') return null
    return record
  } catch { return null }
}

function conflictFor(data: AppData, record: MergeRecord | null): string | null {
  if (!record) return 'This merge history record is unavailable or incompatible'
  try {
    return fingerprint(data, Object.keys(record.clusters).sort(), record.faceIds,
      record.people.map(change => change.videoId), !!record.registry) === record.postHash
      ? null : 'Affected faces, people, or person labels have changed since this merge'
  } catch { return 'This merge history record is unavailable or incompatible' }
}

export function listFaceMergeHistory(offset = 0, limit = 20): {
  records: Array<{
    id: string; createdAt: number; undoneAt: number | null; merges: FaceMergePreview['merges']
    personUpdates: number; canUndo: boolean; conflict: string | null
  }>
  hasMore: boolean
} {
  const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
  // One extra row proves "there is another page" without a second COUNT query.
  const pageSize = Number.isSafeInteger(limit) && limit > 0 ? limit : 20
  const rows = selectSql<HistoryRow>(
    'SELECT id, created_at, undone_at, data FROM face_merge_history ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?', pageSize + 1, start)
  const current = getState()
  return {
    records: rows.slice(0, pageSize).map(row => {
      const record = readRecord(row)
      const conflict = row.undone_at !== null ? 'This merge has already been undone' : conflictFor(current, record)
      return {
        id: row.id, createdAt: row.created_at, undoneAt: row.undone_at,
        merges: record?.merges ?? [], personUpdates: record?.personUpdates ?? 0,
        canUndo: conflict === null, conflict,
      }
    }),
    hasMore: rows.length > pageSize,
  }
}

export function undoFaceMerge(id: string): void {
  const row = selectSql<HistoryRow>('SELECT id, created_at, undone_at, data FROM face_merge_history WHERE id = ?', id)[0]
  if (!row) fail(404, 'Face merge history record not found')
  if (row.undone_at !== null) fail(409, 'This merge has already been undone')
  const current = getState()
  const record = readRecord(row)
  const conflict = conflictFor(current, record)
  if (conflict || !record) fail(409, conflict ?? 'This merge history record is unavailable')
  const next: AppData = {
    ...current, faces: { ...current.faces }, faceClusters: { ...current.faceClusters },
    videoMeta: { ...current.videoMeta }, persons: record.registry ? clone(record.registry.before) : current.persons,
  }
  for (const [faceId, clusterId] of Object.entries(record.ownership)) {
    if (!current.faces[faceId]) fail(409, 'An affected face is missing')
    next.faces[faceId] = { ...current.faces[faceId], clusterId }
  }
  for (const [clusterId, cluster] of Object.entries(record.clusters)) {
    if (cluster) next.faceClusters[clusterId] = clone(cluster)
    else delete next.faceClusters[clusterId]
  }
  for (const change of record.people) {
    const meta = current.videoMeta[change.videoId]
    if (!change.before.present && hash(otherMeta(meta)) === change.afterOtherHash) {
      delete next.videoMeta[change.videoId]
    } else {
      next.videoMeta[change.videoId] = { ...defaultMeta, ...meta, person: change.before.person }
    }
  }
  persistFaceMergeState(next, Object.keys(record.ownership), Object.keys(record.clusters),
    record.people.map(change => change.videoId), !!record.registry, () => {
      const result = execSql('UPDATE face_merge_history SET undone_at = ? WHERE id = ? AND undone_at IS NULL AND data = ?',
        Date.now(), id, row.data) as { changes: number }
      if (result.changes !== 1) fail(409, 'This merge history record has changed')
    })
}
