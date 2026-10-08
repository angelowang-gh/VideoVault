import { api, uploadFaces } from './api'
import { loadFaceModels, detectFacesInCanvas, dedupeFaces, type DetectedFace } from './face-detect'

// Thumbnails are served by the server (ffmpeg-generated, disk-cached with a
// 7-day HTTP cache). The client renders them as plain <img> tags pointing at
// /api/thumbnails/:id — no blob download or object-URL lifetime management.
// This module only runs background face detection.

// Face detection reuses the server's scene-shot extraction: ffmpeg pulls the
// frames (works for every codec including HEVC and legacy formats the browser
// cannot decode, and the jobs share the server's ffmpeg pool with everything
// else), while the browser only fetches the finished JPEGs and runs the face
// models on them. No hidden <video> element, no full-video streaming.

// Set up a periodic flush that calls a callback with accumulated dimension data
let getFaceProcessedIds: (() => Set<string> | null) | null = null
let onFacesUploaded: (() => void) | null = null

export function setFaceContext(provider: () => Set<string> | null, uploaded: () => void) {
  getFaceProcessedIds = provider
  onFacesUploaded = uploaded
}

// Kick off face detection for a video if it hasn't been processed yet.
// Fire-and-forget: deduped by processed IDs and the in-flight set.
export function maybeProcessFaces(videoId: string): void {
  const processed = getFaceProcessedIds?.() ?? null
  if (processed && processed.has(videoId)) return
  processFaces(videoId).catch(() => {})
}

// --- Background face detection ---

const faceProcessing = new Set<string>()
let faceActive = 0
const FACE_MAX_CONCURRENT = 2
const faceQueue: string[] = []

// While the player is open, face work would compete with playback for disk
// seeks and bandwidth; starting new jobs is stopped and the queue is dropped.
// Jobs already detecting on a fetched frame run to completion.
let facePaused = false
export function setFaceProcessingPaused(paused: boolean): void {
  facePaused = paused
  if (paused) {
    // Queued jobs never reach runFaceJob, so their in-flight marker would
    // never clear and the videos could never be re-queued after unpausing.
    for (const queued of faceQueue.splice(0)) faceProcessing.delete(queued)
  }
}

// Slot handoff must recurse: a one-shot "start one more" continuation stops
// after a single hop and leaves the rest of the backlog stuck until an
// unrelated card load happens to free a slot.
function startNextQueued(): void {
  if (facePaused || faceActive >= FACE_MAX_CONCURRENT) return
  const next = faceQueue.shift()
  if (!next) return
  faceActive++
  runFaceJob(next).finally(() => {
    faceActive--
    startNextQueued()
  })
}

async function processFaces(videoId: string): Promise<void> {
  if (facePaused || faceProcessing.has(videoId)) return
  faceProcessing.add(videoId)
  if (faceActive < FACE_MAX_CONCURRENT) {
    faceActive++
    runFaceJob(videoId).finally(() => {
      faceActive--
      startNextQueued()
    })
  } else {
    faceQueue.push(videoId)
  }
}

async function runFaceJob(videoId: string): Promise<void> {
  try {
    // Asking for the shots triggers the server-side extraction and returns
    // once the frames exist (URLs under /api/shots/:id/:index).
    const { shots } = await api.getVideoShots(videoId)
    if (facePaused) return
    if (shots.length === 0) return // generation failed; retried on a later card load
    const ok = await loadFaceModels()
    if (!ok) return
    const allFaces: DetectedFace[] = []
    for (const shot of shots) {
      if (facePaused) return
      const canvas = await loadImageToCanvas(shot.url)
      if (!canvas) continue
      allFaces.push(...await detectFacesInCanvas(canvas))
    }
    const unique = dedupeFaces(allFaces)
    // Upload even when empty: marks the video as face-processed
    await uploadFaces(videoId, unique)
    onFacesUploaded?.()
  } catch (err) {
    console.error('Face detection failed:', err)
  } finally {
    faceProcessing.delete(videoId)
  }
}

// --- Frame image helpers ---

async function loadImageToCanvas(url: string): Promise<HTMLCanvasElement | null> {
  const img = new Image()
  img.src = url
  try {
    if (img.decode) await img.decode()
    else await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject })
  } catch {
    return null
  }
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(img, 0, 0)
  return canvas
}
