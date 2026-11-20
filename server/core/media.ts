import fs from 'fs'
import os from 'os'
import { spawn, type ChildProcess } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import type express from 'express'
import { defaultMeta, persistVideoMeta } from './data'
import type { VideoMeta } from './types'
import { classifyResolution, classifyOrientation, classifyDuration } from './scan'
import { noteVideoMetaChanged } from './library-version'
import { loadData } from './data'
import { toExternalArgs } from './paths'

// --- Safe file streaming ---
// Destroy the read stream when the client disconnects mid-stream; otherwise
// aborted range requests leak file handles until the server hits EMFILE.
function streamFile(filePath: string, res: express.Response, options?: { start?: number; end?: number }) {
  const stream = fs.createReadStream(filePath, options)
  // Without this handler a read error (file replaced, drive gone) surfaces as an
  // unhandled 'error' event and the response hangs until the socket times out.
  stream.on('error', (err: Error) => {
    if (!stream.destroyed) stream.destroy()
    if (res.headersSent) res.destroy(err)
    else res.status(500).json({ success: false, error: 'Failed to read file' })
  })
  stream.pipe(res)
  res.on('close', () => { if (!stream.destroyed) stream.destroy() })
}

// --- Range header parsing ---
// Returns null when the header should be ignored (reply with the full body),
// 'unsatisfiable' when it is a byte range we cannot serve (reply 416).
type RangeSpec = { start: number; end: number }

function parseRangeHeader(header: string | undefined, fileSize: number): RangeSpec | null | 'unsatisfiable' {
  if (!header) return null
  const match = /^bytes=(.*)$/.exec(header.trim())
  // RFC 7233: a range unit we do not understand must be ignored.
  if (!match) return null
  const spec = match[1].trim()
  // Multi-range responses are not implemented; ignoring the header is allowed.
  if (spec.includes(',')) return null

  const dash = spec.indexOf('-')
  if (dash < 0) return 'unsatisfiable'
  const rawStart = spec.slice(0, dash).trim()
  const rawEnd = spec.slice(dash + 1).trim()
  if (!rawStart && !rawEnd) return 'unsatisfiable'
  if (rawStart && !/^\d+$/.test(rawStart)) return 'unsatisfiable'
  if (rawEnd && !/^\d+$/.test(rawEnd)) return 'unsatisfiable'

  let start: number
  let end: number
  if (!rawStart) {
    // suffix-byte-range-spec: the last N bytes of the representation.
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, fileSize - suffix)
    end = fileSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Math.min(Number(rawEnd), fileSize - 1) : fileSize - 1
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'unsatisfiable'
  if (start > end || start >= fileSize) return 'unsatisfiable'
  return { start, end }
}
// On-demand server-side thumbnail generation with ffmpeg.
// A capped pool of ffmpeg processes keeps burst scrolls from forking hundreds.
const THUMB_WIDTH = 320
const FFMPEG_MAX_CONCURRENT = 4
// A background slot caps how many ffmpeg processes run at once, but ffmpeg
// also sizes its decoder/filter thread pool to every core by default — one
// background scene-cut scan can still saturate a small machine from inside
// its slot. Background launches are pinned to half the cores, the same budget
// the pool reserves for them, so the interactive path keeps real cores.
// VIDEOVAULT_FFMPEG_BG_THREADS overrides.
const FFMPEG_BACKGROUND_THREADS = (() => {
  const override = Number(process.env.VIDEOVAULT_FFMPEG_BG_THREADS)
  if (Number.isInteger(override) && override >= 1) return override
  const cores = os.availableParallelism ? os.availableParallelism() : os.cpus().length
  return Math.max(1, Math.floor(cores / 2))
})()

// Input-scoped `-threads` for background launches: limiting the decoder (and,
// as a trailing default, filters) is what keeps one process from using every
// core. Foreground playback keeps ffmpeg's default full-parallelism decode.
function backgroundThreadArgs(background: boolean): string[] {
  return background ? ['-threads', String(FFMPEG_BACKGROUND_THREADS)] : []
}

