import fs from 'fs'
import path from 'path'
import { createRequire } from 'node:module'
import { v4 as uuidv4 } from 'uuid'
import type { AppData, FaceCluster, VideoInfo } from './types'
import {
  FACE_ENGINE_ID, FACE_VIDEO_DEDUPE_SIMILARITY, FACE_SUPPRESS_SIMILARITY,
  getFaceEngine, getFaceModelStatus, hasFaceModels, faceInferenceThreads, setFaceInferenceThreads,
  type EngineDetection, type FaceEngine,
} from './face-engine'
import { reclusterAndPersist, isUserNamedCluster, getReclusterStatus, nextPersonName } from './face-recluster'
import {
  faceAnchorJoinSimilarity, faceJoinSimilarity, faceReclusterSimilarity, faceThresholds,
  faceThreadsSetting, persistFaceThreshold, persistFaceThreads, FACE_THREADS_MAX,
} from './face-settings'
import { FACES_DIR, FACE_FRAMES_DIR } from './paths'
import { clearJob, journalJob, readJob } from './job-journal'
import { loadData, getSettingValue, persistFaces, persistSettingScalar } from './data'
import { findVideo, getActiveVideoIds, isProductionListening } from './scan'
import {
  runFfmpeg, runFfmpegCollect, probeVideoInfoCached,
  isDecodeFailureCached, recordDecodeFailure, isFfmpegCancelled,
} from './media'

// --- Server-side face pipeline ---
// A persistent server-owned queue replaces the old browser-side one: frames
// are extracted with the shared ffmpeg pool, the onnx face engine runs on the
// server, and the queue drains no matter whether any browser tab is open —
// closing the library or watching a video never stops or pauses it again.

// More source frames than the old 36-shot cap, scene-cut preferred, so short
// appearances and profile angles actually get sampled. Frames are transient:
// the per-video directory is deleted when the job ends.
const FACE_FRAME_COUNT = 72
const FACE_FRAME_WIDTH = 1152
const FACE_SCENE_THRESHOLD = 0.3
const FACE_SCENE_MIN_CUTS = 2
// Detection passes only leave small margin above the engine's absolute floor;
// this floor against the frame's short edge keeps tiny faces out: they produce
// garbage recognition descriptors that fragment clustering into single-face
// groups, which is the dominant source of person-library bloat.
const MIN_FACE_FRAME_FRACTION = 0.08

// --- Collection gate: only clear, frontal faces ---
// The People library should reference people, not every head the detector
// found. Thresholds were calibrated against the metric distributions of real
// library frames: frontal faces measure yaw 0–0.3 and an eye-to-mouth ratio
// near 1.15; profiles push yaw past 0.5, pitched heads push the ratio outside
// 0.85–1.45, and motion blur / defocus keeps the Laplacian variance low.
const MIN_FACE_DETECT_SCORE = 0.6
const MAX_FACE_YAW = 0.35
const MIN_FACE_PITCH_RATIO = 0.85
const MAX_FACE_PITCH_RATIO = 1.45
const MIN_FACE_SHARPNESS = 50

export function isAcceptableFaceDetection(detection: EngineDetection, minFaceSize: number): boolean {
  const faceSize = Math.max(detection.bbox[2] - detection.bbox[0], detection.bbox[3] - detection.bbox[1])
  if (faceSize < minFaceSize) return false
  const quality = detection.quality
  // Detections without quality metrics (fake test engines) only face the
  // size floor, which is the pre-gate behavior.
  if (!quality) return true
  return detection.score >= MIN_FACE_DETECT_SCORE
    && quality.yaw <= MAX_FACE_YAW
    && quality.pitchRatio >= MIN_FACE_PITCH_RATIO
    && quality.pitchRatio <= MAX_FACE_PITCH_RATIO
    && quality.sharpness >= MIN_FACE_SHARPNESS
}

function jpegCodec(): typeof import('jpeg-js') {
  return createRequire(typeof __filename === 'string' ? __filename : path.join(process.cwd(), 'package.json'))('jpeg-js')
}

// --- Clustering helpers (same vector space only) ---

function faceEngineOf(face: { descriptor: number[]; engine?: string }): string {
  return face.engine || (face.descriptor.length === 512 ? FACE_ENGINE_ID : 'faceapi')
}

function cosine(a: number[], b: number[]): number {
  let dot = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) dot += a[i] * b[i]
  return dot
}

