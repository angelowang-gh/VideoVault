import fs from 'fs'
import path from 'path'
import type { VideoInfo } from '../../core/types'
import { v4 as uuidv4 } from 'uuid'
import { app } from '../../app'
import { defaultMeta, loadData, persistVideoMeta } from '../../core/data'
import { THUMB_DIR, ensureDataDir, getThumbPath, getCoverPath, getPosterPath } from '../../core/paths'
import { findVideo } from '../../core/scan'
import {
  streamFile,
  THUMB_WIDTH,
  runFfmpeg,
  captureProbeMeta,
  isDecodeFailureCached,
  recordDecodeFailure,
  clearDecodeFailure,
  isFfmpegCancelled,
  isFfmpegQueueFull,
  type FfmpegPriority,
} from '../../core/media'
import { clientKey, isLocalControlRequest, isTrustedWriteRequest } from '../../core/access'
import { capabilityAtLeast } from '../../core/capability'
import { createRateLimiter } from '../../core/rate-limit'

// Cross-module wiring (symbols moved with their owning state).
import { REMUX_EXTENSIONS } from './remux'
import { findShotFile, readShotsVersion, SHOT_COUNT, shotJobs } from './shots'
export const thumbnailLimiter = createRateLimiter({ capacity: 100, refillPerSecond: 25 })

export const thumbJobs = new Map<string, Promise<boolean>>()

export async function writeThumbnailFrame(videoPath: string, seekPos: number | null, outPath: string, width = THUMB_WIDTH, priority: FfmpegPriority = 'foreground', encode: 'jpeg' | 'webp' = 'jpeg'): Promise<boolean> {
  const args = seekPos !== null ? ['-ss', seekPos.toFixed(1)] : []
  args.push('-i', videoPath, '-frames:v', '1', '-vf', `scale=${width}:-2`)
  if (encode === 'webp') args.push('-c:v', 'libwebp', '-quality', '80', '-compression_level', '4')
  else args.push('-q:v', '4')
  args.push(outPath)
  const ok = await runFfmpeg(args, 60000, priority)
  return ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 0
}

// The decode-failure cache lives in core/media.ts (shared with the probe
// path) — see isDecodeFailureCached there.

export function ensureThumbnail(video: VideoInfo, priority: FfmpegPriority = 'foreground'): Promise<boolean> {
  const thumbPath = getThumbPath(video.id)
  if (fs.existsSync(thumbPath)) return Promise.resolve(true)
  if (isDecodeFailureCached(video.id)) return Promise.resolve(false)

  const pending = thumbJobs.get(video.id)
  if (pending) return pending

  const job = (async () => {
    try {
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
          if (await writeThumbnailFrame(video.path, pos, tmpPath, THUMB_WIDTH, priority)) {
            fs.renameSync(tmpPath, thumbPath)
            clearDecodeFailure(video.id)
            return true
          }
        } finally {
          fs.rmSync(tmpPath, { force: true })
        }
      }
      recordDecodeFailure(video.id)
      return false
    } catch (err) {
      // Shutdown cancelled the launch, or the pool queue was full: not a
      // decode failure — the thumbnail is simply not generated yet, and the
      // next request retries for real.
      if (isFfmpegCancelled(err) || isFfmpegQueueFull(err)) return false
      throw err
    }
  })()

  thumbJobs.set(video.id, job)
  // Non-cancel throws are rethrown by the job for its callers; the cleanup
  // clone needs its own catch or every such error is also an unhandled one.
  void job.finally(() => thumbJobs.delete(video.id)).catch(() => {})
  return job
}

