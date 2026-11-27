import fs from 'fs'
import path from 'path'
import express from 'express'
import type { VideoInfo } from '../../core/types'
import { app } from '../../app'
import { loadData } from '../../core/data'
import { SHOTS_DIR } from '../../core/paths'
import { findVideo } from '../../core/scan'
import {
  streamFile,
  runFfmpegCollect,
  probeVideoInfoCached,
  isDecodeFailureCached,
  recordDecodeFailure,
  clearDecodeFailure,
  isFfmpegCancelled,
  isFfmpegQueueFull,
  type FfmpegPriority,
} from '../../core/media'
import { clientKey, isLocalControlRequest } from '../../core/access'
import { createRateLimiter } from '../../core/rate-limit'

// Cross-module wiring (symbols moved with their owning state).
import { bumpCacheAccess } from './cache'
import { writeThumbnailFrame } from './thumbnails'
export const shotsLimiter = createRateLimiter({ capacity: 30, refillPerSecond: 1 })

// --- Random preview screenshots ---
export const SHOT_COUNT = 36
export const SHOT_WIDTH = 1280
export type ShotGeneration = { times: number[]; mode: 'scene' | 'random' } | null
export const shotJobs = new Map<string, Promise<ShotGeneration>>()

export function getShotsDir(videoId: string): string {
  return path.join(SHOTS_DIR, videoId)
}

export function getShotMetaPath(videoId: string): string {
  return path.join(getShotsDir(videoId), 'meta.json')
}

// Screenshots are WebP (~30% smaller than the JPEGs older builds wrote).
// Both extensions are resolved on read so an existing jpg cache keeps working
// until the next regeneration, and a mixed cache can never 404.
export function shotFileName(index: number): string {
  return `${index}.webp`
}

export function findShotFile(videoId: string, index: number): string | null {
  const dir = getShotsDir(videoId)
  for (const name of [shotFileName(index), `${index}.jpg`]) {
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

export function randomShotTimes(duration: number): number[] {
  const lo = Math.min(0.5, duration)
  const hi = Math.max(lo, duration - 0.5)
  const times: number[] = []
  for (let i = 0; i < SHOT_COUNT; i++) {
    times.push(lo + Math.random() * (hi - lo))
  }
  return times.sort((a, b) => a - b)
}

// Detect real scene cuts: sample at low fps and scaled-down, keep frames whose
// difference from the previous one exceeds the scene threshold. Runs a full
// decode, so it is slower than the random fallback — the ffmpeg pool and the
// per-video shot cache bound the cost.
export const SCENE_THRESHOLD = 0.4
// Continuous camera recordings rarely produce hard cuts; a single lonely cut
// makes no chapter, so anything below two cuts falls back to random shots.
export const SCENE_MIN_CUTS = 2

export async function detectSceneCutTimes(videoPath: string, priority: FfmpegPriority = 'foreground'): Promise<number[] | null> {
  // skip_frame nokey decodes keyframes only: an order of magnitude less work
  // than a full decode. Cut granularity then follows the GOP spacing, which is
  // fine for chapter marks.
  const args = [
    '-hide_banner', '-nostats', '-skip_frame', 'nokey', '-i', videoPath,
    '-an', '-sn', '-dn',
    '-vf', `scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',showinfo`,
    '-f', 'null', '-',
  ]
  const parseCuts = (output: string): number[] => {
    const times: number[] = []
    const pattern = /pts_time:([0-9]+(?:\.[0-9]+)?)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(output)) !== null) {
      const time = Number(match[1])
      if (Number.isFinite(time) && time >= 0) times.push(time)
    }
    times.sort((a, b) => a - b)
    // Collapse cuts reported within half a second of each other.
    const collapsed: number[] = []
    for (const time of times) {
      if (!collapsed.length || time - collapsed[collapsed.length - 1] > 0.5) collapsed.push(time)
    }
    return collapsed
  }
  return runFfmpegCollect(args, 120000, priority).then(output => {
    const cuts = parseCuts(output)
    return cuts.length >= SCENE_MIN_CUTS ? cuts : null
  }, err => {
    // Cancellation propagates so generateShots aborts without flagging the
    // source or writing a partial cache; a real failure parses as "no cuts".
    if (isFfmpegCancelled(err)) throw err
    return null
  })
}

