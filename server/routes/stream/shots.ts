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
  runFfmpeg,
  runFfmpegCollect,
  captureProbeMeta,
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

// One process writes the whole set. A launch costs this server more than the
// frame does: on Windows CreateProcess runs on the main thread, and the
// static ffmpeg took half a second to start here — thirty-six launches froze
// every other request thirty-six times per video. Each frame is still its own
// input seek, so these are the frames the per-shot command wrote, byte for
// byte (measured on 720p and 1080p sources). Every input decodes
// single-threaded: thirty-six decoders at ffmpeg's default threading peaked
// at 2–5 GB on a 1080p clip, this way the pass stays within a few hundred MB
// and takes about as long as the old four-at-a-time run did.
// The whole pass gets one budget rather than one per frame: a seek decodes at
// most a GOP, and 4K sources on a slow machine are the case it has to cover.
const SHOT_PASS_TIMEOUT_MS = 180000

function temporaryPath(outPath: string): string {
  // Keep the extension: ffmpeg infers the image encoder from it.
  return outPath.replace(/(\.\w+)$/, '.tmp$1')
}

// A WebP is complete when its RIFF box ends where the file does. The process
// is killed on a timeout and may leave a frame half written, and its exit code
// says nothing about which frames landed — this does.
function isCompleteWebp(file: string): boolean {
  let fd: number | undefined
  try {
    const size = fs.statSync(file).size
    if (size < 12) return false
    const header = Buffer.alloc(12)
    fd = fs.openSync(file, 'r')
    fs.readSync(fd, header, 0, 12, 0)
    return header.toString('ascii', 0, 4) === 'RIFF'
      && header.toString('ascii', 8, 12) === 'WEBP'
      && header.readUInt32LE(4) + 8 === size
  } catch {
    return false
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* best effort */ } }
  }
}

// Seeks to every time and writes one scaled frame per output path. Resolves
// to which outputs landed, in order; a frame that did not is simply false.
export async function captureShots(videoPath: string, times: number[], outPaths: string[], priority: FfmpegPriority = 'foreground'): Promise<boolean[]> {
  const args: string[] = []
  times.forEach(time => args.push('-threads', '1', '-ss', time.toFixed(1), '-i', videoPath))
  outPaths.forEach((outPath, i) => args.push(
    '-map', `${i}:V:0`, '-frames:v', '1', '-an', '-vf', `scale=${SHOT_WIDTH}:-2`,
    '-c:v', 'libwebp', '-quality', '80', '-compression_level', '4', temporaryPath(outPath),
  ))
  await runFfmpeg(args, SHOT_PASS_TIMEOUT_MS, priority)
  return outPaths.map(outPath => {
    const tmp = temporaryPath(outPath)
    try {
      if (!isCompleteWebp(tmp)) return false
      fs.renameSync(tmp, outPath)
      return true
    } catch {
      return false
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch { /* best effort */ }
    }
  })
}

