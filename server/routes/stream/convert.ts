import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import type { AppData } from '../../core/types'
import { app } from '../../app'
import { loadData, persistSettingScalar } from '../../core/data'
import { DATA_DIR, toExternalPath } from '../../core/paths'
import { findVideo, moveVideoFile, noteLibraryStructureChanged } from '../../core/scan'
import {
  captureProbeMeta,
  probeVideoInfoCached,
  isFfmpegCancelled,
  isFfmpegQueueFull,
  acquireFfmpegSlot,
  releaseFfmpegSlot,
  deferFfmpegLaunch,
  trackFfmpegProcess,
} from '../../core/media'
import { isLocalControlRequest } from '../../core/access'
import { clearJob, journalJob, readJob } from '../../core/job-journal'
import {
  HW_ENCODER_CANDIDATES,
  cachedEncoders,
  probeEncoders,
  resolveConvertEncoder,
  videoEncoderArgs,
  SOFTWARE_LADDER_DEFAULT_RUNGS,
  SOFTWARE_LADDER_MAX_RUNGS,
  SOFTWARE_LADDER_MIN_RUNGS,
} from '../../core/transcode-plan'

// Cross-module wiring (symbols moved with their owning state).
import { softwareLadderBudget, streamShuttingDown } from './hls'
import { readOfflinePrepared, rememberOfflinePrepared } from './offline'
import { LEGACY_VIDEO_CODECS, remuxProgress, setTerminalProgress } from './remux'
// --- On-demand transcode: a legacy-codec video becomes a browser-playable
// H.264 copy written next to the source file as "<name> (web).mp4" ---

export const CONVERT_SUFFIX = ' (web).mp4'

// --- Sequential batch conversion queue ---
// Single-badge converts and batch selections all go through the same queue so
// only one CPU-bound transcode runs at a time.

export interface ConvertQueueItem {
  videoId: string
  name: string
  srcPath: string
  outPath: string
  tmpPath: string
  duration?: number
  // Offline-prepare items stay in data/convert (never moved into the source
  // folder), are excluded from the boot-time tmp sweep and surface through
  // the offline-status/file endpoints instead of the library.
  offline?: boolean
}

export const convertPending: ConvertQueueItem[] = []
export let convertCurrent: ConvertQueueItem | null = null
export let convertRunning = false
// Failed conversions stay listed until a retry succeeds or the video becomes
// ineligible; the queue indicator surfaces them with a retry action.
export const convertFailures: Array<{ videoId: string; name: string; reason: string; at: number }> = []

export const CONVERT_QUEUE_KIND = 'convert-queue'

// Queue membership is journaled at job boundaries (enqueue / start / finish),
// never from the progress callback. A force-killed server used to forget the
// whole queue; the next start now resumes it instead of leaving the floating
// indicator to silently disappear.
export function persistConvertQueue(): void {
  if (!convertCurrent && convertPending.length === 0) {
    clearJob(CONVERT_QUEUE_KIND)
    return
  }
  journalJob(CONVERT_QUEUE_KIND, { current: convertCurrent, pending: convertPending })
}

export function enqueueConvert(item: ConvertQueueItem): void {
  fs.mkdirSync(path.dirname(item.tmpPath), { recursive: true })
  const failureIndex = convertFailures.findIndex(entry => entry.videoId === item.videoId)
  if (failureIndex >= 0) convertFailures.splice(failureIndex, 1)
  convertPending.push(item)
  persistConvertQueue()
  pumpConvertQueue()
}

