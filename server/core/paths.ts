import fs from 'fs'
import path from 'path'

// Data file path. The SQLite database is the single source of truth; the two
// legacy JSON paths are only read once during the automatic migration and then
// renamed aside.
const DATA_DIR = path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'videovault.db')
// Persisted encoder-probe result: the second cold start must not re-pay the
// hardware probing cost before the first playable segment.
const ENCODER_PROBE_FILE = path.join(DATA_DIR, 'encoder-probe.json')
const LEGACY_DATA_FILE = path.join(DATA_DIR, 'app-data.json')
const LEGACY_SNAPSHOT_FILE = path.join(DATA_DIR, 'library-snapshot.json')
const THUMB_DIR = path.join(DATA_DIR, 'thumbnails')
const FACES_DIR = path.join(DATA_DIR, 'faces')
const SHOTS_DIR = path.join(DATA_DIR, 'shots')
const REMUX_DIR = path.join(DATA_DIR, 'remuxed')
const HLS_DIR = path.join(DATA_DIR, 'hls')
// Face engine model weights (insightface buffalo_l), downloaded on demand.
const MODELS_DIR = path.join(DATA_DIR, 'models')
// Per-video frame extractions for face analysis; transient, deleted after the
// video's face job finishes so they never add to the derived-cache census.
const FACE_FRAMES_DIR = path.join(DATA_DIR, 'face-frames')

// Video extensions
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm',
  '.m4v', '.mpg', '.mpeg', '.3gp', '.ts', '.vob', '.rmvb', '.rm',
  // AVCHD / Blu-ray camcorder streams, DivX, Flash and Ogg media.
  '.m2ts', '.mts', '.divx', '.f4v', '.ogm', '.ogv', '.asf'
])

const DEFAULT_COUNTRIES = ['China', 'USA', 'Japan', 'Korea', 'UK', 'France', 'Germany', 'India', 'Thailand', 'Other']
const DEFAULT_SCENES = ['Daily', 'Travel', 'Sports', 'Music', 'Tutorial', 'Gaming', 'Food', 'Nature', 'City', 'Other']
const DEFAULT_PERSONS = ['Other']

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

function getThumbPath(videoId: string): string {
  return path.join(THUMB_DIR, `${videoId}.jpg`)
}

function getCoverPath(videoId: string): string {
  return path.join(THUMB_DIR, `${videoId}.cover.jpg`)
}
function getRemuxPath(videoId: string): string {
  return path.join(REMUX_DIR, `${videoId}.mp4`)
}
function getHlsDir(videoId: string): string {
  return path.join(HLS_DIR, videoId)
}
// Manual transcode tiers cache in sibling directories: the default 1080p tier
// keeps the historical `<id>` directory, lower tiers get an `-p<height>`
// suffix, so old completed caches stay valid and purge/migrate code can walk
// every tier from this one list.
const HLS_QUALITY_SUFFIXES = ['', '-p720', '-p480']
function getHlsTierDir(videoId: string, quality: '1080' | '720' | '480'): string {
  const suffix = quality === '1080' ? '' : `-p${quality}`
  return path.join(HLS_DIR, `${videoId}${suffix}`)
}
function getAllHlsDirs(videoId: string): string[] {
  return HLS_QUALITY_SUFFIXES.map(suffix => path.join(HLS_DIR, `${videoId}${suffix}`))
}

// ffmpeg-class binaries open files through the Win32 API and fail past
// MAX_PATH (260) unless the path carries the \\?\ prefix. Node's own fs calls
// add it automatically, so the scan finds deep files while every external tool
// (thumbnails, shots, remux, HLS, transcodes) fails on them. Only paths that
// actually need it are rewritten, so ordinary paths stay untouched.
const EXTERNAL_LONG_PATH_THRESHOLD = 240
function toExternalPath(filePath: string): string {
  if (process.platform !== 'win32') return filePath
  if (filePath.length < EXTERNAL_LONG_PATH_THRESHOLD) return filePath
  if (filePath.startsWith('\\\\?\\')) return filePath
  if (filePath.startsWith('\\\\')) return `\\\\?\\UNC\\${filePath.slice(2)}`
  if (/^[A-Za-z]:\\/.test(filePath)) return `\\\\?\\${filePath}`
  return filePath
}
// Convenience for ffmpeg argument lists: of the arguments, only the ones that
// are themselves long absolute paths change.
function toExternalArgs(args: string[]): string[] {
  return args.map(arg => toExternalPath(arg))
}

export {
  DATA_DIR, DB_FILE, ENCODER_PROBE_FILE, LEGACY_DATA_FILE, LEGACY_SNAPSHOT_FILE,
  THUMB_DIR, FACES_DIR, SHOTS_DIR, REMUX_DIR, HLS_DIR, MODELS_DIR, FACE_FRAMES_DIR,
  VIDEO_EXTENSIONS, DEFAULT_COUNTRIES, DEFAULT_SCENES, DEFAULT_PERSONS,
  ensureDataDir, getFaceThumbPath, saveFaceThumb, getThumbPath, getCoverPath,
  toExternalPath, toExternalArgs,
  getRemuxPath, getHlsDir, getHlsTierDir, getAllHlsDirs,
}