app.put('/api/videos/:videoId/cover', async (req, res) => {
  // Same guard as every other metadata write: a foreign page cannot make a
  // visitor's browser overwrite a cover, and in password-less deployments the
  // trusted-write rule is what separates the LAN SPA from arbitrary scripts.
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Cover selection is not allowed from this client' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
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
    const shotPath = findShotFile(videoId, shotIndex)
    if (!shotPath) {
      res.status(404).json({ success: false, error: 'Screenshot not found' })
      return
    }

    const previousCover = data.videoMeta[videoId]?.cover
    const cover = { version: Math.max(Date.now(), (previousCover?.version || 0) + 1), shotIndex, shotVersion }
    fs.mkdirSync(THUMB_DIR, { recursive: true })
    tmpPath = path.join(THUMB_DIR, `${videoId}.cover.${uuidv4()}.tmp.jpg`)
    // Covers and thumbnails are always JPEG, so a WebP screenshot is decoded
    // and re-encoded here rather than copied under a misleading extension.
    if (shotPath.endsWith('.webp')) {
      const converted = await runFfmpeg(['-i', shotPath, '-frames:v', '1', '-q:v', '2', tmpPath], 30000, 'foreground')
      if (!converted || !fs.existsSync(tmpPath) || fs.statSync(tmpPath).size === 0) {
        throw new Error('cover conversion failed')
      }
    } else {
      // Keep the chosen bytes independent of screenshot regeneration and auto thumbnails.
      fs.copyFileSync(shotPath, tmpPath)
    }
    fs.renameSync(tmpPath, getCoverPath(videoId))
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), cover }
    persistVideoMeta(videoId)
    res.json({ success: true, data: cover })
  } catch {
    res.status(500).json({ success: false, error: 'Cover could not be saved' })
  } finally {
    if (tmpPath) {
      try { fs.rmSync(tmpPath, { force: true }) } catch (error) { console.error('[cover cleanup]', error) }
    }
  }
})
app.get('/api/thumbnails/:videoId', (req, res) => {
  // Read-only by design: serving a card must never start an ffmpeg job or
  // write a meta row. Generation lives on the POST route below, so a LAN
  // script (or a retry loop) cannot park work in the pool through an <img>.
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const coverPath = getCoverPath(videoId)
  const thumbPath = getThumbPath(videoId)
  // A cover selected while automatic generation was awaiting must still win.
  // Downloaded online artwork sits behind it: an explicit cover is a user
  // decision, the poster is a convenience, and an evicted poster falls back to
  // the generated thumbnail exactly like before.
  const wantLarge = req.query.size === '1280'
  const candidates = wantLarge
    ? [getPosterPath(videoId, 1280), coverPath, getPosterPath(videoId, 320), thumbPath]
    : [coverPath, getPosterPath(videoId, 320), thumbPath]
  const imagePath = candidates.find(candidate => fs.existsSync(candidate))
  if (!imagePath) {
    res.status(404).json({ success: false, error: 'Thumbnail has not been generated yet' })
    return
  }
  // Serving deliberately leaves the file untouched: cover/thumbnail mtimes
  // are part of the observable cache state, and an evicted plain thumbnail
  // simply regenerates on the next request.
  res.setHeader('Content-Type', 'image/jpeg')
  res.setHeader('Cache-Control', 'public, max-age=604800')
  streamFile(imagePath, res)
})

// The generation trigger, split out of the GET above. Spawning ffmpeg and
// writing the opportunistic codec probe are host-machine work: a LAN script
// must not reach them, and the per-client budget keeps a reload loop from
// queueing one job per card.
app.post('/api/thumbnails/:videoId/generate', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Thumbnail generation is only available to local clients' })
    return
  }
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  if (!thumbnailLimiter.take(clientKey(req))) {
    res.setHeader('Retry-After', '2')
    res.status(429).json({ success: false, error: 'Thumbnail requests are coming too fast' })
    return
  }
  const coverPath = getCoverPath(videoId)
  const thumbPath = getThumbPath(videoId)
  try {
    if (!fs.existsSync(coverPath) && !fs.existsSync(thumbPath)) {
      const data = loadData()
      const video = findVideo(data, videoId)
      if (!video || !fs.existsSync(video.path)) {
        res.status(404).json({ success: false, error: 'Video not found' })
        return
      }
      // Opportunistically fill in the codec once so the legacy-codec badge can
      // appear without a full-library scan. Only remux-list containers need the
      // annotation — native containers (mp4...) never fall back.
      if (typeof data.videoMeta[videoId]?.codec !== 'string' && REMUX_EXTENSIONS.has(video.extension)) {
        void captureProbeMeta(videoId, video.path)
      }
      await ensureThumbnail(video)
    }
  } catch (err) {
    // Express 4 does not forward async-handler rejections to error middleware.
    console.error('[thumbnail] generation failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Thumbnail could not be generated' })
    return
  }
  const generated = fs.existsSync(coverPath) || fs.existsSync(thumbPath)
  if (!generated) {
    res.status(404).json({ success: false, error: 'Thumbnail could not be generated' })
    return
  }
  res.json({ success: true, data: { generated } })
})

// Upper bound for an uploaded thumbnail. The data URL arrives base64-encoded,
// so the decoded image is what lands on disk; 8 MB is far above a real
// thumbnail (~20 KB) and far below the body limit, which is what keeps a
// password-less LAN client from filling the disk by replaying this route.
export const MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024

app.post('/api/thumbnails/:videoId', (req, res) => {
  // This route writes a file, so it carries the same guard as metadata writes:
  // without it any LAN script could overwrite every thumbnail and fill the
  // disk with junk files named after ids that do not exist.
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Thumbnail upload is not allowed from this client' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  // Only real library entries may own a thumbnail: an unknown id must not turn
  // this endpoint into an arbitrary-name file writer.
  if (!findVideo(loadData(), videoId)) {
    res.status(404).json({ success: false, error: 'Video not found' })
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
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_THUMBNAIL_BYTES) {
    res.status(413).json({ success: false, error: `Thumbnail must be between 1 byte and ${MAX_THUMBNAIL_BYTES} bytes` })
    return
  }
  // Write beside the target and rename: a failed or truncated upload must not
  // leave a half-written JPEG in the cache under the final name.
  const thumbPath = getThumbPath(videoId)
  const tmpPath = `${thumbPath}.${uuidv4()}.tmp`
  try {
    fs.writeFileSync(tmpPath, bytes)
    fs.renameSync(tmpPath, thumbPath)
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }) } catch { /* best effort */ }
    console.error('[thumbnail upload]', err)
    res.status(500).json({ success: false, error: 'Thumbnail could not be saved' })
    return
  }
  res.json({ success: true })
})
