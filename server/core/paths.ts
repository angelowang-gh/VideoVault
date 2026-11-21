import fs from 'fs'
import path from 'path'

// Data file path. The SQLite database is the single source of truth; the two
// legacy JSON paths are only read once during the automatic migration and then
// renamed aside.
//
// VIDEOVAULT_DATA_DIR moves the whole runtime directory elsewhere. Containers
// and service managers mount a dedicated volume for it (/data, /var/lib/...),
// where deriving it from the working directory would bury it inside the image
// layer or the read-only install path. Relative values resolve against the
// working directory, so `VIDEOVAULT_DATA_DIR=data` keeps the historical layout.
const DATA_DIR = process.env.VIDEOVAULT_DATA_DIR
  ? path.resolve(process.cwd(), process.env.VIDEOVAULT_DATA_DIR)
  : path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'videovault.db')
// Persisted encoder-probe result: the second cold start must not re-pay the
// hardware probing cost before the first playable segment.
const ENCODER_PROBE_FILE = path.join(DATA_DIR, 'encoder-probe.json')
const LEGACY_DATA_FILE = path.join(DATA_DIR, 'app-data.json')
const LEGACY_SNAPSHOT_FILE = path.join(DATA_DIR, 'library-snapshot.json')
const THUMB_DIR = path.join(DATA_DIR, 'thumbnails')
// Downloaded online artwork (posters). Kept beside the other derived caches so
// a backup/restore manifest can see them, but in its own tree: the two size
// tiers are written once and are never evicted by the transcode LRU.
const METADATA_DIR = path.join(DATA_DIR, 'metadata')
const FACES_DIR = path.join(DATA_DIR, 'faces')
const SHOTS_DIR = path.join(DATA_DIR, 'shots')
const REMUX_DIR = path.join(DATA_DIR, 'remuxed')
const HLS_DIR = path.join(DATA_DIR, 'hls')
// Converted/subtitle WebVTT renditions served to the player's <track> tags.
const SUBTITLE_DIR = path.join(DATA_DIR, 'subtitles')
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
// Card tier (320px) and detail tier (1280px) of a downloaded poster.
function getPosterPath(videoId: string, size: 320 | 1280): string {
  return path.join(METADATA_DIR, videoId, `poster-${size}.jpg`)
}
function getMetadataDir(videoId: string): string {
  return path.join(METADATA_DIR, videoId)
}
function getRemuxPath(videoId: string): string {
  return path.join(REMUX_DIR, `${videoId}.mp4`)
}
function getHlsDir(videoId: string): string {
  return path.join(HLS_DIR, videoId)
}
// Converted WebVTT renditions live one directory per video and are rebuilt on
// demand, so they are safe to purge alongside the other derived caches.
function getSubtitleDir(videoId: string): string {
  return path.join(SUBTITLE_DIR, videoId)
}
// Manual transcode tiers cache in sibling directories: the default 1080p tier
// keeps the historical `<id>` directory, lower tiers get an `-p<height>`
// suffix, so old completed caches stay valid and purge/migrate code can walk
// every tier from this one list.
const HLS_QUALITY_SUFFIXES = ['', '-p720', '-p480']
// Audio tracks above the default get their own sibling directory too: two
// viewers (or one viewer switching tracks) must never rewrite each other's
// playlist and segments under the same path.
function getHlsTierDir(videoId: string, quality: '1080' | '720' | '480', audio = 0): string {
  const suffix = quality === '1080' ? '' : `-p${quality}`
  const audioSuffix = audio > 0 ? `-a${audio}` : ''
  return path.join(HLS_DIR, `${videoId}${suffix}${audioSuffix}`)
}
function getAllHlsDirs(videoId: string): string[] {
  const dirs = HLS_QUALITY_SUFFIXES.map(suffix => path.join(HLS_DIR, `${videoId}${suffix}`))
  // Alternate-audio tiers are only discoverable on disk (their count depends on
  // the source), so purge/move operations gather them here as well.
  try {
    const audioTier = new RegExp(`^${videoId}(-p(720|480))?-a\\d{1,2}$`)
    for (const entry of fs.readdirSync(HLS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory() && audioTier.test(entry.name)) dirs.push(path.join(HLS_DIR, entry.name))
    }
  } catch { /* no cache yet */ }
  return dirs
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
  THUMB_DIR, METADATA_DIR, FACES_DIR, SHOTS_DIR, REMUX_DIR, HLS_DIR, SUBTITLE_DIR, MODELS_DIR, FACE_FRAMES_DIR,
  VIDEO_EXTENSIONS, DEFAULT_COUNTRIES, DEFAULT_SCENES, DEFAULT_PERSONS,
  ensureDataDir, getFaceThumbPath, saveFaceThumb, getThumbPath, getCoverPath, getPosterPath, getMetadataDir,
  toExternalPath, toExternalArgs,
  getRemuxPath, getHlsDir, getHlsTierDir, getAllHlsDirs, getSubtitleDir,
}