export function pumpConvertQueue(): void {
  if (convertRunning) return
  // A shutdown kill must not be followed by the next queued conversion: the
  // journal keeps the pending list and the next boot resumes it.
  if (streamShuttingDown) return
  const item = convertPending.shift()
  if (!item) return
  convertRunning = true
  convertCurrent = item
  persistConvertQueue()
  void (async () => {
    // When the pool queue is saturated the item goes back to the head of the
    // queue, and the finally must not immediately pump it again — that would
    // spin through the same probe/launch until the queue frees.
    let deferPump = false
    // The probe, the transcode and the progress write all sit inside the guard
    // because any of them can throw. convertRunning gates the whole queue, so
    // an escape here left it stuck true and every later convert request became
    // a no-op until the process restarted. The finally block is what keeps the
    // queue draining, and it also hands the next item a turn.
    try {
      remuxProgress.set(item.videoId, { percent: 0, speed: null, running: true })
      // Already-compatible audio (AAC/MP3) copies through untouched; only exotic
      // tracks re-encode. The probe shares the ffmpeg pool and its result cache.
      const audioCodec = (await probeVideoInfoCached(item.videoId, item.srcPath)).audioCodec
      await runTranscode(item.videoId, item.srcPath, item.tmpPath, item.duration, audioCodec)
      const status = remuxProgress.get(item.videoId)
      if (status?.done && fs.existsSync(item.tmpPath) && fs.statSync(item.tmpPath).size > 0) {
        if (item.offline) {
          // The offline copy belongs to data/convert, not to the user's
          // library: same-directory rename, no mtime stamping (it is not a
          // library entry) and no structure bump (the library must not
          // discover it as a new video).
          fs.renameSync(item.tmpPath, item.outPath)
          rememberOfflinePrepared(item.videoId)
        } else {
        await moveVideoFile(item.tmpPath, item.outPath)
        // Stamp the copy with the source's modification time so it lands in
        // the same month group as the original instead of "today".
        const srcStat = fs.statSync(item.srcPath)
        fs.utimesSync(item.outPath, srcStat.atime, srcStat.mtime)
        noteLibraryStructureChanged()
        }
      } else {
        try { if (fs.existsSync(item.tmpPath)) fs.unlinkSync(item.tmpPath) } catch { /* best effort */ }
        const reason = status?.error ?? 'Conversion failed'
        if (!status?.error) setTerminalProgress(remuxProgress, item.videoId, { percent: 0, speed: null, running: false, error: reason })
        const existing = convertFailures.find(entry => entry.videoId === item.videoId)
        if (existing) { existing.reason = reason; existing.at = Date.now() }
        else convertFailures.push({ videoId: item.videoId, name: item.name, reason, at: Date.now() })
      }
    } catch (err) {
      if (isFfmpegCancelled(err) || isFfmpegQueueFull(err)) {
        // Shutdown cancelled the launch (or the pool queue was full): put the
        // item back at the head of the queue so the persistConvertQueue in the
        // finally re-journals it — recording it as a failure would poison the
        // queue panel, and dropping it from the journal would lose it.
        convertPending.unshift(item)
        deferPump = isFfmpegQueueFull(err)
        return
      }
      // An unexpected throw (unreadable source, a full disk, a rename race) must
      // still be recorded and, above all, must not escape the finally below.
      const reason = (err as Error).message
      try { setTerminalProgress(remuxProgress, item.videoId, { percent: 0, speed: null, running: false, error: reason }) } catch { /* best effort */ }
      try { if (fs.existsSync(item.tmpPath)) fs.unlinkSync(item.tmpPath) } catch { /* best effort */ }
      const existing = convertFailures.find(entry => entry.videoId === item.videoId)
      if (existing) { existing.reason = reason; existing.at = Date.now() }
      else convertFailures.push({ videoId: item.videoId, name: item.name, reason, at: Date.now() })
    } finally {
      convertRunning = false
      convertCurrent = null
      persistConvertQueue()
      if (deferPump) {
        // Retry after the saturation clears instead of re-entering the queue
        // immediately. unref: a pending retry must never keep the process
        // alive during shutdown (the pump itself bails on streamShuttingDown).
        const timer = setTimeout(pumpConvertQueue, 5000)
        timer.unref?.()
      } else {
        pumpConvertQueue()
      }
    }
  })()
}

// Startup hook: re-queue what a force-killed run left behind. Entries whose
// source vanished or whose output already exists are retired instead of retried.

export function restoreConvertQueue(): void {
  const entry = readJob<{ current?: ConvertQueueItem | null; pending?: ConvertQueueItem[] }>(CONVERT_QUEUE_KIND)
  if (!entry) return
  clearJob(CONVERT_QUEUE_KIND)
  const saved = [...(entry.data?.current ? [entry.data.current] : []), ...(entry.data?.pending ?? [])]
  const keepTmpFiles = new Set<string>()
  for (const item of saved) {
    if (!item
      || typeof item.videoId !== 'string'
      || typeof item.srcPath !== 'string'
      || typeof item.outPath !== 'string'
      || typeof item.tmpPath !== 'string') continue
    if (!fs.existsSync(item.srcPath) || fs.existsSync(item.outPath)) continue
    if (convertPending.some(queued => queued.videoId === item.videoId)) continue
    convertPending.push(item)
    keepTmpFiles.add(item.tmpPath)
  }
  // A killed transcode leaves a half-written data/convert/<id>.mp4 behind.
  // Restored jobs rewrite theirs from scratch (-y); the rest would leak.
  try {
    const offlineReady = readOfflinePrepared()
    for (const name of fs.readdirSync(path.join(DATA_DIR, 'convert'))) {
      const filePath = path.join(DATA_DIR, 'convert', name)
      // Completed offline copies are durable deliverables (their client may
      // re-download), not half-written tmp files.
      if (!keepTmpFiles.has(filePath) && !offlineReady.has(name)) fs.rmSync(filePath, { force: true })
    }
  } catch { /* the directory only exists after a first conversion */ }
  if (convertPending.length === 0) {
    clearJob(CONVERT_QUEUE_KIND)
    return
  }
  console.log(`[convert-queue] resuming ${convertPending.length} conversion(s) interrupted by the last shutdown`)
  persistConvertQueue()
  pumpConvertQueue()
}