function meanCentroid(descriptors: number[][]): number[] {
  if (descriptors.length === 0) return []
  return descriptors[0].map((_, i) =>
    descriptors.reduce((sum, descriptor) => sum + descriptor[i] / descriptors.length, 0)
  )
}

function recomputeClusterCentroid(data: AppData, cluster: FaceCluster): void {
  cluster.centroid = meanCentroid(cluster.faceIds
    .map(faceId => data.faces[faceId]?.descriptor)
    .filter((descriptor): descriptor is number[] => Array.isArray(descriptor) && descriptor.length > 0))
}

// Remove every face record of a video (both engines), fixing up the affected
// clusters (centroid, deletion when they run empty). Used when a video is
// re-analyzed and right before a fresh analysis is stored.
function removeFacesOfVideo(data: AppData, videoId: string): { removedFaceIds: string[]; affectedClusterIds: string[] } {
  const removedFaceIds: string[] = []
  const affected = new Set<string>()
  for (const [faceId, face] of Object.entries(data.faces)) {
    if (!face || face.videoId !== videoId) continue
    affected.add(face.clusterId)
    removedFaceIds.push(faceId)
    delete data.faces[faceId]
    try { fs.rmSync(path.join(FACES_DIR, `${faceId}.jpg`), { force: true }) } catch { /* best effort */ }
  }
  for (const clusterId of affected) {
    const cluster = data.faceClusters[clusterId]
    if (!cluster) continue
    cluster.faceIds = cluster.faceIds.filter(id => !removedFaceIds.includes(id))
    if (cluster.faceIds.length === 0) delete data.faceClusters[clusterId]
    else recomputeClusterCentroid(data, cluster)
  }
  return { removedFaceIds, affectedClusterIds: [...affected] }
}

export interface AnalyzableFace {
  descriptor: number[]
  // RGBA avatar crop; tests inject tiny stand-ins, the real engine crops the
  // source frame around the detection.
  thumbRgba: Uint8Array
  thumbSize: number
}

