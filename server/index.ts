import express from 'express'
import cors from 'cors'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import { v4 as uuidv4 } from 'uuid'

const app = express()
const PORT = 3001

app.use(cors())
app.use(express.json({ limit: '2mb' }))

// Data file path
const DATA_DIR = path.join(process.cwd(), 'data')
const DATA_FILE = path.join(DATA_DIR, 'app-data.json')
const THUMB_DIR = path.join(DATA_DIR, 'thumbnails')
const FACES_DIR = path.join(DATA_DIR, 'faces')

// Video extensions
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm',
  '.m4v', '.mpg', '.mpeg', '.3gp', '.ts', '.vob', '.rmvb', '.rm'
])

const DEFAULT_COUNTRIES = ['China', 'USA', 'Japan', 'Korea', 'UK', 'France', 'Germany', 'India', 'Thailand', 'Other']
const DEFAULT_SCENES = ['Daily', 'Travel', 'Sports', 'Music', 'Tutorial', 'Gaming', 'Food', 'Nature', 'City', 'Other']
const DEFAULT_PERSONS = ['Other']

// --- Data persistence ---

interface Tag {
  id: string
  name: string
  color: string
}

interface VideoMeta {
  width?: number
  height?: number
  resolution?: string
  orientation?: string
  duration?: number
  durationCategory?: string
  rating: number
  country: string
  scene: string
  person: string
}

interface FaceRecord {
  id: string
  videoId: string
  clusterId: string
  descriptor: number[]
  createdAt: number
}

interface FaceCluster {
  id: string
  name: string
  centroid: number[]
  faceIds: string[]
  createdAt: number
}

interface AppData {
  tags: Tag[]
  videoTags: Record<string, string[]>
  videoMeta: Record<string, VideoMeta>
  countries: string[]
  scenes: string[]
  persons: string[]
  scanPaths: string[]
  faceProcessed: Record<string, boolean>
  faces: Record<string, FaceRecord>
  faceClusters: Record<string, FaceCluster>
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  if (!fs.existsSync(THUMB_DIR)) {
    fs.mkdirSync(THUMB_DIR, { recursive: true })
  }
  if (!fs.existsSync(FACES_DIR)) {
    fs.mkdirSync(FACES_DIR, { recursive: true })
  }
}

function loadData(): AppData {
  ensureDataDir()
  if (fs.existsSync(DATA_FILE)) {
    const raw = fs.readFileSync(DATA_FILE, 'utf-8')
    const data = JSON.parse(raw)
    // Migrate old data
    if (!data.videoMeta) data.videoMeta = {}
    if (!data.countries) data.countries = DEFAULT_COUNTRIES
    if (!data.scenes) data.scenes = DEFAULT_SCENES
    if (!data.persons) data.persons = DEFAULT_PERSONS
    if (!data.faceProcessed) data.faceProcessed = {}
    if (!data.faces) data.faces = {}
    if (!data.faceClusters) data.faceClusters = {}
    return data
  }
  const defaultData: AppData = {
    tags: [
      { id: uuidv4(), name: 'Favorite', color: 'red' },
      { id: uuidv4(), name: 'Watch Later', color: 'blue' },
      { id: uuidv4(), name: 'Tutorial', color: 'green' },
      { id: uuidv4(), name: 'Music', color: 'purple' },
      { id: uuidv4(), name: 'Movie', color: 'orange' },
    ],
    videoTags: {},
    videoMeta: {},
    countries: DEFAULT_COUNTRIES,
    scenes: DEFAULT_SCENES,
    persons: DEFAULT_PERSONS,
    scanPaths: [],
    faceProcessed: {},
    faces: {},
    faceClusters: {},
  }
  saveData(defaultData)
  return defaultData
}

function saveData(data: AppData) {
  ensureDataDir()
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8')
}

// --- Helpers ---

function generateVideoId(filePath: string): string {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

// --- Face clustering helpers ---
const FACE_DISTANCE_THRESHOLD = 0.55

function euclideanDistance(a: number[], b: number[]): number {
  let sum = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = a[i] - b[i]
    sum += d * d
  }
  return Math.sqrt(sum)
}

function getFaceThumbPath(faceId: string): string {
  return path.join(FACES_DIR, `${faceId}.jpg`)
}

function saveFaceThumb(faceId: string, dataUrl: string): boolean {
  const base64 = dataUrl.split(',')[1]
  if (!base64) return false
  ensureDataDir()
  fs.writeFileSync(getFaceThumbPath(faceId), Buffer.from(base64, 'base64'))
  return true
}