export async function generateShots(video: VideoInfo, options: { scene: boolean }, priority: FfmpegPriority = 'foreground'): Promise<ShotGeneration> {
  try {
    let duration = video.meta.duration
    if (!duration || !isFinite(duration) || duration <= 0) {
      const info = await probeVideoInfoCached(video.id, video.path, priority)
      duration = info.duration
    }
    if (!duration || !isFinite(duration) || duration <= 0) {
      recordDecodeFailure(video.id)
      return null
    }

    const dir = getShotsDir(video.id)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    // Scene detection decodes the file; it only runs when explicitly requested
    // or from the serialized background upgrader — never on the browse path.
    const detected = options.scene ? await detectSceneCutTimes(video.path, priority) : null
    const scene = !!detected
    const times = scene ? capShotTimes(detected!) : randomShotTimes(duration)
    // Fail fast on sources ffmpeg cannot decode: probe a few spread positions
    // first — if every probe capture comes back empty, the remaining ~33 would
    // too, and each is a pooled ffmpeg process.
    const shotPath = (i: number) => path.join(dir, shotFileName(i + 1))
    const probeIndexes = [0, Math.floor((times.length - 1) / 2), times.length - 1]
    const probeOk = await Promise.all(probeIndexes.map(i => captureShot(video.path, times[i], shotPath(i), priority)))
    if (probeOk.every(ok => !ok)) {
      fs.rmSync(dir, { recursive: true, force: true })
      recordDecodeFailure(video.id)
      return null
    }
    await Promise.all(times.map((t, i) => (
      probeIndexes.includes(i) || fs.existsSync(shotPath(i)) ? null : captureShot(video.path, t, shotPath(i), priority)
    )))
    if (!times.some((_, i) => findShotFile(video.id, i + 1))) {
      recordDecodeFailure(video.id)
      return null
    }
    fs.writeFileSync(getShotMetaPath(video.id), JSON.stringify({ times, width: SHOT_WIDTH, mode: scene ? 'scene' : 'random', generatedAt: Date.now() }))
    clearDecodeFailure(video.id)
    return { times, mode: scene ? 'scene' : 'random' }
  } catch (err) {
    // Shutdown cancelled the launches (or the pool queue was full) mid-
    // generation: bail out without the CORRUPT mark and without a meta.json
    // for a half-written set — the next request regenerates the cache.
    if (isFfmpegCancelled(err) || isFfmpegQueueFull(err)) return null
    throw err
  }
}

// More cuts than shot slots: keep an evenly spaced subset so chapters span
// the whole video instead of clustering in its first minutes.
export function capShotTimes(times: number[]): number[] {
  if (times.length <= SHOT_COUNT) return times
  const picked: number[] = []
  for (let i = 0; i < SHOT_COUNT; i++) {
    picked.push(times[Math.round(i * (times.length - 1) / (SHOT_COUNT - 1))])
  }
  return [...new Set(picked)]
}

export async function captureShot(videoPath: string, seekPos: number, outPath: string, priority: FfmpegPriority = 'foreground'): Promise<boolean> {
  // Keep the extension: ffmpeg infers the image encoder from it.
  const tmpPath = outPath.replace(/(\.\w+)$/, '.tmp$1')
  try {
    if (await writeThumbnailFrame(videoPath, seekPos, tmpPath, SHOT_WIDTH, priority, 'webp')) {
      fs.renameSync(tmpPath, outPath)
      return true
    }
    return false
  } finally {
    fs.rmSync(tmpPath, { force: true })
  }
}