// The data layer of one video's face analysis: dedupe within the video, drop
// detections the user already marked as false positives, cluster the rest
// into the engine's vector space, store faces + thumbnails and mark the video
// processed. Replaces any previous analysis of the video (both engines).
function analyzeFrames(data: AppData, videoId: string, faces: AnalyzableFace[]): { created: number; clustersTouched: string[] } {
  // One settings read per video, not per detection: these come from the
  // database and the panel can change them while the queue drains.
  const joinSimilarity = faceJoinSimilarity()
  const anchorJoinSimilarity = faceAnchorJoinSimilarity()
  const suppressed = Object.values(data.faceSuppressed)
    .filter(entry => entry.videoId === videoId && entry.descriptor.length === 512)
  const kept: AnalyzableFace[] = []
  for (const face of faces) {
    if (!Array.isArray(face.descriptor) || face.descriptor.length !== 512) continue
    // One face per person per video, same rule as the old client pipeline.
    if (kept.some(other => cosine(face.descriptor, other.descriptor) >= FACE_VIDEO_DEDUPE_SIMILARITY)) continue
    // A detection the user marked as a false positive must not come back the
    // moment the video is re-analyzed.
    if (suppressed.some(entry => cosine(face.descriptor, entry.descriptor) >= FACE_SUPPRESS_SIMILARITY)) continue
    kept.push(face)
  }

  const { removedFaceIds, affectedClusterIds } = removeFacesOfVideo(data, videoId)
  const touchedClusters = new Set<string>(affectedClusterIds)
  const touchedFaces = new Set<string>(removedFaceIds)
  const existingClusterIds = new Set(
    Object.values(data.faces).filter(face => face && face.videoId === videoId).map(face => face.clusterId)
  )
  // Derived once instead of per face×cluster step: the old closure re-ran
  // Object.values plus a 512-dim engine classification for every comparison,
  // which on clustered libraries turned each video's analysis into a
  // multi-second event-loop stall. The loop below appends clusters it
  // creates, so this list stays exactly what the per-step derivation saw.
  const activeClusterList: FaceCluster[] = Object.values(data.faceClusters)
    .filter(cluster => cluster && (cluster.engine || faceEngineOf({ descriptor: cluster.centroid })) === FACE_ENGINE_ID)

  let created = 0
  for (const face of kept) {
    let bestCluster: FaceCluster | null = null
    let bestSimilarity = -Infinity
    let bestAnchoredCluster: FaceCluster | null = null
    let bestAnchoredSimilarity = -Infinity
    for (const cluster of activeClusterList) {
      if (cluster.centroid.length !== 512) continue
      const similarity = cosine(face.descriptor, cluster.centroid)
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity
        bestCluster = cluster
      }
      if ((cluster.anchored === true || isUserNamedCluster(cluster.name)) && similarity > bestAnchoredSimilarity) {
        bestAnchoredSimilarity = similarity
        bestAnchoredCluster = cluster
      }
    }

    const thumb = jpegCodec().encode({ data: Buffer.from(face.thumbRgba), width: face.thumbSize, height: face.thumbSize }, 80)
    const thumbDataUrl = `data:image/jpeg;base64,${thumb.data.toString('base64')}`

    // An anchored cluster claims the face at a higher bar than the generic
    // auto-join and overrides the plain best match: a user-vouched identity
    // beats an unconfirmed cluster that happens to score slightly higher.
    const claimed = bestAnchoredCluster && bestAnchoredSimilarity >= anchorJoinSimilarity
      ? bestAnchoredCluster
      : bestCluster && bestSimilarity >= joinSimilarity ? bestCluster : null

    const faceId = uuidv4()
    if (claimed) {
      // One face per person per video: when this video already has a face in
      // the matched cluster, the new detection is that same person again —
      // drop it instead of stacking a second record (same rule as the old
      // client pipeline's cluster skip).
      if (existingClusterIds.has(claimed.id)) continue
      const n = claimed.faceIds.length
      claimed.centroid = claimed.centroid.map((value, i) => (value * n + face.descriptor[i]) / (n + 1))
      claimed.faceIds.push(faceId)
      data.faces[faceId] = { id: faceId, videoId, clusterId: claimed.id, descriptor: face.descriptor, createdAt: Date.now(), engine: FACE_ENGINE_ID }
      existingClusterIds.add(claimed.id)
      touchedFaces.add(faceId)
      touchedClusters.add(claimed.id)
      saveThumb(faceId, thumbDataUrl)
      created++
    } else {
      const clusterId = uuidv4()
      const cluster: FaceCluster = {
        id: clusterId,
        name: nextPersonName(data.faceClusters),
        centroid: [...face.descriptor],
        faceIds: [faceId],
        createdAt: Date.now(),
        engine: FACE_ENGINE_ID,
      }
      data.faceClusters[clusterId] = cluster
      activeClusterList.push(cluster)
      data.faces[faceId] = { id: faceId, videoId, clusterId, descriptor: face.descriptor, createdAt: Date.now(), engine: FACE_ENGINE_ID }
      existingClusterIds.add(clusterId)
      touchedFaces.add(faceId)
      touchedClusters.add(clusterId)
      saveThumb(faceId, thumbDataUrl)
      created++
    }
  }

  // Mark processed even with zero faces, so an analyzed video never loops
  // through the queue again.
  data.faceProcessed[videoId] = true
  persistFaces(touchedFaces, touchedClusters, [videoId])
  return { created, clustersTouched: [...touchedClusters] }
}

function saveThumb(faceId: string, dataUrl: string): void {
  try {
    const base64 = dataUrl.split(',')[1]
    if (!base64) return
    fs.mkdirSync(FACES_DIR, { recursive: true })
    fs.writeFileSync(path.join(FACES_DIR, `${faceId}.jpg`), Buffer.from(base64, 'base64'))
  } catch { /* a missing thumbnail must not fail the analysis */ }
}

// --- Frame extraction ---

// Startup sweep for frame directories left behind by a killed process. The
// normal paths remove a video's directory when extraction fails (342-361) and
// in the analysis finally block (630), but SIGKILL / power loss skip both.
// No analysis can be in flight at boot (single-instance lock), so every
// per-video directory here is stale; mirrors cleanupStaleHlsDirs(). Only
// video-id directories are touched — unrelated files or folders are left alone.
export function cleanupStaleFaceFrameDirs(): number {
  let wiped = 0
  try {
    for (const entry of fs.readdirSync(FACE_FRAMES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^v_[a-z0-9]{1,16}$/.test(entry.name)) continue
      try {
        fs.rmSync(path.join(FACE_FRAMES_DIR, entry.name), { recursive: true, force: true })
        wiped++
      } catch { /* best effort: a locked directory can be swept on the next boot */ }
    }
  } catch { /* no face-frames directory yet */ }
  return wiped
}

function getFaceFramesDir(videoId: string): string {
  return path.join(FACE_FRAMES_DIR, videoId)
}