const defaultMeta: VideoMeta = { rating: 0, country: '', scene: '', person: '' }

interface VideoInfo {
  id: string
  name: string
  path: string
  size: number
  extension: string
  lastModified: number
  tagIds: string[]
  meta: VideoMeta
}

function scanDirectory(dirPath: string, videoTags: Record<string, string[]>, videoMeta: Record<string, VideoMeta>): VideoInfo[] {
  const videos: VideoInfo[] = []

  function walk(dir: string) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(fullPath)
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase()
          if (VIDEO_EXTENSIONS.has(ext)) {
            const stat = fs.statSync(fullPath)
            const id = generateVideoId(fullPath)
            videos.push({
              id,
              name: entry.name,
              path: fullPath,
              size: stat.size,
              extension: ext.slice(1),
              lastModified: stat.mtimeMs,
              tagIds: videoTags[id] || [],
              meta: videoMeta[id] || { ...defaultMeta },
            })
          }
        }
      }
    } catch {
      // Skip directories we can't read
    }
  }

  walk(dirPath)
  return videos
}

// --- Routes ---

// Get all scanned videos
app.get('/api/videos', (_req, res) => {
  const data = loadData()
  const allVideos: VideoInfo[] = []

  for (const scanPath of data.scanPaths) {
    if (fs.existsSync(scanPath)) {
      const videos = scanDirectory(scanPath, data.videoTags, data.videoMeta)
      allVideos.push(...videos)
    }
  }

  const seen = new Set<string>()
  const unique = allVideos.filter(v => {
    if (seen.has(v.id)) return false
    seen.add(v.id)
    return true
  })

  unique.sort((a, b) => b.lastModified - a.lastModified)
  res.json({ success: true, data: { videos: unique, total: unique.length } })
})

// --- Scan paths ---
app.get('/api/scan-paths', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scanPaths })
})

app.post('/api/scan-paths', (req, res) => {
  const { path: scanPath } = req.body
  if (!scanPath || typeof scanPath !== 'string') {
    res.status(400).json({ success: false, error: 'Path is required' })
    return
  }
  const normalizedPath = path.resolve(scanPath)
  if (!fs.existsSync(normalizedPath)) {
    res.status(400).json({ success: false, error: 'Path does not exist' })
    return
  }
  const data = loadData()
  if (!data.scanPaths.includes(normalizedPath)) {
    data.scanPaths.push(normalizedPath)
    saveData(data)
  }
  res.json({ success: true, data: data.scanPaths })
})

app.delete('/api/scan-paths', (req, res) => {
  const { path: scanPath } = req.body
  const data = loadData()
  data.scanPaths = data.scanPaths.filter(p => p !== scanPath)
  saveData(data)
  res.json({ success: true, data: data.scanPaths })
})

// --- Tags ---
app.get('/api/tags', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.tags })
})

app.post('/api/tags', (req, res) => {
  const { name, color } = req.body
  if (!name || typeof name !== 'string') {
    res.status(400).json({ success: false, error: 'Name is required' })
    return
  }
  const data = loadData()
  const tag: Tag = { id: uuidv4(), name: name.trim(), color: color || 'blue' }
  data.tags.push(tag)
  saveData(data)
  res.json({ success: true, data: tag })
})

app.put('/api/tags/:id', (req, res) => {
  const { id } = req.params
  const { name, color } = req.body
  const data = loadData()
  const tag = data.tags.find(t => t.id === id)
  if (!tag) { res.status(404).json({ success: false, error: 'Tag not found' }); return }
  if (name) tag.name = name.trim()
  if (color) tag.color = color
  saveData(data)
  res.json({ success: true, data: tag })
})

app.delete('/api/tags/:id', (req, res) => {
  const { id } = req.params
  const data = loadData()
  data.tags = data.tags.filter(t => t.id !== id)
  for (const videoId of Object.keys(data.videoTags)) {
    data.videoTags[videoId] = data.videoTags[videoId].filter(tid => tid !== id)
  }
  saveData(data)
  res.json({ success: true })
})

// --- Video tags ---
app.put('/api/videos/:id/tags', (req, res) => {
  const { id } = req.params
  const { tagIds } = req.body
  if (!Array.isArray(tagIds)) {
    res.status(400).json({ success: false, error: 'tagIds must be an array' })
    return
  }
  const data = loadData()
  data.videoTags[id] = tagIds
  saveData(data)
  res.json({ success: true, data: { id, tagIds } })
})