// Every ffmpeg child this process owns, so a signal-led shutdown can terminate
// them all: a killed `-y` writer only ever loses a rebuildable cache artifact,
// while an orphaned one keeps writing into a directory the next startup wipes
// as stale. Callers that spawn outside this module (HLS, remux, thumbnails)
// register through trackFfmpegProcess; live HLS transcodes additionally carry
// their own killAllHlsTranscodes bookkeeping, and a double kill is harmless.
const liveFfmpeg = new Set<ChildProcess>()

export function trackFfmpegProcess(proc: ChildProcess): void {
  liveFfmpeg.add(proc)
  proc.once('close', () => { liveFfmpeg.delete(proc) })
}

export function terminateAllFfmpeg(): void {
  for (const proc of liveFfmpeg) {
    try { proc.kill() } catch { /* already gone */ }
  }
}

// --- Shutdown cancellation ---
// A launch attempted after suspendFfmpegLaunch() must not settle with a
// failure-shaped value ('' / false / an empty probe): those leak into
// persistence. A probe resolved as "unreadable" used to be recorded as a
// 5-minute CORRUPT badge on a perfectly healthy file, and scene/shot passes
// wrote empty results — a normal shutdown marked healthy files as broken.
// Launches cancelled by shutdown therefore reject with this sentinel, and
// every downstream catch site recognizes it to skip the decode-failure cache
// and any persistence (the next boot retries everything for real).
export class FfmpegCancelledError extends Error {
  constructor() {
    super('ffmpeg launch cancelled: the server is shutting down')
    this.name = 'FfmpegCancelledError'
  }
}

export function isFfmpegCancelled(err: unknown): boolean {
  return err instanceof FfmpegCancelledError
}

// Every queued launch is a request body the server already accepted (a
// thumbnail GET, a probe, a scene pass...). Nothing upstream bounds how many
// of those arrive, so the wait list used to grow without limit: a client
// scrolling a large library during a transcode could park hundreds of jobs,
// each holding its resolved video row and closure, and every freed slot handed
// work to an ever-older request. The cap turns that into a fast "busy" answer
// the caller can surface instead of unbounded memory growth.
export const FFMPEG_QUEUE_LIMIT = 64

export class FfmpegQueueFullError extends Error {
  readonly code = 'FFMPEG_QUEUE_FULL'
  constructor() {
    super('ffmpeg is busy: the launch queue is full')
    this.name = 'FfmpegQueueFullError'
  }
}

export function isFfmpegQueueFull(err: unknown): boolean {
  return err instanceof FfmpegQueueFullError
}

// Parks a launch until a slot frees. Returns false when the queue is already
// at its cap — the caller must then fail fast instead of extending the list.
function queueWaiter(run: () => void, background: boolean): boolean {
  if (ffmpegWaiters.length >= FFMPEG_QUEUE_LIMIT) return false
  ffmpegWaiters.push({ run, background })
  return true
}

// Domain jobs that drive their own ffmpeg children (remux, HLS) must not use
// the uncapped `deferFfmpegLaunch`: one endpoint with a retry loop could grow
// the waiter list without bound. Returns false when the queue is full.
export function tryDeferFfmpegLaunch(launch: () => void, priority: FfmpegPriority = 'foreground'): boolean {
  return queueWaiter(launch, priority === 'background')
}

// Run a pooled ffmpeg process and collect stderr for parsing (scene
// detection, probing). The pool bounds concurrency with thumbnail generation.
function runFfmpegCollect(args: string[], timeoutMs = 60000, priority: FfmpegPriority = 'foreground'): Promise<string> {
  const background = priority === 'background'
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeFfmpeg--
      wakeNextWaiter()
      fn()
    }
    let timer: NodeJS.Timeout | undefined
    const launch = () => {
      // Shutdown: reject with the cancellation sentinel (no slot was ever
      // taken) — resolving '' would make callers persist empty parses.
      if (launchSuspended) { reject(new FfmpegCancelledError()); return }
      if (!canHoldSlot(background)) {
        if (!queueWaiter(launch, background)) reject(new FfmpegQueueFullError())
        return
      }
      if (!ffmpegPath) { finish(() => reject(new Error('ffmpeg is unavailable'))); return }
      activeFfmpeg++
      let output = ''
      const proc = spawn(ffmpegPath, toExternalArgs(['-hide_banner', '-nostats', '-y', ...backgroundThreadArgs(background), ...args]), { windowsHide: true })
      trackFfmpegProcess(proc)
      timer = setTimeout(() => {
        proc.kill()
        finish(() => reject(new Error('ffmpeg timed out')))
      }, timeoutMs)
      proc.stderr?.on('data', (d: Buffer) => { output += d.toString() })
      proc.on('close', () => finish(() => resolve(output)))
      proc.on('error', (err: Error) => { noteSpawnFailure(err); finish(() => reject(err)) })
    }
    launch()
  })
}