export async function generateShots(video: VideoInfo, options: { scene: boolean }, priority: FfmpegPriority = 'foreground'): Promise<ShotGeneration> {
  try {
    let duration = video.meta.duration
    if (!duration || !isFinite(duration) || duration <= 0) {
      // One probe per video: captureProbeMeta records what it reads, so the
      // scene pass that follows this set — and any later regeneration — reads
      // the duration instead of spawning a probe of its own. A launch costs
      // this server half a second.
      await captureProbeMeta(video.id, video.path, priority)
      duration = loadData().videoMeta[video.id]?.duration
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
    // One process for the set. Nothing written at all means ffmpeg cannot
    // decode this source; a few missing frames only shrink the set.
    const captured = await captureShots(video.path, times, times.map((_, i) => path.join(dir, shotFileName(i + 1))), priority)
    if (!captured.some(Boolean)) {
      fs.rmSync(dir, { recursive: true, force: true })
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

// Registers a generation for a video without a cache and returns its promise:
// a cache hit resolves at once, an undecodable source resolves to null, and
// anything already running is shared. `launch` decides when the work starts —
// the default is now, and the HTTP route holds it until its answer is out.
// The job is on the map before this returns, so a reader can tell "a
// generation is under way" from "nothing is happening" in the same tick.
export function scheduleShots(video: VideoInfo, priority: FfmpegPriority = 'foreground', launch: (run: () => void) => void = run => run()): Promise<ShotGeneration> {
  // Same rule as the read route: a cache a reader may serve needs no work.
  const cached = readCachedShots(video.id)
  if (cached) return Promise.resolve(cached)
  const pending = shotJobs.get(video.id)
  if (pending) return pending
  // A remembered failure means ffmpeg already proved this source unreadable;
  // answering instantly keeps the browse path cheap instead of respawning the
  // capture attempts behind every card mount.
  if (isDecodeFailureCached(video.id)) return Promise.resolve(null)
  const job = new Promise<ShotGeneration>((resolve, reject) => {
    launch(() => { generateShots(video, { scene: false }, priority).then(resolve, reject) })
  })
  shotJobs.set(video.id, job)
  void job.finally(() => shotJobs.delete(video.id)).catch(() => {})
  // The browse path must stay cheap: the quick random set is what the job
  // writes, and the background upgrader replaces it with scene chapters later.
  enqueueSceneUpgrade(video.id)
  return job
}

export function ensureShots(video: VideoInfo, priority: FfmpegPriority = 'foreground'): Promise<ShotGeneration> {
  return scheduleShots(video, priority)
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
      // The fast set this video was queued behind may still be generating — a
      // real file takes 8–10 s to capture, longer than the grace period. The
      // worker used to look once, find the job busy and drop the video for
      // good, so a set only ever grew scene chapters when its capture was
      // quick or the user clicked regenerate. Wait the job out (a few rounds
      // at most: a manual regenerate can start another one meanwhile), then
      // keep the grace period the browse path was promised.
      for (let waits = 0; waits < 3; waits++) {
        const pending = shotJobs.get(videoId)
        if (!pending) break
        await pending.catch(() => {})
      }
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
          // On the job map like every other generation: an ensure or a
          // regenerate that arrives while the pass runs joins it or waits for
          // it, and the read route says "pending", instead of a second
          // process writing the same directory.
          const job = generateShots(video, { scene: true }, 'background')
          shotJobs.set(videoId, job)
          void job.finally(() => shotJobs.delete(videoId)).catch(() => {})
          await job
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
// The gates both generation routes share: id shape, host-only, rate limit,
// existing file. Returns the video row, or null once it has answered itself.
function resolveShotTarget(req: express.Request, res: express.Response): VideoInfo | null {
  const videoId = String(req.params.videoId)
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return null
  }
  // Both routes are real ffmpeg passes on the host machine; the read route
  // below never spawns anything.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Screenshot generation is only available to local clients' })
    return null
  }
  if (!shotsLimiter.take(clientKey(req))) {
    res.setHeader('Retry-After', '2')
    res.status(429).json({ success: false, error: 'Screenshot requests are coming too fast' })
    return null
  }
  const video = findVideo(loadData(), videoId)
  if (!video || !fs.existsSync(video.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return null
  }
  return video
}

// The cache format a read-only request may serve: scene caches hold at least
// one shot, the legacy random format must be complete or it is stale.
export function readCachedShots(videoId: string): ShotGeneration {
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

// What a reader is told while the pass runs: nothing to show yet, and the
// `pending` flag that tells the client to ask again instead of giving up.
function pendingShots(videoId: string) {
  return { shots: [], version: readShotsVersion(videoId), mode: null, pending: true }
}

export function shotsResponse(videoId: string, generation: { times: number[]; mode: 'scene' | 'random' }) {
  return {
    shots: listShots(videoId, generation.times),
    version: readShotsVersion(videoId),
    mode: generation.mode,
  }
}

// Opening a video calls this. The answer never waits for the frames: a cache
// hit is 200 at once and a remembered failure is 500 at once; anything else
// is a 202, and the pass starts only once that answer is on the wire —
// spawn() blocks the event loop for half a second here, and that must not
// land in front of the 202. The client then polls the read route.
export function handleShotsEnsure(req: express.Request, res: express.Response) {
  const video = resolveShotTarget(req, res)
  if (!video) return
  const cached = readCachedShots(video.id)
  if (cached) {
    res.json({ success: true, data: shotsResponse(video.id, cached) })
    return
  }
  if (isDecodeFailureCached(video.id)) {
    res.status(500).json({ success: false, error: 'Screenshots could not be generated' })
    return
  }
  let launched = false
  scheduleShots(video, 'foreground', run => {
    launched = true
    // `close` also fires after `finish`, and on its own when the client hangs
    // up before the answer; the flag keeps the pass single.
    let started = false
    const start = () => {
      if (started) return
      started = true
      run()
    }
    res.once('finish', start)
    res.once('close', start)
  }).catch(err => {
    // A request that joined a running job leaves the report to its launcher.
    if (launched) console.error('[shots] generation failed:', err)
  })
  res.status(202).json({ success: true, data: pendingShots(video.id) })
}

// The explicit regenerate request: the caller asked for a scene pass and
// waits for its result.
export async function handleShotsGeneration(req: express.Request, res: express.Response) {
  const video = resolveShotTarget(req, res)
  if (!video) return
  try {
    const generation = await regenerateShots(video)
    if (!generation) {
      res.status(500).json({ success: false, error: 'Screenshots could not be generated' })
      return
    }
    res.json({ success: true, data: shotsResponse(video.id, generation) })
  } catch (err) {
    // Caught here so the answer keeps this route's envelope.
    console.error('[shots] generation failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Screenshots could not be generated' })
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
    // The host client that just got a 202 from ensure polls this route: say
    // the pass is running rather than let a 404 read as a dead end.
    if (isLocalControlRequest(req) && shotJobs.has(videoId)) {
      res.status(202).json({ success: true, data: pendingShots(videoId) })
      return
    }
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
app.post('/api/videos/:videoId/shots/ensure', (req, res) => handleShotsEnsure(req, res))
app.post('/api/videos/:videoId/shots', (req, res) => handleShotsGeneration(req, res))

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