// --- Video meta (resolution, rating, country, scene) ---
app.put('/api/videos/:id/meta', (req, res) => {
  const { id } = req.params
  const meta = req.body
  const data = loadData()
  data.videoMeta[id] = { ...(data.videoMeta[id] || { ...defaultMeta }), ...meta }
  saveData(data)
  res.json({ success: true, data: data.videoMeta[id] })
})

// Batch update meta (for auto-detected resolution/orientation)
app.post('/api/videos/batch-meta', (req, res) => {
  const { updates } = req.body
  if (!updates || typeof updates !== 'object') {
    res.status(400).json({ success: false, error: 'updates object required' })
    return
  }
  const data = loadData()
  for (const [videoId, meta] of Object.entries(updates as Record<string, Partial<VideoMeta>>)) {
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), ...meta }
  }
  saveData(data)
  res.json({ success: true })
})

// --- Countries & Scenes lists ---
app.get('/api/countries', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.countries })
})

app.put('/api/countries', (req, res) => {
  const { countries } = req.body
  if (!Array.isArray(countries)) {
    res.status(400).json({ success: false, error: 'countries array required' })
    return
  }
  const data = loadData()
  data.countries = countries
  saveData(data)
  res.json({ success: true, data: data.countries })
})

app.get('/api/scenes', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scenes })
})

app.put('/api/scenes', (req, res) => {
  const { scenes } = req.body
  if (!Array.isArray(scenes)) {
    res.status(400).json({ success: false, error: 'scenes array required' })
    return
  }
  const data = loadData()
  data.scenes = scenes
  saveData(data)
  res.json({ success: true, data: data.scenes })
})

app.get('/api/persons', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.persons })
})

app.put('/api/persons', (req, res) => {
  const { persons } = req.body
  if (!Array.isArray(persons)) {
    res.status(400).json({ success: false, error: 'persons array required' })
    return
  }
  const data = loadData()
  data.persons = persons
  saveData(data)
  res.json({ success: true, data: data.persons })
})

// --- Safe file streaming ---
// Destroy the read stream when the client disconnects mid-stream; otherwise
// aborted range requests leak file handles until the server hits EMFILE.
function streamFile(filePath: string, res: express.Response, options?: { start?: number; end?: number }) {
  const stream = fs.createReadStream(filePath, options)
  stream.pipe(res)
  res.on('close', () => { if (!stream.destroyed) stream.destroy() })
}

// --- Video streaming ---
app.get('/video-stream/:videoId', (req, res) => {
  const { videoId } = req.params
  const data = loadData()

  let targetVideo: VideoInfo | null = null
  for (const scanPath of data.scanPaths) {
    if (fs.existsSync(scanPath)) {
      const videos = scanDirectory(scanPath, data.videoTags, data.videoMeta)
      const found = videos.find(v => v.id === videoId)
      if (found) { targetVideo = found; break }
    }
  }

  if (!targetVideo || !fs.existsSync(targetVideo.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }

  const stat = fs.statSync(targetVideo.path)
  const fileSize = stat.size
  const range = req.headers.range

  const mimeTypes: Record<string, string> = {
    mp4: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
    mov: 'video/quicktime', wmv: 'video/x-ms-wmv', flv: 'video/x-flv',
    webm: 'video/webm', m4v: 'video/x-m4v', mpg: 'video/mpeg',
    mpeg: 'video/mpeg', '3gp': 'video/3gpp', ts: 'video/mp2t',
  }
  const contentType = mimeTypes[targetVideo.extension] || 'video/mp4'

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-')
    const start = parseInt(parts[0], 10)
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1
    const chunkSize = end - start + 1
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
    })
    streamFile(targetVideo.path, res, { start, end })
  } else {
    res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': contentType })
    streamFile(targetVideo.path, res)
  }
})

// --- Thumbnail cache ---
function getThumbPath(videoId: string): string {
  return path.join(THUMB_DIR, `${videoId}.jpg`)
}

function findVideo(data: AppData, videoId: string): VideoInfo | null {
  for (const scanPath of data.scanPaths) {
    if (fs.existsSync(scanPath)) {
      const videos = scanDirectory(scanPath, data.videoTags, data.videoMeta)
      const found = videos.find(v => v.id === videoId)
      if (found) return found
    }
  }
  return null
}

