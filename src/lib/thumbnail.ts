import { getVideoStreamUrl, uploadFaces } from './api'
import { classifyResolution, classifyOrientation, classifyDuration } from './types'
import type { Resolution, Orientation, DurationCategory } from './types'
import { loadFaceModels, detectFacesInCanvas, dedupeFaces, type DetectedFace } from './face-detect'

// Thumbnails are served by the server (ffmpeg-generated, disk-cached with a
// 7-day HTTP cache). The client renders them as plain <img> tags pointing at
// /api/thumbnails/:id — no blob download or object-URL lifetime management.
// This module only keeps background face detection and dimension probing,
// both decoupled from thumbnail display.

interface DetectedMeta {
  width: number
  height: number
  resolution: Resolution
  orientation: Orientation
  duration?: number
  durationCategory?: DurationCategory
}

// Store detected dimensions for batch upload
const detectedDimensions = new Map<string, DetectedMeta>()
let dimensionFlushTimer: ReturnType<typeof setInterval> | null = null

// Face processing context provided by the app (keeps processed IDs fresh)
let getFaceProcessedIds: (() => Set<string> | null) | null = null
let onFacesUploaded: (() => void) | null = null

export function setFaceContext(provider: () => Set<string> | null, uploaded: () => void) {
  getFaceProcessedIds = provider
  onFacesUploaded = uploaded
}

// Frame sampling positions (fractions of video duration) for face detection
const FACE_POSITIONS = [0.15, 0.4, 0.65, 0.9]
// Cap captured frame width to keep memory usage sane on 4K sources
const FRAME_MAX_WIDTH = 1280

// Flush detected dimensions to a callback and clear the buffer
export function flushDetectedDimensions(): Record<string, DetectedMeta> {
  const result: Record<string, DetectedMeta> = {}
  for (const [id, dims] of detectedDimensions) {
    result[id] = dims
  }
  detectedDimensions.clear()
  return result
}

// Set up a periodic flush that calls a callback with accumulated dimension data
let flushCallback: ((updates: Record<string, DetectedMeta>) => void) | null = null
export function setDimensionFlushCallback(cb: (updates: Record<string, DetectedMeta>) => void) {
  flushCallback = cb
  if (dimensionFlushTimer) clearInterval(dimensionFlushTimer)
  dimensionFlushTimer = setInterval(() => {
    if (detectedDimensions.size > 0 && flushCallback) {
      const data = flushDetectedDimensions()
      flushCallback(data)
    }
  }, 3000) // Flush every 3 seconds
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

// While the player is open, hidden face-detection streams would compete with
// playback for disk seeks and bandwidth; starting new jobs is stopped and the
// queue is dropped. Jobs already capturing a frame run to completion.
let facePaused = false
export function setFaceProcessingPaused(paused: boolean): void {
  facePaused = paused
  if (paused) faceQueue.length = 0
}

async function processFaces(videoId: string): Promise<void> {
  if (facePaused || faceProcessing.has(videoId)) return
  faceProcessing.add(videoId)
  if (faceActive < FACE_MAX_CONCURRENT) {
    faceActive++
    runFaceJob(videoId).finally(() => {
      faceActive--
      if (facePaused) return
      const next = faceQueue.shift()
      if (next) {
        faceActive++
        runFaceJob(next).finally(() => { faceActive-- })
      }
    })
  } else {
    faceQueue.push(videoId)
  }
}

async function runFaceJob(videoId: string): Promise<void> {
  let video: HTMLVideoElement | null = null
  try {
    video = await loadVideoElement(getVideoStreamUrl(videoId))
    const width = video.videoWidth || undefined
    const height = video.videoHeight || undefined
    const duration = isFinite(video.duration) ? video.duration : undefined
    const durationSec = duration || 0

    const canvases: HTMLCanvasElement[] = []
    for (const f of FACE_POSITIONS) {
      const canvas = await seekAndCapture(video, Math.max(0, durationSec * f))
      if (canvas) canvases.push(canvas)
    }
    releaseVideo(video)
    video = null

    if (width && height) {
      const meta: DetectedMeta = {
        width,
        height,
        resolution: classifyResolution(width, height),
        orientation: classifyOrientation(width, height),
      }
      if (duration !== undefined) {
        meta.duration = duration
        meta.durationCategory = classifyDuration(duration)
      }
      detectedDimensions.set(videoId, meta)
    }

    if (canvases.length === 0) return
    const ok = await loadFaceModels()
    if (!ok) return
    const allFaces: DetectedFace[] = []
    for (const canvas of canvases) {
      const faces = await detectFacesInCanvas(canvas)
      allFaces.push(...faces)
    }
    const unique = dedupeFaces(allFaces)
    // Upload even when empty: marks the video as face-processed
    await uploadFaces(videoId, unique)
    onFacesUploaded?.()
  } catch (err) {
    console.error('Face detection failed:', err)
  } finally {
    if (video) releaseVideo(video)
    faceProcessing.delete(videoId)
  }
}

// --- Video frame capture helpers ---

function loadVideoElement(src: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    video.crossOrigin = 'anonymous'
    video.muted = true
    video.preload = 'metadata'

    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Video load timeout'))
    }, 8000)

    const cleanup = () => {
      clearTimeout(timer)
      video.removeEventListener('loadedmetadata', onLoaded)
      video.removeEventListener('error', onError)
    }
    const onLoaded = () => {
      cleanup()
      resolve(video)
    }
    const onError = () => {
      cleanup()
      reject(new Error('Video failed to load'))
    }

    video.addEventListener('loadedmetadata', onLoaded)
    video.addEventListener('error', onError)
    video.src = src
  })
}

function releaseVideo(video: HTMLVideoElement) {
  video.removeAttribute('src')
  video.load()
}

function seekAndCapture(video: HTMLVideoElement, position: number): Promise<HTMLCanvasElement | null> {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => finish(null), 8000)

    const finish = (canvas: HTMLCanvasElement | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      resolve(canvas)
    }

    const onSeeked = () => {
      try {
        const w = video.videoWidth
        const h = video.videoHeight
        if (!w || !h) { finish(null); return }
        const scale = Math.min(1, FRAME_MAX_WIDTH / w)
        const canvas = document.createElement('canvas')
        canvas.width = Math.round(w * scale)
        canvas.height = Math.round(h * scale)
        const ctx = canvas.getContext('2d')
        if (!ctx) { finish(null); return }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
        finish(canvas)
      } catch {
        finish(null)
      }
    }
    const onError = () => finish(null)

    video.addEventListener('seeked', onSeeked)
    video.addEventListener('error', onError)
    if (Math.abs(video.currentTime - position) < 0.001) {
      // Already at the target position
      onSeeked()
    } else {
      try {
        video.currentTime = position
      } catch {
        finish(null)
      }
    }
  })
}