function uniformFaceTimes(duration: number): number[] {
  const lo = Math.min(0.5, duration)
  const hi = Math.max(lo, duration - 0.5)
  const times: number[] = []
  for (let i = 0; i < FACE_FRAME_COUNT; i++) times.push(lo + Math.random() * (hi - lo))
  return [...new Set(times.map(time => Math.round(time * 100) / 100))].sort((a, b) => a - b)
}

function capFaceTimes(times: number[]): number[] {
  if (times.length <= FACE_FRAME_COUNT) return times
  const picked: number[] = []
  for (let i = 0; i < FACE_FRAME_COUNT; i++) {
    picked.push(times[Math.round(i * (times.length - 1) / (FACE_FRAME_COUNT - 1))])
  }
  return [...new Set(picked)]
}

// Scene-cut detection mirrors the shots pipeline but with a lower threshold
// (faces matter in calmer cuts than chapter marks do) and more slots.
async function detectFaceSceneCuts(videoPath: string): Promise<number[] | null> {
  const args = [
    '-hide_banner', '-nostats', '-skip_frame', 'nokey', '-i', videoPath,
    '-an', '-sn', '-dn',
    '-vf', `scale=320:-2,select='gt(scene,${FACE_SCENE_THRESHOLD})',showinfo`,
    '-f', 'null', '-',
  ]
  return runFfmpegCollect(args, 120000, 'background').then(output => {
    const times: number[] = []
    const pattern = /pts_time:([0-9]+(?:\.[0-9]+)?)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(output)) !== null) {
      const time = Number(match[1])
      if (Number.isFinite(time) && time >= 0) times.push(time)
    }
    times.sort((a, b) => a - b)
    const collapsed: number[] = []
    for (const time of times) {
      if (!collapsed.length || time - collapsed[collapsed.length - 1] > 0.5) collapsed.push(time)
    }
    return collapsed.length >= FACE_SCENE_MIN_CUTS ? collapsed : null
  }, err => {
    // Cancellation propagates so extractFaceFrames aborts without flagging
    // the source or keeping a half-extracted frame set; a real failure
    // parses as "no cuts".
    if (isFfmpegCancelled(err)) throw err
    return null
  })
}

async function captureFaceFrame(videoPath: string, seekPos: number, outPath: string): Promise<boolean> {
  const tmpPath = outPath.replace(/\.jpg$/, '.tmp.jpg')
  try {
    const ok = await runFfmpeg(['-ss', seekPos.toFixed(1), '-i', videoPath, '-frames:v', '1', '-vf', `scale=${FACE_FRAME_WIDTH}:-2`, '-q:v', '4', tmpPath], undefined, 'background')
    if (ok && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
      fs.renameSync(tmpPath, outPath)
      return true
    }
    return false
  } finally {
    fs.rmSync(tmpPath, { force: true })
  }
}

// Extract the analysis frames; null means the source is unreadable (already
// recorded in the decode-failure cache) and must not be retried in a loop.
async function extractFaceFrames(video: VideoInfo): Promise<string[] | null> {
  try {
    let duration = video.meta.duration
    const needDuration = !duration || !Number.isFinite(duration) || duration <= 0
    // A container with a duration but no video stream (audio-only .mp4, AMR
    // recordings dropped in the library) is readable yet has nothing to grab:
    // every `-frames:v 1` capture would fail with "Output file does not
    // contain any stream", once per sample point. Checking for a video stream
    // here costs one cached probe and keeps the decoder quiet.
    const hasKnownVideoStream = typeof video.meta.width === 'number' || typeof video.meta.codec === 'string'
    if (needDuration || !hasKnownVideoStream) {
      const info = await probeVideoInfoCached(video.id, video.path, 'background')
      if (info.duration && !info.codec && typeof info.width !== 'number') {
        recordDecodeFailure(video.id)
        return null
      }
      if (needDuration) duration = info.duration
    }
    if (!duration || !Number.isFinite(duration) || duration <= 0) {
      recordDecodeFailure(video.id)
      return null
    }
    const dir = getFaceFramesDir(video.id)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    const cuts = await detectFaceSceneCuts(video.path)
    const times = capFaceTimes(cuts ?? uniformFaceTimes(duration))
    const framePath = (i: number) => path.join(dir, `${i + 1}.jpg`)
    const probeIndexes = [0, Math.floor((times.length - 1) / 2), times.length - 1]
    const probeOk = await Promise.all(probeIndexes.map(i => captureFaceFrame(video.path, times[i], framePath(i))))
    if (probeOk.every(ok => !ok)) {
      fs.rmSync(dir, { recursive: true, force: true })
      recordDecodeFailure(video.id)
      return null
    }
    await Promise.all(times.map((t, i) => (
      probeIndexes.includes(i) || fs.existsSync(framePath(i)) ? null : captureFaceFrame(video.path, t, framePath(i))
    )))
    const frames = times
      .map((_, i) => framePath(i))
      .filter(filePath => fs.existsSync(filePath))
    if (frames.length === 0) {
      fs.rmSync(dir, { recursive: true, force: true })
      recordDecodeFailure(video.id)
      return null
    }
    return frames
  } catch (err) {
    // Shutdown cancelled the launches mid-extraction: neither the CORRUPT
    // mark nor a partial frame set may outlive the process — the job journal
    // replays the whole extraction on the next boot.
    if (isFfmpegCancelled(err)) return null
    throw err
  }
}