export function ensureShots(video: VideoInfo, priority: FfmpegPriority = 'foreground'): Promise<ShotGeneration> {
  const metaPath = getShotMetaPath(video.id)
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      // Scene caches may hold fewer than SHOT_COUNT shots; the legacy random
      // format still requires the full count so stale partial caches rebuild.
      const isScene = meta.mode === 'scene'
      const countOk = isScene ? meta.times.length >= 1 : meta.times.length === SHOT_COUNT
      if (Array.isArray(meta.times) && countOk && meta.width === SHOT_WIDTH) {
        return Promise.resolve({ times: meta.times, mode: isScene ? 'scene' : 'random' })
      }
    } catch {
      // Fall through and regenerate
    }
  }
  const pending = shotJobs.get(video.id)
  if (pending) return pending
  // A remembered failure means ffmpeg already proved this source unreadable;
  // answering instantly keeps the browse path cheap instead of respawning the
  // capture attempts behind every card mount.
  if (isDecodeFailureCached(video.id)) return Promise.resolve(null)
  // The browse path must stay fast: generate the quick random set now and let
  // the background upgrader replace it with scene chapters later.
  const job = generateShots(video, { scene: false }, priority)
  shotJobs.set(video.id, job)
  void job.finally(() => shotJobs.delete(video.id)).catch(() => {})
  enqueueSceneUpgrade(video.id)
  return job
}

export async function regenerateShots(video: VideoInfo): Promise<ShotGeneration> {
  // Wait out any in-flight generation before starting a fresh one
  const pending = shotJobs.get(video.id)
  if (pending) await pending.catch(() => {})
  // Manual regeneration is the explicit escape hatch from the failure cache.
  clearDecodeFailure(video.id)
  const job = generateShots(video, { scene: true })
  shotJobs.set(video.id, job)
  void job.finally(() => shotJobs.delete(video.id)).catch(() => {})
  return job
}
// --- Background scene upgrade ---
// Browsing must never trigger a full-video decode (it starves playback of disk
// bandwidth), but chapters should still materialize without a manual click.
// A serialized worker upgrades one video at a time, long after the fast random
// set has been served.
export const sceneUpgradeQueue: string[] = []
export const sceneUpgradeQueued = new Set<string>()
export let sceneUpgradeRunning = false

export function enqueueSceneUpgrade(videoId: string): void {
  // Test runners (and anyone who prefers it) can disable the upgrader.
  if (process.env.VIDEOVAULT_SCENE_UPGRADE === '0') return
  if (sceneUpgradeQueued.has(videoId)) return
  // Proven-undecodable sources cannot gain a scene cache; skip the queue.
  if (isDecodeFailureCached(videoId)) return
  // Already scene-based: nothing to upgrade.
  try {
    const meta = JSON.parse(fs.readFileSync(getShotMetaPath(videoId), 'utf-8'))
    if (meta.mode === 'scene') return
  } catch { /* no cache yet — upgrade after the fast set is generated */ }
  sceneUpgradeQueued.add(videoId)
  sceneUpgradeQueue.push(videoId)
  runSceneUpgrades()
}

export function runSceneUpgrades(): void {
  if (sceneUpgradeRunning) return
  sceneUpgradeRunning = true
  const next = async () => {
    const videoId = sceneUpgradeQueue.shift()
    if (videoId === undefined) {
      sceneUpgradeRunning = false
      return
    }
    sceneUpgradeQueued.delete(videoId)
    try {
      await new Promise(resolve => setTimeout(resolve, 3000))
      const data = loadData(true)
      const video = findVideo(data, videoId)
      // Still loaded, still missing a scene cache, not mid-shot-job, and not a
      // source already proven undecodable.
      if (video && !shotJobs.has(videoId) && !isDecodeFailureCached(videoId)) {
        const metaPath = getShotMetaPath(videoId)
        const current = fs.existsSync(metaPath)
          ? JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
          : null
        if (!current || current.mode !== 'scene') {
          await generateShots(video, { scene: true }, 'background')
        }
      }
    } catch { /* skip this video; the cache stays as-is */ }
    void next()
  }
  void next()
}