// Writes exactly one frame to disk, so it needs no long-running budget. The
// timeout is not optional: this drives every thumbnail in the library, and a
// scan path pointing at an unplugged network drive or a pathological file can
// leave ffmpeg hanging forever. Without a kill, four such jobs hold all four
// slots for the life of the process and thumbnails, shots, probes and
// transcodes all stop together.
function runFfmpeg(args: string[], timeoutMs = 60000, priority: FfmpegPriority = 'foreground'): Promise<boolean> {
  const background = priority === 'background'
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (ok: boolean) => {
      // A failed spawn emits `error` before `close`, and the timeout fires
      // alongside whichever of the two lands first; without this guard the
      // shared counter would be decremented more than once per job and the
      // concurrency cap would silently stop holding.
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeFfmpeg--
      wakeNextWaiter()
      resolve(ok)
    }
    const launch = () => {
      // Shutdown: reject with the cancellation sentinel (no slot was ever
      // taken) — resolving false would read as a decode failure downstream.
      if (launchSuspended) { reject(new FfmpegCancelledError()); return }
      if (!canHoldSlot(background)) {
        if (!queueWaiter(launch, background)) reject(new FfmpegQueueFullError())
        return
      }
      if (!ffmpegPath) { resolve(false); return }
      activeFfmpeg++
      const proc = spawn(ffmpegPath, toExternalArgs(['-hide_banner', '-loglevel', 'error', '-y', ...backgroundThreadArgs(background), ...args]), { windowsHide: true })
      trackFfmpegProcess(proc)
      timer = setTimeout(() => {
        console.error('[ffmpeg] timed out after', timeoutMs, 'ms:', args[args.length - 1])
        proc.kill()
        finish(false)
      }, timeoutMs)
      proc.stderr?.on('data', (d: Buffer) => console.error('[ffmpeg]', d.toString().trim()))
      proc.on('close', code => finish(code === 0))
      proc.on('error', (err: Error) => { console.error('[ffmpeg spawn error]', err.message); noteSpawnFailure(err); finish(false) })
    }
    launch()
  })
}

// Runs a short-lived diagnostic ffmpeg child through the same pool as every
// other job and reports raw streams plus the exit code. Encoder probing, filter
// support and `/api/health`'s `-version` check used to spawn their children
// directly, so they could push the process count past every budget the pool
// enforces — and their own concurrency was invisible to it.
export interface FfmpegCapture {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
}

export function runFfmpegCapture(
  args: string[],
  options: { timeoutMs?: number; priority?: FfmpegPriority } = {},
): Promise<FfmpegCapture> {
  const { timeoutMs = 60_000, priority = 'foreground' } = options
  const background = priority === 'background'
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (capture: FfmpegCapture) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeFfmpeg--
      wakeNextWaiter()
      resolve(capture)
    }
    const launch = () => {
      // Shutdown: reject with the cancellation sentinel rather than a
      // failure-shaped capture (an empty `-encoders` list would be cached).
      if (launchSuspended) { reject(new FfmpegCancelledError()); return }
      if (!canHoldSlot(background)) {
        if (!queueWaiter(launch, background)) reject(new FfmpegQueueFullError())
        return
      }
      if (!ffmpegPath) {
        resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false })
        return
      }
      activeFfmpeg++
      let stdout = ''
      let stderr = ''
      const proc = spawn(ffmpegPath, toExternalArgs(['-hide_banner', ...backgroundThreadArgs(background), ...args]), { windowsHide: true })
      trackFfmpegProcess(proc)
      timer = setTimeout(() => {
        try { proc.kill() } catch { /* already gone */ }
        finish({ stdout, stderr, exitCode: null, timedOut: true })
      }, timeoutMs)
      proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      proc.on('close', code => finish({ stdout, stderr, exitCode: code, timedOut: false }))
      proc.on('error', (err: Error) => { noteSpawnFailure(err); finish({ stdout, stderr, exitCode: null, timedOut: false }) })
    }
    launch()
  })
}

