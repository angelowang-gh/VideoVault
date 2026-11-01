import fs from 'fs'
import path from 'path'
import express from 'express'
import { v4 as uuidv4 } from 'uuid'
import type { AppData, FaceCluster, FaceRecord, SuppressedFace, VideoInfo } from '../core/types'
import { app } from '../app'
import { defaultMeta, getSettingValue, loadData, persistFaces, persistSetting, persistSettingScalar, persistSuppressedFaces, persistVideoMeta } from '../core/data'
import { FACES_DIR, getFaceThumbPath, saveFaceThumb } from '../core/paths'
import { getActiveVideoIds, scanDirectory, findVideo } from '../core/scan'
import { streamFile } from '../core/media'
import { getFacePipelineStatus, configureFacePipeline, reanalyzeFaces } from '../core/face-pipeline'
import {
  faceAnchorJoinSimilarity, FACE_THRESHOLD_MIN, FACE_THRESHOLD_MAX, FACE_THREADS_MIN, FACE_THREADS_MAX,
} from '../core/face-settings'
import { FACE_ENGINE_ID, FACE_MERGE_SUGGESTION_SIMILARITY, cosineSimilarity, ensureFaceModels, hasFaceModels, isValidFaceDescriptorForEngine } from '../core/face-engine'
import { FACE_MERGE_EXCLUSIONS_KEY, reclusterFaceClusters } from '../core/face-recluster'
import { getFaceVersion, noteFacesChanged } from '../core/library-version'
import { isTrustedWriteRequest } from '../core/access'
import { prepareFaceMerge, listFaceMergeHistory, undoFaceMerge } from '../core/face-merge-history'
import type { MergePair } from '../core/face-merge-history'
import { previewToken, verifyPreviewToken } from '../core/preview-token'

// --- Shared write guard ---
// Every route in this module mutates face or person state (or drives the
// engine), so they all pass through the same check: host machine or a
// same-origin client. Without it, any page open in a visitor's browser could
// rename clusters, merge groups or trigger re-analysis on a LAN-shared instance.
const PEOPLE_WRITE_DENIED = 'People changes are only available to the host machine or same-origin clients'

function guardWrite(req: express.Request, res: express.Response): boolean {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: PEOPLE_WRITE_DENIED })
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
function engineOfDescriptor(descriptor: number[], engine?: string): string {
  if (engine) return engine
  if (!Array.isArray(descriptor)) return 'faceapi'
  return descriptor.length === 512 ? FACE_ENGINE_ID : 'faceapi'
}