export function convertQueueSnapshot() {
  const current = convertCurrent
  const progress = current ? remuxProgress.get(current.videoId) : undefined
  return {
    running: convertRunning,
    current: current && progress
      ? {
          videoId: current.videoId,
          name: current.name,
          percent: progress.percent,
          speed: progress.speed,
          error: progress.error ?? null,
        }
      : null,
    pending: convertPending.map(item => ({ videoId: item.videoId, name: item.name })),
    failed: convertFailures,
  }
}

// The three numbers /api/metrics exports. Unlike the snapshot this reads no
// progress entry and allocates nothing, so a scrape every few seconds is free.
// `failed` counts the conversions currently recorded as failed — an entry
// leaves the list when the same video is queued again, so it is a gauge.
export function convertQueueDepth(): { pending: number; running: boolean; failed: number } {
  return { pending: convertPending.length, running: convertRunning, failed: convertFailures.length }
}

// Validation shared by the single and batch convert endpoints: returns the
// queue item, or the reason the video cannot be converted.
export async function buildConvertItem(data: AppData, videoId: string): Promise<ConvertQueueItem | string> {
  const video = findVideo(data, videoId)
  if (!video) return 'Video not found in loaded folders'
  // The codec may not be probed yet — a batch click must not silently skip
  // files just because nobody opened their cards before.
  if (typeof data.videoMeta[videoId]?.codec !== 'string') await captureProbeMeta(videoId, video.path)
  const codec = data.videoMeta[videoId]?.codec
  if (!codec || !LEGACY_VIDEO_CODECS.has(codec)) return `Codec ${codec || 'unknown'} is already browser-friendly — no conversion needed`
  const outPath = path.join(path.dirname(path.resolve(video.path)), `${video.name.replace(/\.[^.]+$/, '')}${CONVERT_SUFFIX}`)
  if (fs.existsSync(outPath)) return `The converted copy already exists: ${path.basename(outPath)}`
  if (convertPending.some(item => item.videoId === videoId) || convertCurrent?.videoId === videoId) return 'Already queued for conversion'
  return {
    videoId,
    name: video.name,
    srcPath: video.path,
    outPath,
    tmpPath: path.join(DATA_DIR, 'convert', `${videoId}.mp4`),
    duration: data.videoMeta[videoId]?.duration,
  }
}