// --- Container metadata probing ---
// `ffmpeg -i` prints the input's metadata (duration, EXIF make/model) to
// stderr and exits non-zero because no output file is given. Shares the
// ffmpeg process pool with thumbnail generation.
export interface ProbeStreamInfo {
  /** Absolute stream index in the container (`#0:<index>`). */
  index: number
  codec: string
  language?: string
  /** ffmpeg marks the container's default disposition with `(default)`. */
  default: boolean
}
export interface ProbeAudioStream extends ProbeStreamInfo {
  /** Channel count parsed from the stream line (2 = stereo, 6 = 5.1...). */
  channels?: number
}
export interface ProbeSubtitleStream extends ProbeStreamInfo {
  /** Ordinal among ALL subtitle streams — what `-map 0:s:<ordinal>` wants. */
  ordinal: number
}

export interface ProbeInfo {
  /** First video stream's codec name (h264, vp6f, mpeg4...). */
  codec?: string
  /** First video stream's pixel dimensions, when the stream reports them. */
  width?: number
  height?: number
  /** Pixel format of the first video stream (yuv420p, yuv420p10le...). */
  pixFmt?: string
  /** Color transfer of the first video stream (smpte2084 / arib-std-b67 = HDR). */
  colorTransfer?: string
  /** First audio stream's codec name (aac, mp3, eac3...); absent when silent. */
  audioCodec?: string
  duration?: number
  device?: string
  /** Every audio stream, in container order (index = `-map 0:a:<n>` ordinal). */
  audioStreams?: ProbeAudioStream[]
  /** Text subtitle streams only — bitmap formats (PGS, DVD, DVB) cannot become WebVTT. */
  subtitleStreams?: ProbeSubtitleStream[]
}

const probeJobs = new Map<string, Promise<ProbeInfo>>()

// Subtitle codecs the WebVTT conversion can actually carry. Bitmap formats
// (hdmv_pgs_subtitle, dvd_subtitle, dvb_subtitle, xsub) are intentionally
// absent: rendering them as text is impossible without OCR.
const TEXT_SUBTITLE_CODECS = new Set([
  'subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'microdvd',
  'subviewer', 'subviewer1', 'jacosub', 'sami', 'realtext', 'mpl2', 'pjs',
  'vplayer', 'stl', 'scc', 'aqtitle',
])

function parseChannelCount(rest: string): number | undefined {
  const explicit = /(\d+) channels/i.exec(rest)
  if (explicit) return Number(explicit[1])
  if (/\bmono\b/i.test(rest)) return 1
  if (/\bstereo\b/i.test(rest)) return 2
  if (/\b7\.1\b/.test(rest)) return 8
  if (/\b5\.1\b/.test(rest)) return 6
  return undefined
}

