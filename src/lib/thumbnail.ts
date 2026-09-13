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
// Thumbnails confirmed good in a previous session: self-heal analysis passed or
// freshly generated and uploaded. Verified IDs are served via the browser HTTP
// cache (Cache-Control max-age) on later visits, skipping the image re-download.
const VERIFIED_KEY = 'videovault:verified-thumbs'

function loadVerifiedThumbs(): Set<string> {
  try {
    if (typeof localStorage === 'undefined') return new Set()
    const arr = JSON.parse(localStorage.getItem(VERIFIED_KEY) ?? '[]')
    return new Set(Array.isArray(arr) ? arr : [])
  } catch {
    return new Set()
  }
}

const verifiedThumbs = loadVerifiedThumbs()
let verifiedSaveTimer: ReturnType<typeof setTimeout> | null = null

function markVerified(videoId: string) {
  if (verifiedThumbs.has(videoId)) return
  verifiedThumbs.add(videoId)
  if (verifiedSaveTimer) clearTimeout(verifiedSaveTimer)
  verifiedSaveTimer = setTimeout(() => {
    try {
      localStorage.setItem(VERIFIED_KEY, JSON.stringify([...verifiedThumbs]))
    } catch {
      // Quota exceeded — the in-memory set still works for this session
    }
  }, 2000)
}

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
const THUMB_CANDIDATE_POSITIONS = [0.1, 0.25, 0.4, 0.6]
const FACE_POSITIONS = [0.15, 0.4, 0.65, 0.9]
// Cap captured frame width to keep memory usage sane on 4K sources
const FRAME_MAX_WIDTH = 1280
// Analysis resolution for frame quality scoring
const ANALYSIS_WIDTH = 48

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
  const processed = getFaceProcessedIds?.() ?? null
  const needsFaces = !processed || !processed.has(videoId)

  // Check server thumbnail cache (HEAD request to avoid noisy 404 bodies)
  let cachedResult: ThumbnailResult | null = null
  if (verifiedThumbs.has(videoId)) {
    // Already verified good: probe existence with a light HEAD, then let the
    // <img> load from the browser HTTP cache instead of downloading it here.
    try {
      const res = await fetch(getThumbnailUrl(videoId), { method: 'HEAD' })
      if (res.ok) {
        const url = getThumbnailUrl(videoId)
        thumbCache.set(videoId, url)
        cachedResult = { url }
      }
    } catch {
      // Server unreachable — fall through to local capture
    }
  } else {
    try {
      const res = await fetch(getThumbnailUrl(videoId), { method: 'HEAD', cache: 'no-store' })
      if (res.ok) {
        const imgRes = await fetch(getThumbnailUrl(videoId), { cache: 'no-store' })
        const blob = await imgRes.blob()
        // Self-heal: thumbnails captured by older logic may be black intro frames
        const stats = await analyzeImageBlob(blob)
        if (!stats || !isUninformativeFrame(stats)) {
          const url = URL.createObjectURL(blob)
          thumbCache.set(videoId, url)
          cachedResult = { url }
          markVerified(videoId)
        }
      }
    } catch {
      // Not on server
    }
  }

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

    const durationSec = duration || 0
    const faceFractions = needsFaces ? FACE_POSITIONS : []
    const allFractions = [...new Set([...THUMB_CANDIDATE_POSITIONS, ...faceFractions])].sort((a, b) => a - b)

    const captures = new Map<number, HTMLCanvasElement>()
    for (const f of allFractions) {
      const canvas = await seekAndCapture(video, Math.max(0, durationSec * f))
      if (canvas) captures.set(f, canvas)
    }

    releaseVideo(video)

    thumbDataUrl = pickBestThumbnail(captures)
    if (needsFaces) {
      for (const f of FACE_POSITIONS) {
        const canvas = captures.get(f)
        if (canvas) faceCanvases.push(canvas)
      }
    }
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
    markVerified(videoId)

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

// --- Frame quality analysis ---

interface FrameStats {
  brightness: number
  variance: number
}

function analyzeCanvasPixels(source: HTMLCanvasElement): FrameStats | null {
  const w = source.width
  const h = source.height
  if (!w || !h) return null
  const ctx = source.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  let data: Uint8ClampedArray
  try {
    data = ctx.getImageData(0, 0, w, h).data
  } catch {
    return null
  }
  const count = w * h
  const lums = new Float32Array(count)
  let sum = 0
  for (let i = 0; i < count; i++) {
    const r = data[i * 4]
    const g = data[i * 4 + 1]
    const b = data[i * 4 + 2]
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    lums[i] = lum
    sum += lum
  }
  const brightness = sum / count
  let vsum = 0
  for (let i = 0; i < count; i++) {
    const d = lums[i] - brightness
    vsum += d * d
  }
  return { brightness, variance: vsum / count }
}

function analyzeDrawnFrame(source: CanvasImageSource, srcWidth: number, srcHeight: number): FrameStats | null {
  if (!srcWidth || !srcHeight) return null
  const scale = Math.min(1, ANALYSIS_WIDTH / srcWidth)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(srcWidth * scale))
  canvas.height = Math.max(1, Math.round(srcHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return analyzeCanvasPixels(canvas)
}

function analyzeImageBlob(blob: Blob): Promise<FrameStats | null> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.onload = () => {
      const stats = analyzeDrawnFrame(img, img.naturalWidth, img.naturalHeight)
      URL.revokeObjectURL(url)
      resolve(stats)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      resolve(null)
    }
    img.src = url
  })
}

// Black frames and dark logo-intro screens make useless thumbnails
function isUninformativeFrame(stats: FrameStats): boolean {
  if (stats.brightness < 18) return true
  return stats.brightness < 45 && stats.variance < 120
}

// Score thumbnail candidates and return the data URL of the best frame
function pickBestThumbnail(captures: Map<number, HTMLCanvasElement>): string | null {
  let best: { canvas: HTMLCanvasElement; score: number } | null = null
  let fallback: { canvas: HTMLCanvasElement; brightness: number } | null = null
  for (const f of THUMB_CANDIDATE_POSITIONS) {
    const canvas = captures.get(f)
    if (!canvas) continue
    const stats = analyzeDrawnFrame(canvas, canvas.width, canvas.height)
    if (!stats) continue
    if (!fallback || stats.brightness > fallback.brightness) {
      fallback = { canvas, brightness: stats.brightness }
    }
    if (isUninformativeFrame(stats)) continue
    const score = stats.variance * Math.min(1, stats.brightness / 60)
    if (!best || score > best.score) best = { canvas, score }
  }
  const chosen = best?.canvas ?? fallback?.canvas ?? null
  return chosen ? downscaleToDataUrl(chosen, 320) : null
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
