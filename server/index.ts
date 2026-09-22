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
const SHOTS_DIR = path.join(DATA_DIR, 'shots')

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
  device?: string
  rating: number
  country: string
  scene: string
  person: string
  cover?: { version: number; shotIndex: number; shotVersion: number }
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
  if (!fs.existsSync(SHOTS_DIR)) {
    fs.mkdirSync(SHOTS_DIR, { recursive: true })
  }
}

function loadData(readOnly = false): AppData {
  if (!readOnly) ensureDataDir()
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
  if (!readOnly) saveData(defaultData)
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

// Mirror of the frontend duration classifier, used when the server fills
// in duration itself (e.g. during device probing).
function classifyDuration(seconds: number): string {
  const minutes = seconds / 60
  if (minutes < 1) return '<1min'
  if (minutes < 5) return '1-5min'
  if (minutes < 10) return '5-10min'
  if (minutes < 30) return '10-30min'
  if (minutes < 60) return '30-60min'
  return '>60min'
}

// --- Face clustering helpers ---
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

function computeFaceCentroid(descriptors: number[][]): number[] {
  if (descriptors.length === 0) return []
  return descriptors[0].map((_, i) =>
    descriptors.reduce((sum, descriptor) => sum + descriptor[i] / descriptors.length, 0)
  )
}

function compareStableIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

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

function getActiveVideoIds(data: AppData): Set<string> {
  const ids = new Set<string>()
  for (const scanPath of data.scanPaths) {
    for (const video of scanDirectory(scanPath, data.videoTags, data.videoMeta)) {
      ids.add(video.id)
    }
  }
  return ids
}

function getActiveFaceClusters(data: AppData, videoIds: Set<string>, calculateCentroid = true): FaceCluster[] {
  return Object.values(data.faceClusters).flatMap(cluster => {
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

interface FaceMergePerson {
  id: string
  name: string
  faceCount: number
  videoCount: number
  faceUrls: string[]
}

interface FaceMergeSuggestion {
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

function meanNearestFaceDistance(representatives: FaceRecord[], faces: FaceRecord[]): number {
  let total = 0
  for (const representative of representatives) {
    let nearest = Infinity
    for (const face of faces) {
      nearest = Math.min(nearest, euclideanDistance(representative.descriptor, face.descriptor))
    }
    total += nearest
  }
  return total / representatives.length
}

function getFaceMergeSuggestions(data: AppData): { suggestions: FaceMergeSuggestion[], total: number } {
  // Validate historical descriptors before calculating suggestion centroids.
  const clusters = getActiveFaceClusters(data, getActiveVideoIds(data), false)
    .sort((a, b) => compareStableIds(a.id, b.id))
    .flatMap(cluster => {
      const faces = [...new Set(cluster.faceIds)]
        .map(id => data.faces[id])
        .filter(face => face && isValidFaceDescriptor(face.descriptor))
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
      return [{ person, faces, representatives }]
    })

  const suggestions: FaceMergeSuggestion[] = []
  for (let i = 0; i < clusters.length; i++) {
    for (let j = i + 1; j < clusters.length; j++) {
      const left = clusters[i]
      const right = clusters[j]
      if (left.person.id === right.person.id) continue
      // Each representative is compared with all valid active faces opposite it.
      const distance = Math.max(
        meanNearestFaceDistance(left.representatives, right.faces),
        meanNearestFaceDistance(right.representatives, left.faces)
      )
      if (Number.isFinite(distance) && distance <= FACE_MERGE_SUGGESTION_THRESHOLD) {
        suggestions.push({ left: left.person, right: right.person, distance })
      }
    }
  }
  suggestions.sort((a, b) => a.distance - b.distance
    || compareStableIds(a.left.id, b.left.id)
    || compareStableIds(a.right.id, b.right.id))
  return {
    suggestions: suggestions.slice(0, 20).map(suggestion => ({
      ...suggestion,
      distance: Math.round(suggestion.distance * 1000) / 1000,
    })),
    total: suggestions.length,
  }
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

function getCoverPath(videoId: string): string {
  return path.join(THUMB_DIR, `${videoId}.cover.jpg`)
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

// --- Container metadata probing ---
// `ffmpeg -i` prints the input's metadata (duration, EXIF make/model) to
// stderr and exits non-zero because no output file is given. Shares the
// ffmpeg process pool with thumbnail generation.
interface ProbeInfo {
  duration?: number
  device?: string
}

const probeJobs = new Map<string, Promise<ProbeInfo>>()

function parseProbeOutput(stderr: string): ProbeInfo {
  const result: ProbeInfo = {}
  const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (durationMatch) {
    result.duration = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
  }
  const make = stderr.match(/^\s*make\s*:\s*(.+)$/mi)?.[1]?.trim()
  const model = stderr.match(/^\s*model\s*:\s*(.+)$/mi)?.[1]?.trim()
  if (make && model && make.toLowerCase() !== model.toLowerCase()) {
    result.device = `${make} ${model}`
  } else if (make || model) {
    result.device = model || make
  }
  return result
}

function probeVideoInfo(videoPath: string): Promise<ProbeInfo> {
  return new Promise(resolve => {
    let settled = false
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { resolve({}); return }
      activeFfmpeg++
      const finish = (info: ProbeInfo) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeFfmpeg--
        const next = ffmpegWaiters.shift()
        if (next) next()
        resolve(info)
      }
      const proc = spawn(ffmpegPath, ['-hide_banner', '-i', videoPath], { windowsHide: true })
      let stderr = ''
      proc.stdout?.resume()
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      const timer = setTimeout(() => { try { proc.kill() } catch { /* already gone */ } finish({}) }, 20000)
      proc.on('close', () => finish(parseProbeOutput(stderr)))
      proc.on('error', () => finish({}))
    }
    launch()
  })
}

function probeVideoInfoCached(videoId: string, videoPath: string): Promise<ProbeInfo> {
  const pending = probeJobs.get(videoId)
  if (pending) return pending
  const job = probeVideoInfo(videoPath)
  probeJobs.set(videoId, job)
  job.finally(() => probeJobs.delete(videoId))
  return job
}

async function writeThumbnailFrame(videoPath: string, seekPos: number | null, outPath: string, width = THUMB_WIDTH): Promise<boolean> {
  const args = seekPos !== null ? ['-ss', seekPos.toFixed(1)] : []
  args.push('-i', videoPath, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', outPath)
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

// --- Random preview screenshots ---
const SHOT_COUNT = 36
const SHOT_WIDTH = 1280
const shotJobs = new Map<string, Promise<number[] | null>>()

function getShotsDir(videoId: string): string {
  return path.join(SHOTS_DIR, videoId)
}

function getShotMetaPath(videoId: string): string {
  return path.join(getShotsDir(videoId), 'meta.json')
}

function randomShotTimes(duration: number): number[] {
  const lo = Math.min(0.5, duration)
  const hi = Math.max(lo, duration - 0.5)
  const times: number[] = []
  for (let i = 0; i < SHOT_COUNT; i++) {
    times.push(lo + Math.random() * (hi - lo))
  }
  return times.sort((a, b) => a - b)
}

async function captureShot(videoPath: string, seekPos: number, outPath: string): Promise<boolean> {
  const tmpPath = outPath.replace(/\.jpg$/, '.tmp.jpg')
  try {
    if (await writeThumbnailFrame(videoPath, seekPos, tmpPath, SHOT_WIDTH)) {
      fs.renameSync(tmpPath, outPath)
      return true
    }
    return false
  } finally {
    fs.rmSync(tmpPath, { force: true })
  }
}

async function generateShots(video: VideoInfo): Promise<number[] | null> {
  let duration = video.meta.duration
  if (!duration || !isFinite(duration) || duration <= 0) {
    const info = await probeVideoInfoCached(video.id, video.path)
    duration = info.duration
  }
  if (!duration || !isFinite(duration) || duration <= 0) return null

  const dir = getShotsDir(video.id)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const times = randomShotTimes(duration)
  await Promise.all(times.map((t, i) => captureShot(video.path, t, path.join(dir, `${i + 1}.jpg`))))
  if (!times.some((_, i) => fs.existsSync(path.join(dir, `${i + 1}.jpg`)))) return null
  fs.writeFileSync(getShotMetaPath(video.id), JSON.stringify({ times, width: SHOT_WIDTH, generatedAt: Date.now() }))
  return times
}

function ensureShots(video: VideoInfo): Promise<number[] | null> {
  const metaPath = getShotMetaPath(video.id)
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      if (Array.isArray(meta.times) && meta.times.length === SHOT_COUNT && meta.width === SHOT_WIDTH) return Promise.resolve(meta.times)
    } catch {
      // Fall through and regenerate
    }
  }
  const pending = shotJobs.get(video.id)
  if (pending) return pending
  const job = generateShots(video)
  shotJobs.set(video.id, job)
  job.finally(() => shotJobs.delete(video.id))
  return job
}

async function regenerateShots(video: VideoInfo): Promise<number[] | null> {
  // Wait out any in-flight generation before starting a fresh one
  const pending = shotJobs.get(video.id)
  if (pending) await pending.catch(() => {})
  const job = generateShots(video)
  shotJobs.set(video.id, job)
  job.finally(() => shotJobs.delete(video.id))
  return job
}

function listShots(videoId: string, times: number[]): Array<{ index: number; url: string; time: number }> {
  const dir = getShotsDir(videoId)
  const shots: Array<{ index: number; url: string; time: number }> = []
  times.forEach((time, i) => {
    if (fs.existsSync(path.join(dir, `${i + 1}.jpg`))) {
      shots.push({ index: i + 1, url: `/api/shots/${videoId}/${i + 1}`, time })
    }
  })
  return shots
}

function readShotsVersion(videoId: string): number {
  try {
    const meta = JSON.parse(fs.readFileSync(getShotMetaPath(videoId), 'utf-8'))
    return typeof meta.generatedAt === 'number' ? meta.generatedAt : 0
  } catch {
    return 0
  }
}

app.put('/api/videos/:videoId/cover', (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const { shotIndex, shotVersion } = req.body || {}
  if (!Number.isInteger(shotIndex) || shotIndex < 1 || shotIndex > SHOT_COUNT) {
    res.status(400).json({ success: false, error: 'Invalid shot index' })
    return
  }
  if (typeof shotVersion !== 'number' || !Number.isFinite(shotVersion) || !Number.isInteger(shotVersion) || shotVersion <= 0) {
    res.status(400).json({ success: false, error: 'Invalid shot version' })
    return
  }

  let tmpPath: string | undefined
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    if (shotJobs.has(videoId) || readShotsVersion(videoId) !== shotVersion) {
      res.status(409).json({ success: false, error: 'Screenshots have changed or are being generated' })
      return
    }
    const shotPath = path.join(getShotsDir(videoId), `${shotIndex}.jpg`)
    if (!fs.existsSync(shotPath)) {
      res.status(404).json({ success: false, error: 'Screenshot not found' })
      return
    }

    const previousCover = data.videoMeta[videoId]?.cover
    const cover = { version: Math.max(Date.now(), (previousCover?.version || 0) + 1), shotIndex, shotVersion }
    fs.mkdirSync(THUMB_DIR, { recursive: true })
    tmpPath = path.join(THUMB_DIR, `${videoId}.cover.${uuidv4()}.tmp.jpg`)
    // Keep the chosen bytes independent of screenshot regeneration and auto thumbnails.
    fs.copyFileSync(shotPath, tmpPath)
    fs.renameSync(tmpPath, getCoverPath(videoId))
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), cover }
    saveData(data)
    res.json({ success: true, data: cover })
  } catch {
    res.status(500).json({ success: false, error: 'Cover could not be saved' })
  } finally {
    if (tmpPath) {
      try { fs.rmSync(tmpPath, { force: true }) } catch (error) { console.error('[cover cleanup]', error) }
    }
  }
})

app.get('/api/thumbnails/:videoId', async (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const coverPath = getCoverPath(videoId)
  const thumbPath = getThumbPath(videoId)

  if (!fs.existsSync(coverPath) && !fs.existsSync(thumbPath)) {
    const data = loadData()
    const video = findVideo(data, videoId)
    if (!video || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    await ensureThumbnail(video)
  }

  // A cover selected while automatic generation was awaiting must still win.
  const imagePath = fs.existsSync(coverPath) ? coverPath : thumbPath
  if (fs.existsSync(imagePath)) {
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'public, max-age=604800')
    streamFile(imagePath, res)
  } else {
    res.status(404).json({ success: false, error: 'Thumbnail could not be generated' })
  }
})

app.post('/api/thumbnails/:videoId', (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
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

// --- Capture device (EXIF make/model) ---
app.get('/api/videos/:videoId/device', async (req, res) => {
  const { videoId } = req.params
  const data = loadData()
  const video = findVideo(data, videoId)
  if (!video || !fs.existsSync(video.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }

  const existing = data.videoMeta[videoId]?.device
  if (typeof existing === 'string') {
    res.json({ success: true, data: { device: existing || null } })
    return
  }

  const info = await probeVideoInfoCached(videoId, video.path)
  // Re-read after the probe: other writes may have landed while it ran
  const fresh = loadData()
  const meta = { ...(fresh.videoMeta[videoId] || { ...defaultMeta }) }
  meta.device = info.device || ''
  if (!meta.duration && info.duration) {
    meta.duration = info.duration
    meta.durationCategory = classifyDuration(info.duration)
  }
  fresh.videoMeta[videoId] = meta
  saveData(fresh)
  res.json({ success: true, data: { device: info.device || null } })
})

// --- Random preview screenshots ---
async function handleShotsRequest(req: express.Request, res: express.Response, regenerate: boolean) {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const data = loadData()
  const video = findVideo(data, videoId)
  if (!video || !fs.existsSync(video.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const times = regenerate ? await regenerateShots(video) : await ensureShots(video)
  if (!times) {
    res.status(500).json({ success: false, error: 'Screenshots could not be generated' })
    return
  }
  res.json({ success: true, data: { shots: listShots(videoId, times), version: readShotsVersion(videoId) } })
}

app.get('/api/videos/:videoId/shots', (req, res) => handleShotsRequest(req, res, false))
app.post('/api/videos/:videoId/shots', (req, res) => handleShotsRequest(req, res, true))

app.get('/api/shots/:videoId/:index', (req, res) => {
  const { videoId, index } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const idx = parseInt(index, 10)
  if (!Number.isInteger(idx) || idx < 1 || idx > SHOT_COUNT) {
    res.status(400).json({ success: false, error: 'Invalid shot index' })
    return
  }
  const shotPath = path.join(SHOTS_DIR, videoId, `${idx}.jpg`)
  if (!fs.existsSync(shotPath)) {
    res.status(404).json({ success: false, error: 'Screenshot not found' })
    return
  }
  res.setHeader('Content-Type', 'image/jpeg')
  res.setHeader('Cache-Control', 'public, max-age=604800')
  streamFile(shotPath, res)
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
  const activeVideoIds = getActiveVideoIds(data)
  if (!activeVideoIds.has(videoId)) {
    res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
    return
  }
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
    for (const cluster of getActiveFaceClusters(data, activeVideoIds)) {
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

// Match detected face descriptors against known clusters (recommendations only,
// nothing is persisted) so the client can offer "join this person" choices.
app.post('/api/faces/match', (req, res) => {
  const { descriptors } = req.body
  if (!Array.isArray(descriptors) || descriptors.length === 0) {
    res.status(400).json({ success: false, error: 'descriptors array required' })
    return
  }
  const data = loadData()
  const recommendations = getActiveFaceClusters(data, getActiveVideoIds(data))
    .map(cluster => {
      let minDist = Infinity
      for (const d of descriptors) {
        if (!Array.isArray(d) || d.length !== 128) continue
        const dist = euclideanDistance(d.map(Number), cluster.centroid)
        if (dist < minDist) minDist = dist
      }
      return { cluster, distance: minDist }
    })
    .filter(r => isFinite(r.distance) && r.distance < FACE_DISTANCE_THRESHOLD * 1.4)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 6)
    .map(r => ({
      clusterId: r.cluster.id,
      name: r.cluster.name,
      repFaceUrl: r.cluster.faceIds.length > 0 ? `/api/face-thumbs/${r.cluster.faceIds[0]}` : '',
      distance: Math.round(r.distance * 1000) / 1000,
      videoCount: new Set(r.cluster.faceIds.map(fid => data.faces[fid]?.videoId).filter((v): v is string => !!v)).size,
    }))
  res.json({ success: true, data: { recommendations } })
})

// Assign detected faces of a video to a chosen cluster; with no clusterId each
// face seeds its own new cluster (same rule as /api/faces/batch).
app.post('/api/videos/:videoId/face-assign', (req, res) => {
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
  let target: FaceCluster | null = clusterId ? data.faceClusters[clusterId] ?? null : null
  if (clusterId && (!target || !getActiveFaceClusters(data, activeVideoIds).some(c => c.id === clusterId))) {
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
      target = { id: newClusterId, name, centroid: [...descriptor], faceIds: [], createdAt: Date.now() }
      data.faceClusters[newClusterId] = target
    }
    if (existingClusterIds.has(target.id)) continue
    const faceId = uuidv4()
    const n = target.faceIds.length
    target.centroid = target.centroid.map((c, i) => (c * n + descriptor[i]) / (n + 1))
    target.faceIds.push(faceId)
    data.faces[faceId] = { id: faceId, videoId, clusterId: target.id, descriptor, createdAt: Date.now() }
    existingClusterIds.add(target.id)
    if (saveFaceThumb(faceId, face.thumbDataUrl)) created++
  }

  data.faceProcessed[videoId] = true
  saveData(data)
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
      }
    })
    .sort((a, b) => b.videoIds.length - a.videoIds.length)
  const processedVideoIds = Object.keys(data.faceProcessed).filter(id => activeVideoIds.has(id))
  res.json({ success: true, data: { clusters, processedVideoIds } })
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

app.get('/api/face-clusters/merge-suggestions', (_req, res) => {
  // Even a first request with no data file must not create records or directories.
  const data = loadData(true)
  res.json({ success: true, data: getFaceMergeSuggestions(data) })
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
  const { sourceId, targetId } = req.body ?? {}
  if (typeof sourceId !== 'string' || !sourceId.trim()
    || typeof targetId !== 'string' || !targetId.trim() || sourceId === targetId) {
    res.status(400).json({ success: false, error: 'sourceId and targetId must be distinct non-empty strings' })
    return
  }
  const data = loadData(true)
  const source = data.faceClusters[sourceId]
  const target = data.faceClusters[targetId]
  const activeClusterIds = new Set(
    getActiveFaceClusters(data, getActiveVideoIds(data), false).map(cluster => cluster.id)
  )
  if (!source || !target || !activeClusterIds.has(sourceId) || !activeClusterIds.has(targetId)) {
    res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
    return
  }
  // Confirmation merges the whole identity, including unloaded historical faces.
  const targetFaceIds = new Set(target.faceIds)
  for (const face of Object.values(data.faces)) {
    if (face.clusterId !== sourceId) continue
    face.clusterId = targetId
    targetFaceIds.add(face.id)
  }
  target.faceIds = [...targetFaceIds]
  // Recompute from valid global members, not just the loaded-video projection.
  target.centroid = computeFaceCentroid(target.faceIds
    .map(fid => data.faces[fid]?.descriptor)
    .filter(isValidFaceDescriptor))
  delete data.faceClusters[sourceId]
  saveData(data)
  res.json({ success: true, data: target })
})

app.listen(PORT, () => {
  console.log(`VideoVault API server running at http://localhost:${PORT}`)
})