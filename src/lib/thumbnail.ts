import { getVideoStreamUrl, getThumbnailUrl, uploadThumbnail, uploadFaces } from './api'
import { classifyResolution, classifyOrientation, classifyDuration } from './types'
import type { Resolution, Orientation, DurationCategory } from './types'
import { loadFaceModels, detectFacesInCanvas, dedupeFaces, type DetectedFace } from './face-detect'

export interface ThumbnailResult {
  url: string | null
  width?: number
  height?: number
  resolution?: Resolution
  orientation?: Orientation
  duration?: number
  durationCategory?: DurationCategory
}

interface DetectedMeta {
  width: number
  height: number
  resolution: Resolution
  orientation: Orientation
  duration?: number
  durationCategory?: DurationCategory
}

// In-memory cache to avoid re-generating
const thumbCache = new Map<string, string>()
// Track failed IDs to avoid retrying
const failedIds = new Set<string>()
// Track in-flight generation to avoid duplicates
const generating = new Map<string, Promise<ThumbnailResult>>()
// Concurrency control: max 3 simultaneous generations
let activeCount = 0
const MAX_CONCURRENT = 3
const queue: Array<{ videoId: string; resolve: (v: ThumbnailResult) => void }> = []

// Store detected dimensions for batch upload
const detectedDimensions = new Map<string, DetectedMeta>()
let dimensionFlushTimer: ReturnType<typeof setTimeout> | null = null

// Face processing context provided by the app (keeps processed IDs fresh)
let getFaceProcessedIds: (() => Set<string> | null) | null = null
let onFacesUploaded: (() => void) | null = null

export function setFaceContext(provider: () => Set<string> | null, uploaded: () => void) {
  getFaceProcessedIds = provider
  onFacesUploaded = uploaded
}

// Frame sampling positions (fractions of video duration)
const THUMB_POSITION = 0.25
const FACE_POSITIONS = [0.15, 0.4, 0.65, 0.9]
// Cap captured frame width to keep memory usage sane on 4K sources
const FRAME_MAX_WIDTH = 1280

export function getCachedThumbnail(videoId: string): string | null {
  return thumbCache.get(videoId) ?? null
}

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
  // Start periodic flush
  if (dimensionFlushTimer) clearInterval(dimensionFlushTimer)
  dimensionFlushTimer = setInterval(() => {
    if (detectedDimensions.size > 0 && flushCallback) {
      const data = flushDetectedDimensions()
      flushCallback(data)
    }
  }, 3000) // Flush every 3 seconds
}

export async function generateThumbnail(videoId: string): Promise<string | null> {
  if (thumbCache.has(videoId)) return thumbCache.get(videoId)!
  if (failedIds.has(videoId)) return null

  const existing = generating.get(videoId)
  if (existing) return existing.then(r => r.url)

  const promise = new Promise<ThumbnailResult>((resolve) => {
    if (activeCount < MAX_CONCURRENT) {
      activeCount++
      runGenerate(videoId).then(resolve)
    } else {
      queue.push({ videoId, resolve })
    }
  })

  generating.set(videoId, promise)
  promise.finally(() => generating.delete(videoId))
  return promise.then(r => r.url)
}

function processQueue() {
  while (queue.length > 0 && activeCount < MAX_CONCURRENT) {
    const next = queue.shift()!
    activeCount++
    runGenerate(next.videoId).then(next.resolve)
  }
}

async function runGenerate(videoId: string): Promise<ThumbnailResult> {
  try {
    const result = await doGenerate(videoId)
    if (!result.url) failedIds.add(videoId)
    return result
  } catch {
    failedIds.add(videoId)
    return { url: null }
  } finally {
    activeCount--
    processQueue()
  }
}

async function doGenerate(videoId: string): Promise<ThumbnailResult> {
  // Check server thumbnail cache (HEAD request to avoid noisy 404 bodies)
  let cachedResult: ThumbnailResult | null = null
  try {
    const res = await fetch(getThumbnailUrl(videoId), { method: 'HEAD' })
    if (res.ok) {
      const imgRes = await fetch(getThumbnailUrl(videoId))
      const blob = await imgRes.blob()
      const url = URL.createObjectURL(blob)
      thumbCache.set(videoId, url)
      cachedResult = { url }
    }
  } catch {
    // Not on server
  }

  const processed = getFaceProcessedIds?.() ?? null
  const needsFaces = !processed || !processed.has(videoId)
  // Fast path: thumbnail cached and faces already processed
  if (cachedResult && !needsFaces) return cachedResult

  // Load the video once and capture frames for both thumbnail and face detection
  let thumbDataUrl: string | null = null
  let width: number | undefined
  let height: number | undefined
  let duration: number | undefined
  const faceCanvases: HTMLCanvasElement[] = []

  try {
    const video = await loadVideoElement(getVideoStreamUrl(videoId))
    width = video.videoWidth || undefined
    height = video.videoHeight || undefined
    duration = isFinite(video.duration) ? video.duration : undefined

    const thumbSeek = Math.min((duration || 0) * THUMB_POSITION, 3)
    const positions = new Set<number>()
    positions.add(Math.max(0, thumbSeek))
    if (needsFaces) {
      for (const p of FACE_POSITIONS) {
        positions.add(Math.max(0, (duration || 0) * p))
      }
    }

    for (const pos of [...positions].sort((a, b) => a - b)) {
      const canvas = await seekAndCapture(video, pos)
      if (!canvas) continue
      if (thumbDataUrl === null && Math.abs(pos - thumbSeek) < 0.01) {
        thumbDataUrl = downscaleToDataUrl(canvas, 320)
      }
      if (needsFaces) faceCanvases.push(canvas)
    }

    releaseVideo(video)
  } catch {
    // Video couldn't be decoded (unsupported format etc.)
  }

  // Persist thumbnail + detected dimensions (same behavior as before)
  if (thumbDataUrl && !cachedResult) {
    const blob = dataUrlToBlob(thumbDataUrl)
    const url = URL.createObjectURL(blob)
    thumbCache.set(videoId, url)
    uploadThumbnail(videoId, thumbDataUrl).catch(() => {})
    cachedResult = { url }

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
  }

  // Run face detection on the sampled frames
  if (needsFaces && faceCanvases.length > 0) {
    try {
      const ok = await loadFaceModels()
      if (ok) {
        const allFaces: DetectedFace[] = []
        for (const canvas of faceCanvases) {
          const faces = await detectFacesInCanvas(canvas)
          allFaces.push(...faces)
        }
        const unique = dedupeFaces(allFaces)
        // Upload even when empty: marks the video as face-processed
        await uploadFaces(videoId, unique)
        onFacesUploaded?.()
      }
    } catch (err) {
      console.error('Face detection failed:', err)
    }
  }

  return cachedResult ?? { url: null }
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

function downscaleToDataUrl(source: HTMLCanvasElement, maxWidth: number): string | null {
  const w = source.width
  const h = source.height
  if (!w || !h) return null
  const scale = Math.min(1, maxWidth / w)
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.7)
}

function dataUrlToBlob(dataUrl: string): Blob {
  const parts = dataUrl.split(',')
  const mime = parts[0].match(/:(.*?);/)?.[1] || 'image/jpeg'
  const b64 = atob(parts[1])
  const arr = new Uint8Array(b64.length)
  for (let i = 0; i < b64.length; i++) {
    arr[i] = b64.charCodeAt(i)
  }
  return new Blob([arr], { type: mime })
}