export function parseProbeOutput(stderr: string): ProbeInfo {
  const result: ProbeInfo = {}
  const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (durationMatch) {
    result.duration = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
  }
  // "Stream #0:0[0x1](und): Video: vp6f, yuv420p, ..." — the bare codec name
  // sits right after "Video:" before any profile parentheses.
  const codecMatch = stderr.match(/:\s*Video:\s*([a-zA-Z0-9_]+)/)
  if (codecMatch) result.codec = codecMatch[1].toLowerCase()
  // The same Video: line carries "1920x1080" between the pixel format and the
  // SAR/DAR notes; the first WxH pair is the frame size.
  const videoLine = stderr.match(/^\s*Stream.*Video:.*$/m)?.[0] ?? ''
  const dimsMatch = videoLine.match(/(\d{2,5})x(\d{2,5})/)
  if (dimsMatch) {
    result.width = Number(dimsMatch[1])
    result.height = Number(dimsMatch[2])
  }
  // The pixel format is the comma-separated token right after the profile
  // parentheses: "Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/...)".
  const pixFmtMatch = videoLine.match(/,\s*([a-z0-9_]+(?:le)?)\s*[(,]/)
  if (pixFmtMatch) result.pixFmt = pixFmtMatch[1]
  // HDR transfers mark 10-bit/HDR sources that need tone mapping for SDR playback.
  if (/smpte2084/.test(videoLine)) result.colorTransfer = 'smpte2084'
  else if (/arib-std-b67/.test(videoLine)) result.colorTransfer = 'arib-std-b67'
  // "Stream #0:1: Audio: aac (LC), 48000 Hz, ..." — bare audio codec name.
  const audioMatch = stderr.match(/:\s*Audio:\s*([a-zA-Z0-9_]+)/)
  if (audioMatch) result.audioCodec = audioMatch[1].toLowerCase()
  // Every audio/subtitle stream, for the player's track menus. The stream line
  // carries the language in parentheses and `(default)` in its disposition;
  // bitmap subtitle formats are left out because they cannot become WebVTT.
  const streamPattern = /^\s*Stream #0:(\d+)(?:\[[^\]]*\])?(?:\(([^)]*)\))?: (Video|Audio|Subtitle): ([a-zA-Z0-9_]+)(.*)$/
  let subtitleOrdinal = 0
  // ffmpeg's stderr uses CRLF on Windows; split on either ending (a lone `\n`
  // would leave a trailing `\r` that the line-anchored pattern cannot match).
  for (const line of stderr.split(/\r?\n/)) {
    const match = streamPattern.exec(line)
    if (!match) continue
    const index = Number(match[1])
    const language = match[2] && match[2] !== 'und' ? match[2] : undefined
    const kind = match[3]
    const codec = match[4].toLowerCase()
    const isDefault = /\(default\)/.test(line)
    if (kind === 'Audio') {
      ;(result.audioStreams ??= []).push({
        index, codec, language, default: isDefault,
        channels: parseChannelCount(match[5]),
      })
    } else if (kind === 'Subtitle') {
      // The ordinal must count bitmap subtitles too: `-map 0:s:<n>` indexes
      // all subtitle streams, not just the convertible ones.
      const ordinal = subtitleOrdinal++
      if (!TEXT_SUBTITLE_CODECS.has(codec)) continue
      ;(result.subtitleStreams ??= []).push({ index, ordinal, codec, language, default: isDefault })
    }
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

// The timeout answer, distinguishable by identity in probeVideoInfoCached: a
// probe that *timed out* (slow network share, healthy file) must not be
// recorded like a corrupt file — it gets a short TTL and a real retry.
const PROBE_TIMEOUT_INFO: ProbeInfo = {}
// The same idea for a probe that never ran at all: spawn failures (antivirus
// briefly locking ffmpeg.exe, EMFILE/EBUSY, a binary being upgraded) and a
// missing ffmpeg path are events about the *machine*, not about the file.
// Recording them as a day-long CORRUPT badge would stamp every healthy video
// probed during such a window as undecodable and stop retrying for 24h.
const PROBE_SPAWN_ERROR_INFO: ProbeInfo = {}

function probeVideoInfo(videoPath: string, priority: FfmpegPriority = 'foreground'): Promise<ProbeInfo> {
  const background = priority === 'background'
  return new Promise((resolve, reject) => {
    let settled = false
    const launch = () => {
      // Shutdown: reject with the cancellation sentinel — resolving the
      // timeout sentinel would record a 5-minute CORRUPT badge on a healthy
      // file; the next boot probes for real.
      if (launchSuspended) { reject(new FfmpegCancelledError()); return }
      if (!canHoldSlot(background)) {
        if (!queueWaiter(launch, background)) reject(new FfmpegQueueFullError())
        return
      }
      if (!ffmpegPath) { resolve(PROBE_SPAWN_ERROR_INFO); return }
      activeFfmpeg++
      const finish = (info: ProbeInfo) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeFfmpeg--
        wakeNextWaiter()
        resolve(info)
      }
      const proc = spawn(ffmpegPath, toExternalArgs(['-hide_banner', ...backgroundThreadArgs(background), '-i', videoPath]), { windowsHide: true })
      trackFfmpegProcess(proc)
      let stderr = ''
      proc.stdout?.resume()
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      const timer = setTimeout(() => { try { proc.kill() } catch { /* already gone */ } finish(PROBE_TIMEOUT_INFO) }, 20000)
      proc.on('close', () => finish(parseProbeOutput(stderr)))
      proc.on('error', (err: Error) => { noteSpawnFailure(err); finish(PROBE_SPAWN_ERROR_INFO) })
    }
    launch()
  })
}

// --- Spawn-failure window ---
// A spawn that never ran (ENOENT, EACCES, EMFILE, EBUSY — antivirus briefly
// locking ffmpeg.exe, a binary upgrade window, descriptor exhaustion) is an
// event about the *machine*, not about the file. Whatever path records a
// decode failure while ffmpeg cannot even start gets the short TTL instead of
// the day-long corrupt badge: the file was never looked at, so the mark must
// age out quickly and let the next request retry for real. A genuinely corrupt
// file probed inside such a window gets a retry instead of a day-long badge —
// the cheap side of the trade-off.
const TRANSIENT_SPAWN_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EMFILE', 'ENFILE', 'EBUSY', 'EAGAIN', 'EINTR', 'ENOMEM', 'ETIMEDOUT'])
const SPAWN_BROKEN_WINDOW_MS = 60 * 1000
let spawnBrokenUntil = 0
function noteSpawnFailure(err: unknown): void {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === 'string' && TRANSIENT_SPAWN_CODES.has(code)) {
    spawnBrokenUntil = Date.now() + SPAWN_BROKEN_WINDOW_MS
  }
}

// --- Decode-failure cache ---
// A source ffmpeg cannot read at all (corrupt container, dead stream) fails
// every probe and every capture identically. Without remembering that, each
// card mount or hover respawns the probe/thumbnail/shot attempts forever —
// one bad file could pin the whole ffmpeg pool. Real read failures are
// remembered for a day; manual shot regeneration is the escape hatch. A
// FFmpeg *timeout* is a different animal: on a slow network share a perfectly
// healthy file can exceed the probe budget, so timeouts only get a short TTL
// (the next card browse retries for real) instead of a day-long CORRUPT badge.
// A *spawn* failure is the same kind of non-verdict: the probe never looked at
// the file, so it also only gets the short TTL.
const DECODE_FAILURE_TTL_MS = 24 * 60 * 60 * 1000
export const PROBE_TIMEOUT_TTL_MS = 5 * 60 * 1000
const decodeFailures = new Map<string, { failedAt: number; ttlMs: number }>()

function isDecodeFailureCached(videoId: string): boolean {
  const entry = decodeFailures.get(videoId)
  if (!entry) return false
  if (Date.now() - entry.failedAt > entry.ttlMs) {
    decodeFailures.delete(videoId)
    return false
  }
  return true
}

// The default TTL classifies by the spawn window: a failure recorded while
// ffmpeg cannot even start is machine-flavored (short TTL, quick retry), any
// other default-recorded failure is the day-long corrupt badge. Callers with
// an explicit verdict (timeout / spawn sentinels) pass their own TTL.
function recordDecodeFailure(videoId: string, ttlMs = spawnBrokenUntil > Date.now() ? PROBE_TIMEOUT_TTL_MS : DECODE_FAILURE_TTL_MS): void {
  const cached = decodeFailures.has(videoId)
  decodeFailures.set(videoId, { failedAt: Date.now(), ttlMs })
  if (cached) return
  // The card badge (meta.undecodable) is derived from this cache, so clients
  // must refresh to pick the new state up.
  noteVideoMetaChanged(videoId)
}

function clearDecodeFailure(videoId: string): void {
  if (decodeFailures.delete(videoId)) noteVideoMetaChanged(videoId)
}

// Test-fixture drain: resolves once no probe job is in flight (one more pass
// catches jobs enqueued while the current batch settled). A fixture closing
// the database under a live probe would otherwise have the verdict's meta
// persist land on a closed handle.
export function waitProbeJobsIdle(): Promise<void> {
  return new Promise(resolve => {
    const poll = (): void => {
      if (probeJobs.size === 0) { resolve(); return }
      Promise.allSettled([...probeJobs.values()]).then(poll)
    }
    poll()
  })
}

function probeVideoInfoCached(videoId: string, videoPath: string, priority: FfmpegPriority = 'foreground'): Promise<ProbeInfo> {
  // A remembered failure answers instantly instead of respawning the probe;
  // regeneration clears the mark before retrying for real.
  if (isDecodeFailureCached(videoId)) return Promise.resolve({})
  const pending = probeJobs.get(videoId)
  if (pending) return pending
  const job = probeVideoInfo(videoPath, priority)
  probeJobs.set(videoId, job)
  // .finally() clones the job's fate: a shutdown-cancelled probe rejects the
  // derived promise, and nobody else holds that one — without a catch it is an
  // unhandled rejection (node:test fails the whole run on it). Bookkeeping
  // only; verdict handling lives on the job.then below.
  void job.finally(() => probeJobs.delete(videoId)).catch(() => {})
  // A probe that found nothing means ffmpeg could not read the source: cache
  // that so the next thumbnail/probe request costs nothing. A real reading
  // clears any stale mark.
  void job.then(info => {
    if (info.codec || info.width || info.duration) clearDecodeFailure(videoId)
    else if (info === PROBE_TIMEOUT_INFO || info === PROBE_SPAWN_ERROR_INFO) {
      recordDecodeFailure(videoId, PROBE_TIMEOUT_TTL_MS)
    } else recordDecodeFailure(videoId, DECODE_FAILURE_TTL_MS)
  }, err => {
    // A shutdown-cancelled probe is neither a verdict nor a failure: nothing
    // recorded, nothing persisted — the next boot probes for real. A probe
    // that never launched because the pool queue was full is the same kind of
    // non-answer: the source may be perfectly healthy.
    if (!isFfmpegCancelled(err) && !isFfmpegQueueFull(err)) recordDecodeFailure(videoId)
  })
  return job
}

// Records the container's video codec once per video so the UI can annotate
// codecs browsers cannot decode (VP6/H.263...). Fire-and-forget from the
// thumbnail path; the write bumps the library version so clients pick the
// badge up on their next refresh.
// Records probed container facts — codec, pixel dimensions, duration, plus
// their resolution/orientation/duration classifications — once per video, so
// cards can badge legacy codecs and show metadata without any browser-side
// decoding. Fire-and-forget from the thumbnail and list paths; the write bumps
// the library version so clients pick the changes up on their next refresh.
function captureProbeMeta(videoId: string, videoPath: string, priority: FfmpegPriority = 'foreground'): Promise<void> {
  const existing = loadData().videoMeta[videoId]
  const known = typeof existing?.codec === 'string' && typeof existing?.width === 'number'
    && typeof existing?.duration === 'number'
  if (known) return Promise.resolve()
  return probeVideoInfoCached(videoId, videoPath, priority).then(info => {
    if (!info.codec && !info.width && !info.duration) return
    const fresh = loadData()
    const meta = { ...(fresh.videoMeta[videoId] || { ...defaultMeta }) }
    let changed = false
    if (typeof info.codec === 'string' && typeof meta.codec !== 'string') {
      meta.codec = info.codec
      changed = true
    }
    if (typeof info.width === 'number' && typeof meta.width !== 'number' && typeof info.height === 'number') {
      meta.width = info.width
      meta.height = info.height
      meta.resolution = classifyResolution(info.width, info.height) as VideoMeta['resolution']
      meta.orientation = classifyOrientation(info.width, info.height) as VideoMeta['orientation']
      changed = true
    }
    if (typeof info.duration === 'number' && info.duration > 0 && typeof meta.duration !== 'number') {
      meta.duration = info.duration
      meta.durationCategory = classifyDuration(info.duration) as VideoMeta['durationCategory']
      changed = true
    }
    if (!changed) return
    fresh.videoMeta[videoId] = meta
    persistVideoMeta(videoId)
    noteVideoMetaChanged(videoId)
  }, () => { /* probe failed; retried on a later thumbnail request */ })
}

let activeFfmpeg = 0
// Interactive requests never queue behind the background workers: background
// acquisitions (probe backfill, face pipeline, scene upgrades, the convert
// queue, cache rebuild) stop at two of the four slots, so the first browse
// right after startup always has two slots free even while every background
// driver saturates. The cost is idle-time throughput — background work never
// exceeds half the pool, but its jobs are cheap or serialized anyway.
const FFMPEG_BACKGROUND_LIMIT = FFMPEG_MAX_CONCURRENT - 2

export type FfmpegPriority = 'foreground' | 'background'
interface FfmpegWaiter { run: () => void; background: boolean }
const ffmpegWaiters: FfmpegWaiter[] = []

// Set by the shutdown sequence in index.ts, before the live children are
// killed: queued launches resolve as failures instead of spawning fresh
// ffmpeg children into a process that is closing, and every launch closure
// checks the flag at entry.
let launchSuspended = false

export function suspendFfmpegLaunch(): void {
  launchSuspended = true
}

// Shutdown drain: wait (bounded) for the live children to settle after the
// kill, so their close callbacks — pool releases and the last in-flight
// writes — land while the database is still open.
export function drainFfmpeg(deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs
  return new Promise(resolve => {
    const poll = () => {
      if (activeFfmpeg === 0 || Date.now() >= deadline) { resolve(); return }
      const timer = setTimeout(poll, 100)
      timer.unref?.()
    }
    poll()
  })
}

const canHoldSlot = (background: boolean): boolean =>
  activeFfmpeg < (background ? FFMPEG_BACKGROUND_LIMIT : FFMPEG_MAX_CONCURRENT)

// Wakes the earliest waiter the freed slot may actually serve: a background
// waiter parked ahead of a foreground one stays put while the background
// budget is spent, and the foreground one jumps past it. That inversion is
// the whole yield mechanism — without it a queued probe would make playback
// wait for its slot behind 100ms of ffmpeg startup.
function wakeNextWaiter(): void {
  for (let i = 0; i < ffmpegWaiters.length; i++) {
    if (canHoldSlot(ffmpegWaiters[i].background)) {
      const [waiter] = ffmpegWaiters.splice(i, 1)
      waiter.run()
      return
    }
  }
}

// The pool handout: domain modules that drive their own long-running ffmpeg
// jobs (remux, HLS, convert) borrow a slot through these instead of touching
// the counters directly.
export function acquireFfmpegSlot(priority: FfmpegPriority = 'foreground'): boolean {
  const background = priority === 'background'
  if (!canHoldSlot(background)) return false
  activeFfmpeg++
  return true
}
export function releaseFfmpegSlot(): void {
  // Idempotent by contract: Node fires `error` *and* `close` when a spawn
  // fails, so a single job's cleanup path can reach here twice. An unguarded
  // decrement would let a few spawn failures drive the counter to zero and
  // silently lift the concurrency cap, so never let it go below the number of
  // slots actually held.
  if (activeFfmpeg <= 0) return
  activeFfmpeg--
  wakeNextWaiter()
}
export function deferFfmpegLaunch(launch: () => void, priority: FfmpegPriority = 'foreground'): void {
  ffmpegWaiters.push({ run: launch, background: priority === 'background' })
}

// Lets a test assert the pool is whole again after a job ends — by timeout,
// spawn failure or normal exit — without reaching into module internals.
export function activeFfmpegCount(): number { return activeFfmpeg }

// Health surface: how many sources are currently flagged unreadable. A large
// and growing number points at a systematic problem (offline network share,
// storage dying) rather than a handful of bad files.
export function decodeFailureCount(): number { return decodeFailures.size }

// Test hook: the TTL a mark currently carries (probe timeouts and spawn
// windows take the short TTL; real read failures the day-long one).
export function decodeFailureTtlMs(videoId: string): number | null {
  const entry = decodeFailures.get(videoId)
  return entry ? entry.ttlMs : null
}

export {
  streamFile, parseRangeHeader, THUMB_WIDTH, FFMPEG_MAX_CONCURRENT, FFMPEG_BACKGROUND_LIMIT,
  runFfmpeg, runFfmpegCollect, probeVideoInfoCached, captureProbeMeta,
  isDecodeFailureCached, recordDecodeFailure, clearDecodeFailure,
}