// --- Queue ---

const FACE_JOB_KIND = 'face-job'
let processing = false
let currentVideoId: string | null = null
let lastError: string | null = null
const priorityQueue: string[] = []
// Membership alongside the array: `includes()` made enqueueing a whole-library
// reanalysis quadratic in the library size.
const priorityQueued = new Set<string>()

function enqueuePriority(videoId: string): void {
  if (priorityQueued.has(videoId)) return
  priorityQueued.add(videoId)
  priorityQueue.push(videoId)
}

function shiftPriority(): string | null {
  const next = priorityQueue.shift() ?? null
  if (next !== null) priorityQueued.delete(next)
  return next
}

// Whole-library reanalysis is a mark + enqueue operation: the HTTP request
// never deletes faces itself. Each target keeps its old faces until its own
// queue job runs, where the reset (remove faces, clear processed flag, persist)
// happens immediately before re-detection. That keeps the request thread free
// and confines a failure to one video instead of a half-reset library.
export interface ReanalysisProgress {
  running: boolean
  total: number
  completed: number
  failed: number
  startedAt: number | null
  finishedAt: number | null
  lastError: string | null
}
let reanalysisJob: ReanalysisProgress | null = null
const reanalysisPending = new Set<string>()

export function getReanalysisProgress(): ReanalysisProgress | null {
  return reanalysisJob ? { ...reanalysisJob } : null
}

function finishReanalysisStep(ok: boolean, error?: string): void {
  if (!reanalysisJob || reanalysisJob.completed + reanalysisJob.failed >= reanalysisJob.total) return
  if (ok) reanalysisJob.completed++
  else {
    reanalysisJob.failed++
    if (error) reanalysisJob.lastError = error
  }
  if (reanalysisJob.completed + reanalysisJob.failed >= reanalysisJob.total) {
    reanalysisJob.running = false
    reanalysisJob.finishedAt = Date.now()
  }
}

// Detection-time auto-join only merges a new face into a centroid at >= 0.4;
// borderline fragments of one person keep founding separate clusters. A cheap
// average-linkage pass every RECLUSTER_EVERY_VIDEOS processed videos folds
// them back in, so the persons list converges instead of growing forever.
// The cadence is deliberately tight: at library scale each processed video
// adds several clusters, and leaving fragments unmerged for long makes the
// People page unusable.
const RECLUSTER_EVERY_VIDEOS = 10
let videosSinceRecluster = 0
let reclusterRunning = false

async function runPeriodicRecluster(): Promise<void> {
  if (reclusterRunning) return
  reclusterRunning = true
  try {
    const result = await reclusterAndPersist(faceReclusterSimilarity())
    if (result.mergedCount > 0) console.log('[face-pipeline] periodic recluster merged', result.mergedCount, 'clusters')
  } catch (err) {
    console.error('[face-pipeline] periodic recluster failed:', err)
  } finally {
    reclusterRunning = false
  }
}
// Snapshot for the status endpoint, refreshed by the tick so polling the UI
// never triggers a library scan of its own.
let queueSnapshot = { pending: 0, processed: 0 }

let engineProvider: () => FaceEngine | null = () => getFaceEngine()

// The test harness swaps in a fake engine (and feeds analyzeFrames directly),
// so no onnx runtime or model download is ever needed to test the queue's
// data layer.
export function __setFaceEngineForTests(provider: (() => FaceEngine | null) | null): void {
  engineProvider = provider ?? (() => getFaceEngine())
}

export function __resetFaceQueueForTests(): void {
  priorityQueue.length = 0
  priorityQueued.clear()
  processing = false
  currentVideoId = null
  lastError = null
  videosSinceRecluster = 0
}