// Exported for the spawn-failure leak regression tests (ffmpeg-pool.test.cjs).
export function runTranscode(videoId: string, srcPath: string, outPath: string, durationSeconds: number | undefined, audioCodec?: string): Promise<void> {
  return new Promise(resolve => {
    // `useSoftware` is flipped by the runtime fallback below; `hwFailureTail`
    // keeps the first attempt's ffmpeg complaint so a final error can name both.
    let useSoftware = false
    let hwFailureTail = ''
    let finished = false

    const launch = () => {
      // The convert queue is batch work: it yields its slot demand to the
      // two-slot background budget instead of competing with playback.
      if (!acquireFfmpegSlot('background')) {
        deferFfmpegLaunch(launch, 'background')
        return
      }
      if (!ffmpegPath) {
        releaseFfmpegSlot()
        setTerminalProgress(remuxProgress, videoId, { percent: 0, speed: null, running: false, error: 'ffmpeg is unavailable' })
        finish()
        return
      }
      let buffer = ''
      let stderrTail = ''
      // Resolve the encoder at job start so a settings change applies to the
      // next item without a restart; the H.264/AAC pair is what every browser
      // decodes, only the video encoder varies. The software fallback bypasses
      // probing entirely and goes straight to libx264.
      const data = loadData()
      const quality = data.convertQuality ?? 19
      const resolvedEncoder = useSoftware
        ? 'libx264'
        : resolveConvertEncoder(data.convertEncoder ?? 'auto', cachedEncoders())
      const encoderArgs = videoEncoderArgs(resolvedEncoder, quality)
      // AAC/MP3 ride inside MP4 and decode everywhere — copy instead of
      // generational audio loss. Exotic tracks still re-encode to AAC stereo.
      const audioArgs = audioCodec === 'aac' || audioCodec === 'mp3'
        ? ['-c:a', 'copy']
        : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']
      const proc = spawn(ffmpegPath, [
        '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
        '-i', toExternalPath(srcPath), ...encoderArgs, ...audioArgs,
        '-movflags', '+faststart', '-f', 'mp4', toExternalPath(outPath),
      ], { windowsHide: true })
      trackFfmpegProcess(proc)
      proc.stdout?.on('data', (d: Buffer) => {
        buffer += d.toString()
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        const get = (key: string) => lines.find(l => l.startsWith(`${key}=`))
        const outTime = get('out_time_ms') ?? get('out_time_us')
        const speedMatch = get('speed')?.match(/([\d.]+)x/)
        if (outTime !== undefined || speedMatch) {
          // ffmpeg's out_time_ms is misnamed: the value is microseconds.
          const seconds = outTime !== undefined ? Number(outTime.split('=')[1]) / 1e6 : undefined
          const percent = seconds !== undefined && durationSeconds
            ? Math.min(99, Math.max(0, Math.round(seconds / durationSeconds * 100)))
            : 0
          remuxProgress.set(videoId, { percent, speed: speedMatch ? Number(speedMatch[1]) : null, running: true })
        }
      })
      proc.stderr?.on('data', (d: Buffer) => {
        stderrTail = (stderrTail + d.toString()).slice(-2000)
      })
      proc.on('close', code => {
        // A failed spawn reaches `error` (which ran finish above) *and* then
        // `close`; entering the fallback then would double-release the slot
        // and re-run the whole transcode whose finish() could never release
        // the retry's slot — a permanent leak of one of the four.
        if (finished) return
        if (code === 0) {
          setTerminalProgress(remuxProgress, videoId, { percent: 100, speed: null, running: false, done: true })
          finish()
          return
        }
        // Runtime fallback: a hardware encoder that passed probing can still
        // fail on real input. Retry once with libx264 before reporting failure.
        // `-y` on the next launch overwrites the partial MP4 in place.
        if (!useSoftware && !streamShuttingDown && resolvedEncoder !== 'libx264') {
          useSoftware = true
          hwFailureTail = stderrTail.split('\n').filter(Boolean).slice(-3).join(' | ')
          console.warn(`[convert] ${resolvedEncoder} failed (code ${code}); retrying ${videoId} with libx264`)
          releaseFfmpegSlot()
          remuxProgress.set(videoId, { percent: 0, speed: null, running: true })
          launch()
          return
        }
        const tail = stderrTail.split('\n').filter(Boolean).slice(-3).join(' | ')
        const hwNote = hwFailureTail ? `Hardware encoder also failed earlier (${hwFailureTail}); software fallback did not recover. ` : ''
        setTerminalProgress(remuxProgress, videoId, {
          percent: 100, speed: null, running: false,
          error: `${hwNote}ffmpeg exited with code ${code}${tail ? `: ${tail}` : ''}`,
        })
        finish()
      })
      proc.on('error', err => {
        console.error('[ffmpeg spawn error]', err.message)
        setTerminalProgress(remuxProgress, videoId, { percent: 0, speed: null, running: false, error: err.message })
        finish()
      })
    }
    function finish() {
      // Same double-release guard as the remux path above. The fallback path
      // releases the slot itself before re-launching, so it must not run finish.
      if (finished) return
      finished = true
      releaseFfmpegSlot()
      resolve()
    }
    launch()
  })
}

// Long-running: the endpoint only enqueues the job; the card badge polls
// /remux-progress until it settles. Host-only — it writes into the library
// folders.
app.post('/api/videos/:videoId/convert', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Converting is only available to local clients' })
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
  const item = await buildConvertItem(loadData(), videoId)
  if (typeof item === 'string') {
    res.status(409).json({ success: false, error: item })
    return
  }
  enqueueConvert(item)
  res.json({ success: true, data: { started: true, queuedBehind: convertPending.length } })
})