function faceClusterEngine(data: AppData, cluster: FaceCluster): string {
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

function mergeSuggestionThreshold(engine: string): number {
  return engine === FACE_ENGINE_ID ? 1 - FACE_MERGE_SUGGESTION_SIMILARITY : FACE_MERGE_SUGGESTION_THRESHOLD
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

function faceMergeDraft(data: AppData): AppData {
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

function confirmFaceMerge(req: express.Request, res: express.Response, previewOnly: boolean, before: AppData, after: AppData,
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

function getActiveFaceClusters(data: AppData, videoIds: Set<string>, calculateCentroid = true, engine?: string): FaceCluster[] {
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

function meanNearestFaceDistance(representatives: FaceRecord[], faces: FaceRecord[], engine: string): number {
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

interface MergeScanCluster {
  person: FaceMergePerson
  faces: FaceRecord[]
  representatives: FaceRecord[]
  engine: string
}

function buildMergeScanClusters(data: AppData, activeVideoIds: Set<string>): MergeScanCluster[] {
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

function pairSuggestionDistance(left: MergeScanCluster, right: MergeScanCluster): number | null {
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

function sortSuggestions(suggestions: FaceMergeSuggestion[]): FaceMergeSuggestion[] {
  return suggestions.sort((a, b) => a.distance - b.distance
    || compareStableIds(a.left.id, b.left.id)
    || compareStableIds(a.right.id, b.right.id))
}

// ~200k pairs is a few milliseconds of JS; anything larger goes chunked.
const MERGE_SUGGESTIONS_SYNC_PAIR_BUDGET = 200_000
// One chunk of pair scanning per event-loop turn: a few ms of work each keeps
// request handling responsive while a multi-minute scan grinds in the
// background.
const MERGE_SUGGESTIONS_SLICE_MS = 8

function scanMergeSuggestionsSync(clusters: MergeScanCluster[], excludedPairs: ReadonlySet<string>): FaceMergeSuggestion[] {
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

async function scanMergeSuggestionsChunked(clusters: MergeScanCluster[], excludedPairs: ReadonlySet<string>): Promise<FaceMergeSuggestion[]> {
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
interface MergeSuggestionsMemo { key: string; suggestions: FaceMergeSuggestion[] }
let mergeSuggestionsMemo: MergeSuggestionsMemo | null = null
let mergeSuggestionsJob: Promise<void> | null = null
let mergeSuggestionsComputations = 0

// Test seam: the memo is transparent by design, so hit behavior is observed
// through how often the scan actually ran.
export function __mergeSuggestionsTest(): { computations: () => number } {
  return { computations: () => mergeSuggestionsComputations }
}

function serveFaceMergeSuggestions(offset: number, limit: number = FACE_PAGE_DEFAULT): { suggestions: FaceMergeSuggestion[]; total: number; offset: number; computing: boolean } {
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

// --- Shared paging contract ---
// The face lists used to hard-code their page size and accept only ?offset=N,
// while /api/videos speaks a cursor+limit dialect. Within this module both
// endpoints now share one offset+limit shape with an explicit default and cap,
// so a client can page them the same way.
const FACE_PAGE_DEFAULT = 20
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
function mergePairKey(a: string, b: string): string {
  return compareStableIds(a, b) <= 0 ? `${a}|${b}` : `${b}|${a}`
}

function getExcludedMergePairs(): Set<string> {
  const stored = getSettingValue<unknown>(FACE_MERGE_EXCLUSIONS_KEY, [])
  return new Set(Array.isArray(stored)
    ? stored.filter((value): value is string => typeof value === 'string' && /^[^|]+\|[^|]+$/.test(value))
    : [])
}
export interface NameEvidence {
  kind: 'filename' | 'subtitle' | 'providedText' | 'manualLabel'
  source: string
  excerpt: string
}

export interface NameCandidate {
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
  if (!guardWrite(req, res)) return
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
  if (!guardWrite(req, res)) return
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
      const name = `Person ${Object.keys(data.faceClusters).length + 1}`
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
      const name = `Person ${Object.keys(data.faceClusters).length + 1}`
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

// --- Cluster name suggestions (metadata inference, nothing leaves the machine) ---
// Performer names travel in filenames: a token that appears in nearly every
// video of one face cluster while staying rare across the rest of the library
// is very likely that performer's name. Studio prefixes and genre words fail
// the concentration test because they repeat across many different clusters.
// No face images are uploaded anywhere; suggestions need explicit confirmation.

const AUTO_CLUSTER_NAME_RE = /^Person\s+\d+$/i

const CJK_NAME_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/
// A capitalized Latin word, allowing internal apostrophes/hyphens (O'Brien,
// Jean-Luc) but demanding an uppercase first letter and lowercase interior:
// real name tokens in filenames look like that, while release tags (x264,
// 1080p, HEVC) and CamelCase compounds (handled separately below) do not.
const LATIN_NAME_WORD = "[A-Z][\\p{Ll}\\p{M}'’-]{1,15}"
// Two or three such words joined by the filename separators — "Alice_Smith",
// "Bob.Jones". Capped at two words on purpose: a third greedy word swallows
// the title that usually follows the name ("Alice_Smith.Beach" would become
// "Alice Smith Beach"), and first+last is the dominant filename convention.
const LATIN_NAME_PHRASE_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{M}])(${LATIN_NAME_WORD}[ ._-]${LATIN_NAME_WORD})(?=$|[^\\p{L}\\p{M}])`,
  'gu'
)
// CamelCase compound ("AliceSmith") splits into two capitalized words.
const CAMEL_NAME_RE = /^[A-Z][a-z]{2,15}[A-Z][a-z]{2,15}(?:[A-Z][a-z]{2,15})*$/

function tokenizeNameCandidates(stem: string): string[] {
  const tokens = new Set<string>()
  for (const raw of stem.split(/[^\p{L}\p{M}]+/u)) {
    if (raw.length < 2 || raw.length > 12) continue
    // CJK names survive as whole tokens, exactly as before.
    if (CJK_NAME_CHAR_RE.test(raw)) {
      if (normalizePersonName(raw)) tokens.add(raw)
      continue
    }
    // CamelCase compounds become spaced name candidates ("AliceSmith" ->
    // "Alice Smith"); plain lowercase or acronym tokens are noise.
    if (CAMEL_NAME_RE.test(raw)) {
      const split = raw.replace(/([a-z])([A-Z])/g, '$1 $2')
      if (normalizePersonName(split)) tokens.add(split)
    }
  }
  // Multiword capitalized phrases spanning separators ("Alice_Smith",
  // "Jean.Luc_Picard") are the strongest Latin filename signal.
  for (const match of stem.matchAll(LATIN_NAME_PHRASE_RE)) {
    const phrase = match[1].replace(/[._-]+/g, ' ').replace(/\s+/gu, ' ').trim()
    if (normalizePersonName(phrase)) tokens.add(phrase)
  }
  return [...tokens]
}

export interface ClusterNameCandidate {
  name: string
  score: number
  inCluster: number
  inLibrary: number
}

export interface ClusterNameSuggestion {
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

// The live cluster->members index: cluster.faceIds can lag behind the faces
// table after historical migrations, so membership is read from the records.
function facesByClusterIndex(data: AppData): Map<string, FaceRecord[]> {
  const index = new Map<string, FaceRecord[]>()
  for (const face of Object.values(data.faces)) {
    if (!face) continue
    const members = index.get(face.clusterId)
    if (members) members.push(face)
    else index.set(face.clusterId, [face])
  }
  return index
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
  if (!guardWrite(req, res)) return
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
  if (!guardWrite(req, res)) return
  const clusterIds = readClusterIds(req, res)
  if (!clusterIds) return
  const data = loadData(true)
  const evaluation = evaluateOrphanPurge(data, clusterIds)
  const scope = orphanPurgeScope(clusterIds, evaluation)
  res.json({ success: true, data: { ...scope, skipped: evaluation.skipped, previewToken: previewToken(ORPHAN_PURGE_SCOPE, scope) } })
})

app.post('/api/faces/orphan-cleanup/purge', (req, res) => {
  if (!guardWrite(req, res)) return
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
    for (const face of facesByCluster.get(clusterId) ?? []) {
      delete data.faces[face.id]
      removedFaceIds.push(face.id)
      const thumb = getFaceThumbPath(face.id)
      if (fs.existsSync(thumb)) fs.unlinkSync(thumb)
    }
    delete data.faceClusters[clusterId]
    removedClusterIds.push(clusterId)
  }
  if (removedClusterIds.length > 0) persistFaces(removedFaceIds, removedClusterIds, [])
  res.json({ success: true, data: { purged: removedClusterIds.length, skipped } })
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
  if (!guardWrite(req, res)) return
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

// --- Face engine (server pipeline) management ---

app.get('/api/faces/engine/status', (_req, res) => {
  res.json({ success: true, data: getFacePipelineStatus() })
})

// The only path that reaches the network for model weights. Adding a scan
// folder no longer starts a silent ~280 MB download; the operator asks here
// (the settings panel asks for confirmation first) and follows progress on the
// status endpoint.
app.post('/api/faces/engine/model-download', (req, res) => {
  if (!guardWrite(req, res)) return
  if (!hasFaceModels()) void ensureFaceModels({ force: true }).catch(() => { /* surfaced in the model state */ })
  res.json({ success: true, data: getFacePipelineStatus() })
})

app.post('/api/faces/engine/pause', (req, res) => {
  if (!guardWrite(req, res)) return
  const body = req.body ?? {}
  if (typeof body.paused !== 'boolean') {
    res.status(400).json({ success: false, error: 'A boolean `paused` is required' })
    return
  }
  // Optional scheduling fields ride along on the same endpoint so the panel
  // updates pause and night-only in one round trip; absent fields keep their
  // stored values (older clients send only `paused`).
  if ((body.nightOnly !== undefined && typeof body.nightOnly !== 'boolean')
    || (body.nightStart !== undefined && (!Number.isInteger(body.nightStart) || body.nightStart < 0 || body.nightStart > 23))
    || (body.nightEnd !== undefined && (!Number.isInteger(body.nightEnd) || body.nightEnd < 0 || body.nightEnd > 23))) {
    res.status(400).json({ success: false, error: '`nightOnly` must be boolean; `nightStart`/`nightEnd` must be integers 0-23' })
    return
  }
  // Clustering bars and the inference thread cap ride on the same endpoint; a
  // null thread count restores the automatic half-core default.
  const thresholdsInvalid = (['joinSimilarity', 'anchorJoinSimilarity', 'reclusterSimilarity'] as const)
    .some(key => body[key] !== undefined && (typeof body[key] !== 'number'
      || !(body[key] >= FACE_THRESHOLD_MIN) || !(body[key] <= FACE_THRESHOLD_MAX)))
  const threadsInvalid = body.threads !== undefined && body.threads !== null
    && (!Number.isInteger(body.threads) || body.threads < FACE_THREADS_MIN || body.threads > FACE_THREADS_MAX)
  if (thresholdsInvalid || threadsInvalid) {
    res.status(400).json({ success: false, error: `Thresholds must be numbers ${FACE_THRESHOLD_MIN}–${FACE_THRESHOLD_MAX}; threads an integer ${FACE_THREADS_MIN}–${FACE_THREADS_MAX} or null` })
    return
  }
  configureFacePipeline({
    paused: body.paused,
    nightOnly: body.nightOnly,
    nightStart: body.nightStart,
    nightEnd: body.nightEnd,
    joinSimilarity: body.joinSimilarity,
    anchorJoinSimilarity: body.anchorJoinSimilarity,
    reclusterSimilarity: body.reclusterSimilarity,
    threads: body.threads,
  })
  res.json({ success: true, data: getFacePipelineStatus() })
})

// Re-run face analysis for specific videos or the whole library. Existing
// analysis of each target is replaced; suppressed false positives stay gone.
app.post('/api/faces/engine/reanalyze', (req, res) => {
  if (!guardWrite(req, res)) return
  const body = req.body === undefined ? {} : req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || (body.videoIds !== undefined && (!Array.isArray(body.videoIds)
      || body.videoIds.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]+$/.test(String(id)))))) {
    res.status(400).json({ success: false, error: 'videoIds must be an array of video ids when present' })
    return
  }
  const queued = reanalyzeFaces(body.videoIds as string[] | undefined)
  res.json({ success: true, data: { queued } })
})

// Whole-library average-linkage re-cluster: folds the borderline near-duplicate
// clusters the per-detection auto-join missed. User-named clusters anchor (they
// absorb but never dissolve), dismissed merge pairs are never auto-merged.
app.post('/api/faces/engine/recluster', (req, res) => {
  if (!guardWrite(req, res)) return
  const body = req.body === undefined ? {} : req.body
  const threshold = body?.threshold
  if (threshold !== undefined && (typeof threshold !== 'number' || !(threshold > 0.3) || !(threshold < 1))) {
    res.status(400).json({ success: false, error: 'threshold must be a number between 0.3 and 1 when present' })
    return
  }
  const data = loadData()
  void reclusterFaceClusters(data, { threshold }).then(result => {
    if (result.touchedFaceIds.size > 0 || result.touchedClusterIds.size > 0) {
      persistFaces(result.touchedFaceIds, result.touchedClusterIds, [])
    }
    console.log(`[face-recluster] merged ${result.mergedCount} clusters`)
  }).catch(err => {
    console.error('[face-recluster] failed:', err)
  })
  // The merge itself may take a few seconds; acknowledge the kick-off and let
  // the counts show up through the normal faces polling.
  res.json({ success: true, data: { started: true } })
})

// --- Single-face management (split clusters, mark false positives) ---

interface FaceCatalogEntry {
  id: string
  videoId: string
  videoName: string | null
  clusterId: string
  clusterName: string
  thumbUrl: string
  engine: string
  createdAt: number
}

function toFaceCatalogEntry(data: AppData, face: FaceRecord): FaceCatalogEntry {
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
      : `Person ${Object.keys(data.faceClusters).length + 1}`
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
const FACE_DELETE_SCOPE = 'face-delete'

function faceDeleteScope(data: AppData, face: FaceRecord, suppress: boolean) {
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
  if (!guardWrite(req, res)) return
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

export { isValidFaceDescriptor, computeFaceCentroid, compareStableIds, euclideanDistance }