function isPaused(): boolean {
  return getSettingValue<boolean>('faceEnginePaused', false) === true
}

// --- Night-only schedule ---
// The pipeline at half-core still takes days over a five-digit backlog, so the
// settings panel can confine it to a nightly window (default 22:00–07:00
// server-local time). start === end degenerates to "always in the window",
// i.e. the schedule disables itself instead of never running.
function clampHour(value: unknown, fallback: number): number {
  const hour = Number(value)
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : fallback
}

// Pure so tests (and the status endpoint) can pin the wrap-around behavior.
export function isWithinNightWindow(hour: number, start: number, end: number): boolean {
  if (start === end) return true
  return start < end ? hour >= start && hour < end : hour >= start || hour < end
}

function isNightOnly(): boolean {
  return getSettingValue<boolean>('faceEngineNightOnly', false) === true
}

export function getNightWindow(): { start: number; end: number } {
  return {
    start: clampHour(getSettingValue<number>('faceEngineNightStart', 22), 22),
    end: clampHour(getSettingValue<number>('faceEngineNightEnd', 7), 7),
  }
}

function inNightWindow(now: Date = new Date()): boolean {
  const { start, end } = getNightWindow()
  return isWithinNightWindow(now.getHours(), start, end)
}

// The pipeline is held by the night-only schedule right now (no work happens,
// but unlike `paused` it resumes by itself when the window opens).
function isScheduledHold(): boolean {
  return isNightOnly() && !inNightWindow()
}

function computePending(data: AppData): string[] {
  if (!data.scanPaths.length) return []
  const active = getActiveVideoIds(data)
  const pending: string[] = []
  for (const videoId of active) {
    if (data.faceProcessed[videoId]) continue
    if (isDecodeFailureCached(videoId)) continue
    pending.push(videoId)
  }
  return pending
}

export function getFacePipelineStatus() {
  const data = loadData(true)
  const nightWindow = getNightWindow()
  return {
    engine: FACE_ENGINE_ID,
    model: getFaceModelStatus(),
    paused: isPaused(),
    nightOnly: isNightOnly(),
    nightWindow,
    // Exposed so the panel edits the values actually in force (env override,
    // stored settings, or the half-core fallback).
    thresholds: faceThresholds(),
    threads: faceInferenceThreads(),
    scheduledHold: isScheduledHold(),
    running: processing,
    currentVideoId,
    lastError,
    // Manual re-clusters acknowledge immediately, so their outcome (including
    // a failure) is only visible here.
    recluster: getReclusterStatus(),
    // Whole-library reanalysis runs as a queue job; poll this for its progress.
    reanalysis: getReanalysisProgress(),
    pendingCount: queueSnapshot.pending + priorityQueue.length,
    processedCount: queueSnapshot.processed,
    suppressedCount: Object.keys(data.faceSuppressed).length,
  }
}

export function setFacePipelinePaused(paused: boolean): void {
  persistSettingScalar('faceEnginePaused', paused === true)
}

export interface FacePipelineConfigPatch {
  paused?: boolean
  nightOnly?: boolean
  nightStart?: number
  nightEnd?: number
  joinSimilarity?: number
  anchorJoinSimilarity?: number
  reclusterSimilarity?: number
  // null restores the automatic half-core cap.
  threads?: number | null
}

// Applies the subset of pipeline settings a request carries; each field is
// validated independently so one bad value cannot reject the rest.
export function configureFacePipeline(patch: FacePipelineConfigPatch): void {
  if (patch.paused !== undefined) persistSettingScalar('faceEnginePaused', patch.paused === true)
  if (patch.nightOnly !== undefined) persistSettingScalar('faceEngineNightOnly', patch.nightOnly === true)
  if (patch.nightStart !== undefined) persistSettingScalar('faceEngineNightStart', clampHour(patch.nightStart, 22))
  if (patch.nightEnd !== undefined) persistSettingScalar('faceEngineNightEnd', clampHour(patch.nightEnd, 7))
  if (patch.joinSimilarity !== undefined) persistFaceThreshold('joinSimilarity', patch.joinSimilarity)
  if (patch.anchorJoinSimilarity !== undefined) persistFaceThreshold('anchorJoinSimilarity', patch.anchorJoinSimilarity)
  if (patch.reclusterSimilarity !== undefined) persistFaceThreshold('reclusterSimilarity', patch.reclusterSimilarity)
  if (patch.threads !== undefined) {
    persistFaceThreads(patch.threads)
    // Applied immediately: the session rebuild happens lazily on the next job.
    setFaceInferenceThreads(patch.threads === null ? null : Math.min(FACE_THREADS_MAX, Math.max(1, Math.floor(patch.threads))))
  }
}