// Batch conversion: every eligible selected video is queued (one transcode at
// a time); ineligible ones are skipped with a reason.
app.post('/api/videos/batch-convert', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Converting is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const ids = (req.body ?? {}).videoIds
  if (!Array.isArray(ids) || ids.length === 0
    || ids.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]{1,16}$/.test(id))) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array of valid video ids is required' })
    return
  }
  const data = loadData(true)
  let queued = 0
  const skipped: Array<{ videoId: string; reason: string }> = []
  for (const videoId of ids as string[]) {
    const item = await buildConvertItem(data, videoId)
    if (typeof item === 'string') skipped.push({ videoId, reason: item })
    else { enqueueConvert(item); queued++ }
  }
  res.json({ success: true, data: { queued, skipped } })
})

app.get('/api/videos/convert-queue', (req, res) => {
  res.json({ success: true, data: convertQueueSnapshot() })
})

// Encoder capabilities + current convert tuning. The probe really encodes
// three frames per candidate, so the result reflects working hardware, not
// just a compiled-in encoder name.
//
// ?refresh=1 forces that whole probe again. The in-flight dedup bounded the
// concurrency but not the repetition, so a loop of GETs could keep the GPU busy
// indefinitely: the forced path is host-only and rate-limited.
export const ENCODER_REFRESH_COOLDOWN_MS = 30_000
export let encoderRefreshAt = 0

app.get('/api/videos/convert-settings', async (req, res) => {
  const refresh = req.query.refresh === '1'
  if (refresh) {
    if (!isLocalControlRequest(req)) {
      res.status(403).json({ success: false, error: 'Re-probing encoders is only available to local clients' })
      return
    }
    if (Date.now() - encoderRefreshAt < ENCODER_REFRESH_COOLDOWN_MS) {
      res.status(429).json({ success: false, error: 'Encoder probing was refreshed moments ago — try again shortly' })
      return
    }
    encoderRefreshAt = Date.now()
  }
  const available = await probeEncoders(refresh)
  const data = loadData()
  const encoder = data.convertEncoder ?? 'auto'
  res.json({
    success: true,
    data: {
      encoders: [
        { id: 'auto', label: 'Auto (hardware if available)' },
        { id: 'libx264', label: 'Software (libx264)' },
        ...HW_ENCODER_CANDIDATES.map(candidate => ({
          id: candidate.id,
          label: candidate.label,
          available: available.includes(candidate.id),
        })),
      ],
      encoder,
      quality: data.convertQuality ?? 19,
      softwareRungs: softwareLadderBudget(),
    },
  })
})

app.put('/api/videos/convert-settings', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Convert settings are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  const encoder = body.encoder
  const quality = body.quality
  const softwareRungs = body.softwareRungs
  const validEncoders = ['auto', 'libx264', ...HW_ENCODER_CANDIDATES.map(candidate => candidate.id)]
  if (typeof encoder !== 'string' || !validEncoders.includes(encoder)) {
    res.status(400).json({ success: false, error: 'Unknown encoder' })
    return
  }
  if (!Number.isInteger(quality) || (quality as number) < 14 || (quality as number) > 32) {
    res.status(400).json({ success: false, error: 'Quality must be an integer between 14 and 32' })
    return
  }
  if (softwareRungs !== undefined
    && (!Number.isInteger(softwareRungs)
      || (softwareRungs as number) < SOFTWARE_LADDER_MIN_RUNGS
      || (softwareRungs as number) > SOFTWARE_LADDER_MAX_RUNGS)) {
    res.status(400).json({
      success: false,
      error: `Software quality tiers must be a whole number between ${SOFTWARE_LADDER_MIN_RUNGS} and ${SOFTWARE_LADDER_MAX_RUNGS}`,
    })
    return
  }
  const data = loadData()
  data.convertEncoder = encoder
  data.convertQuality = quality
  persistSettingScalar('convertEncoder', encoder)
  persistSettingScalar('convertQuality', quality)
  // A client from before this setting existed simply does not send it: the
  // stored budget then stays as it is instead of silently resetting.
  if (softwareRungs !== undefined) {
    data.convertSoftwareRungs = softwareRungs
    persistSettingScalar('convertSoftwareRungs', softwareRungs)
  }
  res.json({
    success: true,
    data: { encoder, quality, softwareRungs: data.convertSoftwareRungs ?? SOFTWARE_LADDER_DEFAULT_RUNGS },
  })
})