export function listShots(videoId: string, times: number[]): Array<{ index: number; url: string; time: number }> {
  const shots: Array<{ index: number; url: string; time: number }> = []
  times.forEach((time, i) => {
    if (findShotFile(videoId, i + 1)) {
      shots.push({ index: i + 1, url: `/api/shots/${videoId}/${i + 1}`, time })
    }
  })
  return shots
}

export function readShotsVersion(videoId: string): number {
  try {
    const meta = JSON.parse(fs.readFileSync(getShotMetaPath(videoId), 'utf-8'))
    return typeof meta.generatedAt === 'number' ? meta.generatedAt : 0
  } catch {
    return 0
  }
}

// --- Random preview screenshots ---
export async function handleShotsGeneration(req: express.Request, res: express.Response, regenerate: boolean) {
  const videoId = String(req.params.videoId)
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  // Both generation modes are real ffmpeg passes on the host machine; the
  // read route above never spawns anything.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Screenshot generation is only available to local clients' })
    return
  }
  if (!shotsLimiter.take(clientKey(req))) {
    res.setHeader('Retry-After', '2')
    res.status(429).json({ success: false, error: 'Screenshot requests are coming too fast' })
    return
  }
  const data = loadData()
  const video = findVideo(data, videoId)
  if (!video || !fs.existsSync(video.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  try {
    const generation = regenerate ? await regenerateShots(video) : await ensureShots(video)
    if (!generation) {
      res.status(500).json({ success: false, error: 'Screenshots could not be generated' })
      return
    }
    res.json({ success: true, data: shotsResponse(videoId, generation) })
  } catch (err) {
    // Async-handler rejections are not forwarded by Express 4.
    console.error('[shots] generation failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Screenshots could not be generated' })
  }
}

// The cache format a read-only request may serve: scene caches hold at least
// one shot, the legacy random format must be complete or it is stale.
export function readCachedShots(videoId: string): { times: number[]; mode: 'scene' | 'random' } | null {
  try {
    const meta = JSON.parse(fs.readFileSync(getShotMetaPath(videoId), 'utf-8'))
    if (!Array.isArray(meta.times) || meta.width !== SHOT_WIDTH) return null
    const isScene = meta.mode === 'scene'
    if (isScene ? meta.times.length < 1 : meta.times.length !== SHOT_COUNT) return null
    return { times: meta.times, mode: isScene ? 'scene' : 'random' }
  } catch {
    return null
  }
}

export function shotsResponse(videoId: string, generation: { times: number[]; mode: 'scene' | 'random' }) {
  return {
    shots: listShots(videoId, generation.times),
    version: readShotsVersion(videoId),
    mode: generation.mode,
  }
}

app.get('/api/videos/:videoId/shots', (req, res) => {
  const videoId = String(req.params.videoId)
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  // Read-only: lists whatever the cache holds. Generation is a host-only POST
  // below, so watching the library on a LAN device cannot queue ffmpeg passes
  // on the machine serving it.
  const cached = readCachedShots(videoId)
  if (!cached) {
    // A missing or old-format cache cannot be rebuilt here and generation is
    // host-only, so the code lets a LAN client say "generate on the host"
    // instead of showing a dead preview with no way out.
    res.status(404).json({
      success: false,
      code: 'shots-host-generation',
      error: 'Screenshots have not been generated on the host machine yet',
    })
    return
  }
  res.json({ success: true, data: shotsResponse(videoId, cached) })
})
app.post('/api/videos/:videoId/shots/ensure', (req, res) => handleShotsGeneration(req, res, false))
app.post('/api/videos/:videoId/shots', (req, res) => handleShotsGeneration(req, res, true))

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
  const shotPath = findShotFile(videoId, idx)
  if (!shotPath) {
    res.status(404).json({ success: false, error: 'Screenshot not found' })
    return
  }
  // Serving counts as cache access for the whole shot directory, like an HLS
  // segment does for its tier dir.
  bumpCacheAccess(path.join(SHOTS_DIR, videoId))
  res.setHeader('Content-Type', shotPath.endsWith('.webp') ? 'image/webp' : 'image/jpeg')
  res.setHeader('Cache-Control', 'public, max-age=604800')
  streamFile(shotPath, res)
})

