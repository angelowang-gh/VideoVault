import fs from 'fs'
import path from 'path'

// Data file path. The SQLite database is the single source of truth; the two
// legacy JSON paths are only read once during the automatic migration and then
// renamed aside.
const DATA_DIR = path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'videovault.db')
const LEGACY_DATA_FILE = path.join(DATA_DIR, 'app-data.json')
const LEGACY_SNAPSHOT_FILE = path.join(DATA_DIR, 'library-snapshot.json')
const THUMB_DIR = path.join(DATA_DIR, 'thumbnails')
const FACES_DIR = path.join(DATA_DIR, 'faces')
const SHOTS_DIR = path.join(DATA_DIR, 'shots')
const REMUX_DIR = path.join(DATA_DIR, 'remuxed')
const HLS_DIR = path.join(DATA_DIR, 'hls')

// Video extensions
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm',
  '.m4v', '.mpg', '.mpeg', '.3gp', '.ts', '.vob', '.rmvb', '.rm'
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

export {
  DATA_DIR, DB_FILE, LEGACY_DATA_FILE, LEGACY_SNAPSHOT_FILE,
  THUMB_DIR, FACES_DIR, SHOTS_DIR, REMUX_DIR, HLS_DIR,
  VIDEO_EXTENSIONS, DEFAULT_COUNTRIES, DEFAULT_SCENES, DEFAULT_PERSONS,
  ensureDataDir, getFaceThumbPath, saveFaceThumb, getThumbPath, getCoverPath,
  getRemuxPath, getHlsDir,
}