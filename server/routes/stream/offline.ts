import fs from 'fs'
import path from 'path'
import { app } from '../../app'
import { loadData } from '../../core/data'
import { DATA_DIR } from '../../core/paths'
import { findVideo } from '../../core/scan'
import { streamFile } from '../../core/media'
import { isTrustedWriteRequest } from '../../core/access'
import { capabilityAtLeast } from '../../core/capability'

// Cross-module wiring (symbols moved with their owning state).
import { convertCurrent, convertFailures, convertPending, ConvertQueueItem, convertQueueSnapshot, enqueueConvert } from './convert'
// --- Offline prepared copies ---
// The offline-download flow may need a browser-friendly transcode of a
// source the client cannot decode. It reuses the convert queue with an
// offline item: the product stays in data/convert (never becomes a library
// entry), is excluded from the boot-time tmp sweep through this list, and
// is served (and later deleted) through the manager-only endpoints below.
export const OFFLINE_READY_FILE = path.join(DATA_DIR, 'convert', 'offline-ready.json')
export const offlineReadyName = (videoId: string) => `${videoId}.offline.mp4`
export const offlineReadyPath = (videoId: string) => path.join(DATA_DIR, 'convert', offlineReadyName(videoId))

export function readOfflinePrepared(): Set<string> {
  // The manifest itself is never swept either.
  const names = new Set<string>([path.basename(OFFLINE_READY_FILE)])
  try {
    const raw = JSON.parse(fs.readFileSync(OFFLINE_READY_FILE, 'utf8')) as unknown
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === 'string' && /^v_[a-z0-9]{1,16}$/.test(entry)) names.add(offlineReadyName(entry))
      }
    }
  } catch { /* no manifest yet */ }
  return names
}

export function writeOfflinePrepared(ids: string[]): void {
  try {
    fs.mkdirSync(path.dirname(OFFLINE_READY_FILE), { recursive: true })
    fs.writeFileSync(OFFLINE_READY_FILE, JSON.stringify(ids))
  } catch (err) {
    console.error('[offline-prepare] persisting the ready list failed:', err instanceof Error ? err.message : err)
  }
}

export function rememberOfflinePrepared(videoId: string): void {
  const raw = (() => {
    try { return JSON.parse(fs.readFileSync(OFFLINE_READY_FILE, 'utf8')) as unknown } catch { return [] }
  })()
  const ids = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []
  if (!ids.includes(videoId)) {
    ids.push(videoId)
    writeOfflinePrepared(ids)
  }
}

export function forgetOfflinePrepared(videoId: string): void {
  const raw = (() => {
    try { return JSON.parse(fs.readFileSync(OFFLINE_READY_FILE, 'utf8')) as unknown } catch { return [] }
  })()
  const ids = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []
  writeOfflinePrepared(ids.filter(entry => entry !== videoId))
}


// Offline-prepare: queue a browser-friendly transcode of this video into
// data/convert (manager-only — it occupies background ffmpeg slots). The
// strategy (original vs transcode) is the client's decision; this endpoint
// just executes and reports. Same-origin proof first, like every write: the
// role alone is not a CSRF defence while no manager password is configured.
app.post('/api/videos/:videoId/offline-prepare', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Offline preparation is only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'Offline preparation requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const data = loadData()
  const video = findVideo(data, videoId)
  if (!video) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const outPath = offlineReadyPath(videoId)
  if (fs.existsSync(outPath)) {
    res.json({ success: true, data: { ready: true } })
    return
  }
  if (convertPending.some(item => item.videoId === videoId) || convertCurrent?.videoId === videoId) {
    res.json({ success: true, data: { queued: true } })
    return
  }
  const item: ConvertQueueItem = {
    videoId,
    name: video.name,
    srcPath: video.path,
    outPath,
    tmpPath: path.join(DATA_DIR, 'convert', `${videoId}.offline-tmp.mp4`),
    duration: data.videoMeta[videoId]?.duration,
    offline: true,
  }
  enqueueConvert(item)
  res.json({ success: true, data: { queued: true } })
})

// Progress/ready probe the offline downloader polls while transcoding.
app.get('/api/videos/:videoId/offline-status', (req, res) => {
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'Offline preparation requires signing in with the manager password' })
    return
  }
  const { videoId } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const ready = fs.existsSync(offlineReadyPath(videoId))
  const queued = convertPending.some(item => item.videoId === videoId)
  const current = convertCurrent?.videoId === videoId ? convertQueueSnapshot().current : null
  const failure = convertFailures.find(entry => entry.videoId === videoId)
  res.json({ success: true, data: { ready, queued, percent: current?.percent ?? null, error: ready ? null : failure?.reason ?? null } })
})

// The prepared transcode itself (whole-file; the offline downloader never
// sends Range). Manager-only like the prepare endpoint.
app.get('/api/videos/:videoId/offline-file', (req, res) => {
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'Offline copies require signing in with the manager password' })
    return
  }
  const { videoId } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const filePath = offlineReadyPath(videoId)
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ success: false, error: 'No offline copy has been prepared for this video' })
    return
  }
  streamFile(filePath, res)
})

// Called by the client once its download succeeded, so the server-side
// copy does not accumulate.
app.delete('/api/videos/:videoId/offline-file', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Offline copies are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'Offline copies require signing in with the manager password' })
    return
  }
  const { videoId } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  try { fs.rmSync(offlineReadyPath(videoId), { force: true }) } catch { /* best effort */ }
  forgetOfflinePrepared(videoId)
  res.json({ success: true, data: {} })
})