async function processVideo(video: VideoInfo): Promise<void> {
  const engine = engineProvider()
  if (!engine) throw new Error('face engine is not available')
  const frames = await extractFaceFrames(video)
  if (!frames) return
  try {
    const jpeg = jpegCodec()
    const analyzable: AnalyzableFace[] = []
    for (const framePath of frames) {
      let image: { data: Uint8Array; width: number; height: number }
      try {
        // Async read: it is a real yield point, so pending I/O and HTTP
        // responses interleave between frames instead of queuing behind the
        // whole video's decode burst.
        image = jpeg.decode(await fs.promises.readFile(framePath), { useTArray: true, formatAsRGBA: true })
      } catch {
        continue
      }
      const minFaceSize = Math.min(image.width, image.height) * MIN_FACE_FRAME_FRACTION
      let detections: EngineDetection[] = []
      try {
        detections = await engine.detect(image.data as Uint8Array, image.width, image.height)
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        continue
      }
      for (const detection of detections) {
        if (!isAcceptableFaceDetection(detection, minFaceSize)) continue
        analyzable.push({ descriptor: detection.descriptor, thumbRgba: detection.thumbRgba, thumbSize: 96 })
      }
    }
    // Frames and detections take seconds per video and the library may have
    // changed underneath (batch delete, move/rename). Applying results for a
    // purged or migrated id would resurrect rows the purge/migration just
    // cleaned up — drop them instead; the video is re-enqueued if it returns.
    if (!findVideo(loadData(), video.id)) return
    analyzeFrames(loadData(), video.id, analyzable)
  } finally {
    fs.rmSync(getFaceFramesDir(video.id), { recursive: true, force: true })
  }
}

// A background tick must never take the process down. Node terminates on an
// unhandled rejection, and this loop runs for the life of the service: one
// failed database read (disk full, a bad handle, a transient I/O error) used
// to be a process-wide outage. Everything below the gate is a retry, not a
// crash.
async function tick(): Promise<void> {
  try {
    await tickOnce()
  } catch (err) {
    console.error('[face-pipeline] tick failed:', err)
    // Clear the in-flight markers in case the failure landed between
    // `processing = true` and its try/finally.
    processing = false
    currentVideoId = null
  }
}