// On-demand server-side thumbnail generation with ffmpeg.
// A capped pool of ffmpeg processes keeps burst scrolls from forking hundreds.
const THUMB_WIDTH = 320
const FFMPEG_MAX_CONCURRENT = 4
let activeFfmpeg = 0
const ffmpegWaiters: Array<() => void> = []
const thumbJobs = new Map<string, Promise<boolean>>()

function runFfmpeg(args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { resolve(false); return }
      activeFfmpeg++
      const proc = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true })
      proc.stderr?.on('data', (d: Buffer) => console.error('[ffmpeg]', d.toString().trim()))
      proc.on('close', code => finish(code === 0))
      proc.on('error', (err: Error) => { console.error('[ffmpeg spawn error]', err.message); finish(false) })
      function finish(ok: boolean) {
        activeFfmpeg--
        const next = ffmpegWaiters.shift()
        if (next) next()
        resolve(ok)
      }
    }
    launch()
  })
}

async function writeThumbnailFrame(videoPath: string, seekPos: number | null, outPath: string): Promise<boolean> {
  const args = seekPos !== null ? ['-ss', seekPos.toFixed(1)] : []
  args.push('-i', videoPath, '-frames:v', '1', '-vf', `scale=${THUMB_WIDTH}:-2`, '-q:v', '4', outPath)
  const ok = await runFfmpeg(args)
  return ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 0
}

function ensureThumbnail(video: VideoInfo): Promise<boolean> {
  const thumbPath = getThumbPath(video.id)
  if (fs.existsSync(thumbPath)) return Promise.resolve(true)

  const pending = thumbJobs.get(video.id)
  if (pending) return pending

  const job = (async () => {
    const duration = video.meta.duration
    const candidates: Array<number | null> = duration && duration > 4
      ? [Math.min(duration * 0.25, duration - 2)]
      : duration
        ? [1]
        : [30, null]
    for (const pos of candidates) {
      // Keep a .jpg extension: ffmpeg infers the output format from it
      const tmpPath = `${thumbPath.slice(0, -4)}.tmp.jpg`
      try {
        if (await writeThumbnailFrame(video.path, pos, tmpPath)) {
          fs.renameSync(tmpPath, thumbPath)
          return true
        }
      } finally {
        fs.rmSync(tmpPath, { force: true })
      }
    }
    return false
  })()

  thumbJobs.set(video.id, job)
  job.finally(() => thumbJobs.delete(video.id))
  return job
}

app.get('/api/thumbnails/:videoId', async (req, res) => {
  const { videoId } = req.params
  const thumbPath = getThumbPath(videoId)

  if (!fs.existsSync(thumbPath)) {
    const data = loadData()
    const video = findVideo(data, videoId)
    if (!video || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    await ensureThumbnail(video)
  }

  if (fs.existsSync(thumbPath)) {
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'public, max-age=604800')
    streamFile(thumbPath, res)
  } else {
    res.status(404).json({ success: false, error: 'Thumbnail could not be generated' })
  }
})

app.post('/api/thumbnails/:videoId', (req, res) => {
  const { videoId } = req.params
  const { dataUrl } = req.body
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    res.status(400).json({ success: false, error: 'Invalid image data' })
    return
  }
  ensureDataDir()
  const base64 = dataUrl.split(',')[1]
  if (!base64) { res.status(400).json({ success: false, error: 'Invalid data URL' }); return }
  const thumbPath = getThumbPath(videoId)
  fs.writeFileSync(thumbPath, Buffer.from(base64, 'base64'))
  res.json({ success: true })
})