async function tickOnce(): Promise<void> {
  if (processing) return
  if (process.env.VIDEOVAULT_FACE_PIPELINE === '0') return
  // The pipeline only exists for the real, listening server. The VM test
  // harness stubs app.listen, so every tick must stay a no-op there: no
  // library scans, no ffmpeg children, no model downloads.
  if (!isProductionListening()) return
  const data = loadData(true)
  if (!data.scanPaths.length) return
  // The snapshot refreshes before the gates, so a paused or held pipeline
  // still reports an accurate queue depth to the status endpoint.
  const pending = computePending(data)
  queueSnapshot = { pending: pending.length, processed: Object.keys(data.faceProcessed).filter(id => data.faceProcessed[id]).length }
  if (isPaused()) return
  // Night-only hold: unlike `paused` this opens by itself, at most one tick
  // (15s) after the window starts.
  if (isScheduledHold()) return
  // A missing model is a visible state, not a background surprise: adding a
  // folder used to start a ~280 MB GitHub download on its own. The panel's
  // Download button calls ensureFaceModels() explicitly; until then the queue
  // simply holds.
  if (!hasFaceModels()) return
  let nextId = shiftPriority()
  if (!nextId) nextId = pending[0] ?? null
  if (!nextId) return
  const video = findVideo(loadData(), nextId)
  if (!video) {
    if (reanalysisPending.delete(nextId)) finishReanalysisStep(false, 'video is no longer in the library')
    return
  }
  // A reanalysis target keeps its old faces until its own job runs. Reset it
  // here — per video on the background tick — rather than in the HTTP request:
  // a whole-library request acknowledges instantly, and a failure touches only
  // the video currently being processed.
  const reanalyzing = reanalysisPending.has(nextId)
  if (reanalyzing) {
    try {
      const resetData = loadData()
      const { removedFaceIds, affectedClusterIds } = removeFacesOfVideo(resetData, nextId)
      delete resetData.faceProcessed[nextId]
      persistFaces(removedFaceIds, affectedClusterIds, [nextId])
      reanalysisPending.delete(nextId)
    } catch (err) {
      // Do not re-detect on top of the old faces. Leave the processed flag
      // intact so the failure is visible and no data is half-replaced.
      reanalysisPending.delete(nextId)
      finishReanalysisStep(false, err instanceof Error ? err.message : String(err))
      return
    }
  }
  processing = true
  currentVideoId = nextId
  // Journal the in-flight video: a force-killed run otherwise leaves no trace
  // and the video silently waits for the next library sweep.
  journalJob(FACE_JOB_KIND, { videoId: nextId })
  try {
    await processVideo(video)
    lastError = null
    if (reanalyzing) finishReanalysisStep(true)
    if (++videosSinceRecluster >= RECLUSTER_EVERY_VIDEOS) {
      videosSinceRecluster = 0
      void runPeriodicRecluster()
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    console.error('[face-pipeline]', nextId, lastError)
    if (reanalyzing) finishReanalysisStep(false, lastError)
  } finally {
    processing = false
    currentVideoId = null
    clearJob(FACE_JOB_KIND)
  }
}

// Re-run face analysis: without ids, the whole library. The request only marks
// and enqueues targets — the per-video reset and re-detection run on the queue
// tick, and progress is polled through getReanalysisProgress()/engine status.
export function reanalyzeFaces(videoIds?: string[]): number {
  const data = loadData()
  const activeIds = getActiveVideoIds(data)
  const targets = videoIds
    ? videoIds.filter(id => activeIds.has(id))
    : [...activeIds]
  const started = Date.now()
  reanalysisJob = {
    running: targets.length > 0,
    total: targets.length,
    completed: 0,
    failed: 0,
    startedAt: targets.length > 0 ? started : null,
    finishedAt: targets.length === 0 ? started : null,
    lastError: null,
  }
  for (const videoId of targets) {
    reanalysisPending.add(videoId)
    enqueuePriority(videoId)
  }
  void tick()
  return targets.length
}

let ticker: NodeJS.Timeout | null = null

// The in-flight tick, tracked so a shutdown can wait (bounded) for the current
// analysis instead of killing its ffmpeg children mid-write.
let activeTick: Promise<void> | null = null
function runTick(): void {
  const running = tick().finally(() => { if (activeTick === running) activeTick = null })
  activeTick = running
}

export function startFacePipeline(): void {
  if (ticker) return
  // Persisted inference cap lands before the first job, so the sessions are
  // built with the value the panel shows (not the auto half-core default).
  setFaceInferenceThreads(faceThreadsSetting())
  ticker = setInterval(() => { runTick() }, 15_000)
  ticker.unref?.()
  runTick()
}

// Shutdown: an in-flight analysis loses its ffmpeg child to
// terminateAllFfmpeg() and its verdict to the job journal, which
// resumeInterruptedFaceJob() replays on the next boot.
export function stopFacePipeline(): void {
  if (ticker) { clearInterval(ticker); ticker = null }
}

// Shutdown drain: wait (bounded) for the in-flight analysis to settle so its
// verdict and meta writes land while the database is still open. The deadline
// bounds a long detection pass; whatever is unfinished after it is replayed
// from the job journal on the next boot.
export function drainFacePipeline(deadlineMs: number): Promise<void> {
  if (!activeTick) return Promise.resolve()
  return Promise.race([
    activeTick.catch(() => { }),
    new Promise<void>(resolve => { setTimeout(resolve, deadlineMs).unref?.() }),
  ])
}

// Startup handoff left by a force-killed run: the video it was analyzing goes
// to the front of the queue instead of waiting for the next pending sweep.
// Returns 1 when an interrupted job was found and re-queued.
export function resumeInterruptedFaceJob(): number {
  const entry = readJob<{ videoId?: string }>(FACE_JOB_KIND)
  if (!entry) return 0
  clearJob(FACE_JOB_KIND)
  const data = loadData()
  const videoId = entry.data?.videoId
  // Already processed means the crash landed after the verdict was saved;
  // re-running would repeat that video's ffmpeg pass for nothing.
  if (!videoId || !findVideo(data, videoId) || data.faceProcessed[videoId]) return 0
  enqueuePriority(videoId)
  console.log('[face-pipeline] resuming the video interrupted by the last shutdown:', videoId)
  void tick()
  return 1
}

export { analyzeFrames, removeFacesOfVideo, computePending, isPaused as isFacePipelinePaused }
export { facePoseMetrics, alignedSharpness } from './face-engine'