// --- Face recognition ---
app.post('/api/faces/batch', (req, res) => {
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
  const existingClusterIds = new Set(
    Object.values(data.faces).filter(f => f.videoId === videoId).map(f => f.clusterId)
  )
  const created: Array<{ id: string; clusterId: string }> = []

  for (const face of faces) {
    if (!face || !Array.isArray(face.descriptor) || face.descriptor.length !== 128) continue
    if (!face.thumbDataUrl || typeof face.thumbDataUrl !== 'string' || !face.thumbDataUrl.startsWith('data:image/')) continue
    const descriptor: number[] = face.descriptor.map(Number)

    // Find the nearest existing cluster
    let bestCluster: FaceCluster | null = null
    let bestDist = Infinity
    for (const cluster of Object.values(data.faceClusters)) {
      const dist = euclideanDistance(descriptor, cluster.centroid)
      if (dist < bestDist) { bestDist = dist; bestCluster = cluster }
    }

    if (bestCluster && bestDist < FACE_DISTANCE_THRESHOLD) {
      // Person already recorded for this video
      if (existingClusterIds.has(bestCluster.id)) continue
      const faceId = uuidv4()
      const n = bestCluster.faceIds.length
      bestCluster.centroid = bestCluster.centroid.map((c, i) => (c * n + descriptor[i]) / (n + 1))
      bestCluster.faceIds.push(faceId)
      data.faces[faceId] = { id: faceId, videoId, clusterId: bestCluster.id, descriptor, createdAt: Date.now() }
      existingClusterIds.add(bestCluster.id)
      if (saveFaceThumb(faceId, face.thumbDataUrl)) created.push({ id: faceId, clusterId: bestCluster.id })
    } else {
      // Create a new person group
      const faceId = uuidv4()
      const clusterId = uuidv4()
      const name = `Person ${Object.keys(data.faceClusters).length + 1}`
      data.faceClusters[clusterId] = { id: clusterId, name, centroid: [...descriptor], faceIds: [faceId], createdAt: Date.now() }
      data.faces[faceId] = { id: faceId, videoId, clusterId, descriptor, createdAt: Date.now() }
      existingClusterIds.add(clusterId)
      if (saveFaceThumb(faceId, face.thumbDataUrl)) created.push({ id: faceId, clusterId })
    }
  }

  // Mark as processed even when no faces were detected
  data.faceProcessed[videoId] = true
  saveData(data)
  res.json({ success: true, data: { created } })
})

app.get('/api/faces', (_req, res) => {
  const data = loadData()
  const clusters = Object.values(data.faceClusters)
    .map(c => {
      const videoIds = [...new Set(c.faceIds.map(fid => data.faces[fid]?.videoId).filter((v): v is string => !!v))]
      return {
        id: c.id,
        name: c.name,
        faceCount: c.faceIds.length,
        videoIds,
        repFaceUrl: c.faceIds.length > 0 ? `/api/face-thumbs/${c.faceIds[0]}` : '',
      }
    })
    .sort((a, b) => b.videoIds.length - a.videoIds.length)
  res.json({ success: true, data: { clusters, processedVideoIds: Object.keys(data.faceProcessed) } })
})

app.get('/api/face-thumbs/:faceId', (req, res) => {
  const { faceId } = req.params
  const thumbPath = getFaceThumbPath(faceId)
  if (fs.existsSync(thumbPath)) {
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'public, max-age=86400')
    streamFile(thumbPath, res)
  } else {
    res.status(404).json({ success: false, error: 'Face thumbnail not found' })
  }
})

app.put('/api/face-clusters/:id', (req, res) => {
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
  saveData(data)
  res.json({ success: true, data: cluster })
})

app.delete('/api/face-clusters/:id', (req, res) => {
  const { id } = req.params
  const data = loadData()
  const cluster = data.faceClusters[id]
  if (!cluster) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  for (const faceId of cluster.faceIds) {
    delete data.faces[faceId]
    const thumb = getFaceThumbPath(faceId)
    if (fs.existsSync(thumb)) fs.unlinkSync(thumb)
  }
  delete data.faceClusters[id]
  saveData(data)
  res.json({ success: true })
})

app.post('/api/face-clusters/merge', (req, res) => {
  const { sourceId, targetId } = req.body
  if (!sourceId || !targetId || sourceId === targetId) {
    res.status(400).json({ success: false, error: 'sourceId and targetId are required' })
    return
  }
  const data = loadData()
  const source = data.faceClusters[sourceId]
  const target = data.faceClusters[targetId]
  if (!source || !target) { res.status(404).json({ success: false, error: 'Cluster not found' }); return }
  for (const faceId of source.faceIds) {
    const face = data.faces[faceId]
    if (face) face.clusterId = targetId
    target.faceIds.push(faceId)
  }
  // Recompute centroid from all member descriptors
  const descriptors = target.faceIds
    .map(fid => data.faces[fid]?.descriptor)
    .filter((d): d is number[] => Array.isArray(d))
  if (descriptors.length > 0) {
    target.centroid = descriptors[0].map((_, i) =>
      descriptors.reduce((s, d) => s + d[i], 0) / descriptors.length
    )
  }
  delete data.faceClusters[sourceId]
  saveData(data)
  res.json({ success: true, data: target })
})

app.listen(PORT, () => {
  console.log(`VideoVault API server running at http://localhost:${PORT}`)
})