import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import { loadData } from '../../core/data'
import { HLS_DIR, getHlsRootDir, toExternalPath } from '../../core/paths'
import { hlsHook } from '../../core/scan'
import {
  probeVideoInfoCached,
  isFfmpegCancelled,
  isFfmpegQueueFull,
  acquireFfmpegSlot,
  releaseFfmpegSlot,
  deferFfmpegLaunch,
  trackFfmpegProcess,
} from '../../core/media'
import {
  cachedEncoders,
  planLiveLadder,
  planLadderTiers,
  probeEncoders,
  probeFilterSupport,
  hasSettledEncoderProbe,
  resolveConvertEncoder,
  SOFTWARE_LADDER_DEFAULT_RUNGS,
  SOFTWARE_LADDER_MAX_RUNGS,
  SOFTWARE_LADDER_MIN_RUNGS,
  type LiveTranscodeInput,
  type LiveLadderPlan,
} from '../../core/transcode-plan'

// Cross-module wiring (symbols moved with their owning state).
import { enforceCacheLimitQuietly } from './cache'
import { setTerminalProgress } from './remux'
// --- On-the-fly HLS transcoding ("transcode while playing") ---
// Files whose video codec no browser can decode (HEVC, WMV, MPEG-4 part 2...)
// are transcoded into an HLS EVENT playlist — H.264/AAC in short MPEG-TS
// segments — that grows while ffmpeg works: playback starts as soon as the
// first segments exist and keeps pulling segments behind the transcode
// frontier. When the source ends, ffmpeg appends #EXT-X-ENDLIST and the
// directory stays on disk as a VOD cache, so every later play is plain VOD
// with the whole timeline seekable. A run nobody watches (no manifest,
// segment or status request for a while) is killed and its partial output
// discarded — an unfinished EVENT playlist can never complete, so keeping it
// would only waste disk. Segment names carry a per-run token so stale browser
// caches from an abandoned run can never be mixed into a later one.
export const HLS_SEGMENT_SECONDS = 4
export let hlsIdleMs = 90_000
// A job started ahead of any viewer ("提前预转") only proves its worth if the
// encoder gets long enough to finish (or at least to fill the first
// segments), so it survives a longer stretch without traffic than a job
// somebody is watching. A live request takes it over and puts it back on the
// normal watch clock.
export let hlsPrewarmIdleMs = 10 * 60_000
// Concurrent live transcodes are capped separately from the global ffmpeg
// pool: HLS jobs run for the whole video, so two dedicated slots keep several
// viewers served while thumbnails, probes and the convert queue keep their
// share of the pool. Requests beyond the cap first evict jobs nobody has
// been watching for a while, then answer 503.
export const HLS_MAX_CONCURRENT = 2
// One ladder job is three encoders. Two jobs' worth of hardware sessions is
// fine; six simultaneous libx264 transcodes fall behind realtime, so a
// software-only server gets a single slot instead of stacking them.
export const HLS_SOFTWARE_MAX_CONCURRENT = 1
export const HLS_EVICT_IDLE_MS = 30_000

// The cap follows the encoder that will actually run: an explicit libx264
// preference or a probe that found no hardware encoder means one ladder at a
// time. Before the probe settles the default cap applies; the plan is built
// (and may fall back) inside the job anyway.
export function hlsMaxConcurrent(): number {
  if (!hasSettledEncoderProbe()) return HLS_MAX_CONCURRENT
  const configured = loadData().convertEncoder ?? 'auto'
  if (configured === 'libx264') return HLS_SOFTWARE_MAX_CONCURRENT
  return cachedEncoders().some(encoder => encoder !== 'libx264')
    ? HLS_MAX_CONCURRENT
    : HLS_SOFTWARE_MAX_CONCURRENT
}

// How many quality rungs a software (libx264) live transcode may encode.
// One rung is one realtime encode, so this is the CPU bill of a NAS-sized
// machine: the default is a single rung, and the setting lets a user with
// CPU to spare buy adaptive bitrate back.
export function softwareLadderBudget(): number {
  const configured = Math.floor(loadData().convertSoftwareRungs ?? SOFTWARE_LADDER_DEFAULT_RUNGS)
  return Math.min(Math.max(configured, SOFTWARE_LADDER_MIN_RUNGS), SOFTWARE_LADDER_MAX_RUNGS)
}

// --- HLS route parameters ---
// A ladder directory holds one variant directory per encoded video tier (v0 is
// the highest) followed by one per audio rendition. ffmpeg numbers outputs in
// `-var_stream_map` order, so a single-rung source publishes audio at v1 and a
// two-rung one at v2; the indices are read from the master playlist rather than
// assumed, and every one of them is addressable here. Older caches also had an
// audio-only rendition at v3 (the old HLS_MAX_VARIANTS), which stays reachable
// so a page loaded before the upgrade can finish its session.
export type HlsQuality = '1080' | '720' | '480'
export const HLS_MAX_VARIANTS = 16
export const HLS_MAX_AUDIO_TRACKS = 6
// ffmpeg caps the ladder at 4 video outputs and the source at 6 audio tracks,
// so 16 slots is already generous; the route accepts 0–15 to keep old
// playlists working.
export function parseHlsVariant(raw: unknown): number | null {
  const match = /^v(\d{1,2})$/.exec(String(raw))
  if (!match) return null
  const index = Number(match[1])
  return index >= 0 && index < HLS_MAX_VARIANTS ? index : null
}
// One job per video now: every audio rendition is encoded by the same run, so
// the audio ordinal is no longer part of the identity. It is still accepted on
// the query string (`?a=N`) so a page loaded before the upgrade keeps working.
export function parseHlsAudio(raw: unknown): number {
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 && value <= 15 ? value : 0
}
export const hlsJobKey = (videoId: string) => `${videoId}:ladder`

export interface HlsProgress { percent: number; speed: number | null; running: boolean; done?: boolean; error?: string; degraded?: boolean }
export const hlsProgress = new Map<string, HlsProgress>()

export interface HlsJob {
  videoId: string
  /** Audio renditions this run encodes (one per source audio stream). */
  audioTracks: number
  /** Per-rendition ISO 639 codes (absent/empty when the source carries none). */
  audioLanguages: string[]
  runId: string
  dir: string
  proc: ReturnType<typeof spawn> | null
  launched: boolean
  settled: boolean
  abortReason: string | null
  lastActivity: number
  idleTimer: NodeJS.Timeout | null
  // True once the hardware encoder failed at runtime and the job was relaunched
  // with libx264. Guards against an infinite retry loop if software also fails.
  softwareFallback: boolean
  // The most recent failure's stderr tail — preserved across the software
  // fallback so a final error message can name both attempts.
  lastErrorTail: string
  // True while nobody watches: the job was started ahead of time (prewarm)
  // and is kept alive by the longer prewarm budget instead of the watch
  // clock. The first viewer flips it back.
  prewarm: boolean
  // Manifest requests currently waiting for the first segment. One of them
  // navigating away must not abandon a job another client is still waiting on.
  manifestWaiters: number
}
export const hlsJobs = new Map<string, HlsJob>()

// Discovered audio-stream count per video, filled by the probe that starts a
// ladder and dropped on invalidation. The fingerprint records it on disk, so a
// cached ladder can be validated after a restart without probing.
export const hlsAudioTrackCounts = new Map<string, number>()

// A source whose live transcode died inside ffmpeg (corrupt container, dead
// stream) fails identically on every immediate retry — and every retry is a
// full transcode attempt that the fallback panel button and hls.js manifest
// retries will happily trigger again. Cool the video+tier down instead.
// Abandonments (idle, eviction, shutdown) carry an abortReason and never land
// in the cooldown; a later success clears it.
export const HLS_FAILURE_COOLDOWN_MS = 10 * 60 * 1000
export const hlsFailureCooldowns = new Map<string, { at: number; error: string }>()

export function activeHlsFailureCooldown(key: string): { at: number; error: string } | null {
  const entry = hlsFailureCooldowns.get(key)
  if (!entry) return null
  if (Date.now() - entry.at > HLS_FAILURE_COOLDOWN_MS) {
    hlsFailureCooldowns.delete(key)
    return null
  }
  return entry
}

export function hlsMasterPath(videoId: string): string {
  return path.join(getHlsRootDir(videoId), 'master.m3u8')
}

export function hlsVariantPlaylistPath(videoId: string, index: number): string {
  return path.join(getHlsRootDir(videoId), `v${index}`, 'index.m3u8')
}

// A completed ladder is a self-contained VOD: ffmpeg writes #EXT-X-ENDLIST to
// every variant playlist once the whole source has been converted, so the
// highest tier is representative.
export function hlsLadderCompleted(videoId: string): boolean {
  try {
    return fs.readFileSync(hlsVariantPlaylistPath(videoId, 0), 'utf8').includes('#EXT-X-ENDLIST')
  } catch {
    return false
  }
}

// A completed ladder is self-describing but not self-validating: the cache key
// is the videoId and videoId is a hash of the path, so replacing a file in
// place keeps the id. The stamp written next to the ladder records what the
// bytes were and which settings produced them; a mismatch means the cached VOD
// describes a different video and must never be served.
//
// v4 added the content sample. A v3 stamp held size and mtime and nothing
// else about the bytes, and both survive a copy that keeps timestamps or a
// `touch -r` — so a same-size replacement kept being served as the old
// transcode. v3 ladders are invalid by version alone and are rebuilt on
// their next play, once.
export const HLS_CACHE_VERSION = 4
export const HLS_FINGERPRINT_FILE = 'source.json'
// How much of each end of the source file is hashed into the stamp.
export const HLS_SAMPLE_BYTES = 64 * 1024
// Bump whenever the rung policy changes: old ladders then fail the fingerprint
// check and are rebuilt instead of serving a layout the player no longer expects.
// v2 ("one run per audio track") ladders are invalid by version alone.
export const HLS_LADDER_POLICY = 'shared-audio-v1'

export interface HlsSourceFingerprint {
  version: number
  size: number
  mtimeMs: number
  // SHA-256 of the file's first and last HLS_SAMPLE_BYTES (of the whole file
  // when it is shorter). The one field that tells two different files apart.
  sample: string
  encoder: string
  quality: number
  // How many rungs a software transcode encoded. The ladder's shape is part of
  // the cache identity: a ladder built with one rung must not be served to a
  // player that expects three (and the other way round).
  softwareRungs: number
  // How many audio renditions the run encoded. The master playlist names one
  // per stream, so a source whose audio streams changed must rebuild too.
  audioTracks: number
  ladder: string
}

// Size and mtime are a file's label, not its identity: every copy tool worth
// using carries the timestamps along (robocopy, rsync -t, cp -p), and
// `touch -r` sets them by hand. A replacement can therefore keep both while
// the bytes differ. The two ends of the file are where a container keeps what
// separates two encodes of one source — headers, codec parameters, the index
// — and reading them costs two short reads, where hashing a multi-gigabyte
// file on every play request would not be affordable. What this cannot see is
// a change confined to the middle of the file, which no re-encode produces.
export function hlsSourceSample(srcPath: string, size: number): string | null {
  let fd: number
  try {
    fd = fs.openSync(srcPath, 'r')
  } catch {
    return null
  }
  try {
    const span = Math.min(size, HLS_SAMPLE_BYTES)
    const hash = crypto.createHash('sha256')
    const read = (position: number, length: number): boolean => {
      const chunk = Buffer.alloc(length)
      if (fs.readSync(fd, chunk, 0, length, position) !== length) return false
      hash.update(chunk)
      return true
    }
    // A file no longer than two spans is hashed whole; anything larger is
    // read head first, then tail.
    if (size <= span * 2) return read(0, size) ? hash.digest('hex') : null
    return read(0, span) && read(size - span, span) ? hash.digest('hex') : null
  } catch {
    return null
  } finally {
    try { fs.closeSync(fd) } catch { /* nothing left to close */ }
  }
}

export function expectedHlsFingerprint(srcPath: string, audioTracks: number): HlsSourceFingerprint | null {
  try {
    const stat = fs.statSync(srcPath)
    const sample = hlsSourceSample(srcPath, stat.size)
    // Bytes that cannot be read are no identity: no stamp at all rather than
    // one that would vouch for a file nobody can tell apart from another.
    if (sample === null) return null
    const data = loadData()
    return {
      version: HLS_CACHE_VERSION,
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      sample,
      encoder: data.convertEncoder ?? 'auto',
      quality: data.convertQuality ?? 19,
      softwareRungs: data.convertSoftwareRungs ?? SOFTWARE_LADDER_DEFAULT_RUNGS,
      audioTracks: Math.min(Math.max(audioTracks, 0), HLS_MAX_AUDIO_TRACKS),
      ladder: HLS_LADDER_POLICY,
    }
  } catch {
    return null
  }
}

export function readHlsFingerprint(dir: string): HlsSourceFingerprint | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, HLS_FINGERPRINT_FILE), 'utf8')) as Partial<HlsSourceFingerprint>
    if (parsed.version !== HLS_CACHE_VERSION
      || typeof parsed.size !== 'number' || typeof parsed.mtimeMs !== 'number'
      || typeof parsed.sample !== 'string'
      || typeof parsed.encoder !== 'string' || typeof parsed.quality !== 'number'
      || typeof parsed.softwareRungs !== 'number' || typeof parsed.audioTracks !== 'number'
      || typeof parsed.ladder !== 'string') return null
    return parsed as HlsSourceFingerprint
  } catch {
    return null
  }
}

export function sameFingerprint(actual: HlsSourceFingerprint | null, expected: HlsSourceFingerprint | null): boolean {
  if (!actual || !expected) return false
  return actual.version === expected.version
    && actual.size === expected.size
    && actual.mtimeMs === expected.mtimeMs
    && actual.sample === expected.sample
    && actual.encoder === expected.encoder
    && actual.quality === expected.quality
    && actual.softwareRungs === expected.softwareRungs
    && actual.audioTracks === expected.audioTracks
    && actual.ladder === expected.ladder
}

// True when the ladder directory (finished or still running) belongs to the
// source file and settings as they are right now. The audio-track count is part
// of the stamp, so validation reads it from the stamp when the in-memory probe
// result is gone: after a restart, assuming "one track" made every multi-audio
// ladder look stale and wiped it on the first request after every boot.
export function hlsFingerprintStillValid(videoId: string, srcPath: string): boolean {
  const actual = readHlsFingerprint(getHlsRootDir(videoId))
  const audioTracks = hlsAudioTrackCounts.get(videoId) ?? actual?.audioTracks ?? 1
  return sameFingerprint(actual, expectedHlsFingerprint(srcPath, audioTracks))
}

export function writeHlsFingerprint(dir: string, srcPath: string, audioTracks: number): void {
  const fingerprint = expectedHlsFingerprint(srcPath, audioTracks)
  if (!fingerprint) return
  try { fs.writeFileSync(path.join(dir, HLS_FINGERPRINT_FILE), JSON.stringify(fingerprint)) } catch { /* best effort */ }
}

export function touchHlsActivity(videoId: string): void {
  const job = hlsJobs.get(hlsJobKey(videoId))
  if (job) job.lastActivity = Date.now()
}

// Wipes the only state a finished-but-never-completed run can leave: a
// directory whose EVENT playlists have no ENDLIST. Called before a fresh
// transcode starts and once at server startup.
export function removeUnfinishedHlsDir(videoId: string): void {
  try { fs.rmSync(getHlsRootDir(videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  hlsProgress.delete(hlsJobKey(videoId))
}

export function settleHlsJob(job: HlsJob, ok: boolean, error?: string): void {
  if (job.settled) return
  job.settled = true
  if (job.idleTimer) { clearInterval(job.idleTimer); job.idleTimer = null }
  const key = hlsJobKey(job.videoId)
  if (hlsJobs.get(key) === job) hlsJobs.delete(key)
  const degradedFlag = job.softwareFallback ? { degraded: true } : {}
  if (ok && hlsLadderCompleted(job.videoId)) {
    // A successful run is self-describing (the playlists carry ENDLIST), so
    // the progress entry may expire; the poll falls back to the ladder.
    setTerminalProgress(hlsProgress, key, { percent: 100, speed: null, running: false, done: true, ...degradedFlag })
    hlsFailureCooldowns.delete(key)
    enforceCacheLimitQuietly()
  } else {
    removeUnfinishedHlsDir(job.videoId)
    setTerminalProgress(hlsProgress, key, { percent: 0, speed: null, running: false, error: error ?? 'Transcoding failed', ...degradedFlag })
    if (!job.abortReason) {
      const failure = { at: Date.now(), error: error ?? 'Transcoding failed' }
      setTerminalProgress(hlsFailureCooldowns, key, failure, HLS_FAILURE_COOLDOWN_MS)
    }
  }
}

export function abandonHlsJob(job: HlsJob, reason: string): void {
  if (job.settled) return
  job.abortReason = reason
  try { job.proc?.kill() } catch { /* already gone */ }
  // When no process was ever spawned (still waiting for a pool slot) nobody
  // else settles the job; with one, the close handler carries the reason.
  if (!job.launched) settleHlsJob(job, false, reason)
}

export function startHlsTranscode(
  videoId: string,
  srcPath: string,
  durationSeconds: number | undefined,
  options: { prewarm?: boolean } = {},
): HlsJob {
  const key = hlsJobKey(videoId)
  const existing = hlsJobs.get(key)
  if (existing) return existing
  const dir = getHlsRootDir(videoId)
  fs.mkdirSync(dir, { recursive: true })
  // ffmpeg never creates the output subdirectories itself. Create every video
  // variant directory the ladder can produce and every rendition slot the route
  // can address (the audio outputs follow the video ones in ffmpeg's numbering,
  // and a stale direct request may still name an older slot).
  for (let index = 0; index < HLS_MAX_VARIANTS; index += 1) {
    fs.mkdirSync(path.join(dir, `v${index}`), { recursive: true })
  }
  const job: HlsJob = {
    videoId, audioTracks: 1, audioLanguages: [], runId: Date.now().toString(36), dir,
    proc: null, launched: false, settled: false, abortReason: null,
    lastActivity: Date.now(), idleTimer: null,
    softwareFallback: false, lastErrorTail: '', manifestWaiters: 0,
    prewarm: options.prewarm === true,
  }
  hlsJobs.set(key, job)
  hlsProgress.set(key, { percent: 0, speed: null, running: true })

  // The plan resolves asynchronously (encoder probe + container probe), then
  // the launch runs exactly as before on the prebuilt pieces. A live transcode
  // uses the same encoder/quality settings as the convert queue — on QSV/NVENC
  // machines that alone turns a stuttering software pipeline into realtime.
  //
  // `planInput` is the *probe-time* input, kept so a runtime failure on a
  // hardware encoder can be re-planned with libx264 without re-probing.
  let plan: LiveLadderPlan | null = null
  let planInput: LiveTranscodeInput | null = null
  // Probe-time source dimensions decide which rungs are worth encoding; the
  // software fallback below re-uses them to build its shorter ladder.
  let sourceSize: { width?: number; height?: number } = {}

  const launch = () => {
    if (job.settled) return // abandoned while queued
    if (!plan) {
      void (async () => {
        const [filters, info] = await Promise.all([
          probeFilterSupport(),
          probeVideoInfoCached(videoId, srcPath),
        ])
        if (job.settled) return
        // A settled probe result (in memory, or seeded from the persisted
        // file) applies immediately. When nothing is settled yet, do NOT wait
        // in line: a GPU-less cold start burns the whole 30s first-segment
        // window on probing alone, and the player 503s before ffmpeg even
        // launches. Start with libx264 (an empty list falls back through
        // resolveConvertEncoder) and probe in the background so the next play
        // picks hardware acceleration up.
        const availableEncoders = hasSettledEncoderProbe() ? cachedEncoders() : []
        if (!hasSettledEncoderProbe()) void probeEncoders().catch(() => { /* next play re-probes */ })
        // Count every audio stream the source carries: the ladder encodes one
        // rendition per stream in this single run, so switching audio later
        // costs a playlist switch and no video encode at all. A probe with no
        // usable reading keeps the single-track assumption (a timeout must not
        // silently drop an alternate language), and the fingerprint records
        // the same number, so a later play with a real reading rebuilds.
        const probedTracks = info.codec || info.duration
          ? (info.audioStreams?.length ?? 0)
          : 1
        const audioTracks = Math.min(Math.max(probedTracks, 0), HLS_MAX_AUDIO_TRACKS)
        job.audioTracks = audioTracks
        job.audioLanguages = (info.audioStreams ?? [])
          .slice(0, audioTracks)
          .map(stream => /^[a-z]{2,3}$/i.test(stream.language ?? '') ? stream.language!.toLowerCase() : '')
        hlsAudioTrackCounts.set(videoId, audioTracks)
        // Stamp the source before any segment exists: a later request can then
        // tell this run (or the finished VOD it becomes) apart from a replaced
        // file. Writing it here (not before the probe) means the audio count is
        // part of the stamp.
        writeHlsFingerprint(dir, srcPath, audioTracks)
        const data = loadData()
        planInput = {
          encoder: data.convertEncoder ?? 'auto',
          availableEncoders,
          quality: data.convertQuality ?? 19,
          pixFmt: info.pixFmt,
          colorTransfer: info.colorTransfer,
          audioCodec: info.audioCodec,
          filters,
        }
        sourceSize = { width: info.width, height: info.height }
        const software = resolveConvertEncoder(planInput.encoder, availableEncoders) === 'libx264'
        plan = planLiveLadder(planInput, planLadderTiers(sourceSize, { software, maxRungs: softwareLadderBudget() }))
        launch()
      })().catch(err => {
        // Whatever the planning stage dies of, the job never spawns — settle
        // it here instead of leaving a phantom "running" entry that pins the
        // key: every later play would 503 until the directory is cleaned by
        // hand. A shutdown cancel just abandons; a genuine crash also lands
        // in the failure cooldown so retry storms cannot re-plan forever.
        if (isFfmpegCancelled(err)) {
          abandonHlsJob(job, 'Server is shutting down')
          return
        }
        if (isFfmpegQueueFull(err)) {
          // The filter probe could not run because the pool is momentarily
          // full. Refusing is the honest answer: a fabricated "no zscale /
          // tonemap" plan would silently wash out an HDR source and cache that
          // rendition as a finished VOD. Abandoning (not failing) skips the
          // multi-minute cooldown, so the next play retries for real.
          abandonHlsJob(job, 'The transcoder is busy — try again in a moment')
          return
        }
        console.error('[hls] transcode plan failed:', err)
        settleHlsJob(job, false, err instanceof Error ? err.message : String(err))
      })
      return
    }
    launchWithPlan(plan)
  }

  // Rotates the run id for the software-fallback retry. The failed attempt's
  // segments and playlist are deliberately NOT deleted: the client that asked
  // for this stream may already be fetching them, and removing the files out
  // from under hls.js turns a recoverable restart into 404s mid-playback. The
  // new run writes under a fresh prefix and rewrites index.m3u8; whatever the
  // old attempt left behind is unreferenced and is removed with the directory
  // when the job settles or is abandoned.
  const rotateAttemptId = () => {
    job.runId = Date.now().toString(36) + 's'
  }

  const launchWithPlan = (activePlan: LiveLadderPlan) => {
    if (job.settled) return
    if (!ffmpegPath) { settleHlsJob(job, false, 'ffmpeg is unavailable'); return }
    if (!acquireFfmpegSlot()) { deferFfmpegLaunch(() => launchWithPlan(activePlan)); return }
    job.launched = true
    let released = false
    const releasePool = () => {
      if (released) return
      released = true
      releaseFfmpegSlot()
    }
    // Every variant maps the same decoded source stream, and ffmpeg splits it
    // internally, so the ladder costs one decode and N encodes. Variants carry
    // video only: audio lives in the separate renditions below, so the same
    // segment bytes are shared by every audio track — switching audio is a
    // playlist switch, never a re-encode.
    const variantArgs = activePlan.variants.flatMap((variant, index) => [
      // Capital -map 0:V:0 for the same reason as the remux path: embedded
      // cover art is a real "Video: mjpeg (attached pic)" stream, and a file
      // that puts it first would get its poster transcoded instead.
      '-map', '0:V:0',
      ...variant.videoArgs,
      `-filter:v:${index}`, variant.filterChain,
    ])
    // One audio rendition per source stream, written after the video tiers.
    // MPEG-TS carries AAC and MP3; a single MP3 track is copied bit-exact (the
    // old behaviour), everything else — and every multi-track source, where one
    // incompatible codec would force a re-encode anyway — becomes AAC stereo.
    const copyAudio = job.audioTracks === 1 && activePlan.audioArgs.includes('copy')
    const audioArgs = job.audioTracks > 0
      ? Array.from({ length: job.audioTracks }, (_unused, track) => {
          if (copyAudio) return ['-map', `0:a:${track}`, `-c:a:${track}`, 'copy']
          return [
            '-map', `0:a:${track}`,
            `-c:a:${track}`, 'aac', `-b:a:${track}`, '128k', `-ac:a:${track}`, '2',
          ]
        }).flat()
      : []
    // The default tag names the first rendition so a native HLS player (Safari,
    // a TV) starts with the original language rather than its own preference.
    // The source's language metadata travels into the master's EXT-X-MEDIA
    // entries, which is what the player's audio menu labels itself from.
    const streamMap = [
      ...activePlan.variants.map((_, index) => `v:${index}`),
      ...Array.from({ length: job.audioTracks }, (_unused, track) => {
        const language = job.audioLanguages[track]
        return `a:${track},agroup:aud${track === 0 ? ',default:yes' : ''}${language ? `,language:${language}` : ''}`
      }),
    ].join(' ')
    const proc = spawn(ffmpegPath, [
      '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
      ...activePlan.inputColorArgs,
      '-i', toExternalPath(srcPath),
      ...variantArgs,
      ...audioArgs,
      // -sn is a hard constraint, not a preference: MPEG-TS carries only
      // bitmap subtitles (DVB), so text tracks (SRT/ASS) cannot ride along.
      // Both sidecar and embedded text subtitles reach the player as external
      // WebVTT <track>s instead (see /api/videos/:id/subtitles/*.vtt).
      '-sn', '-dn',
      '-force_key_frames', `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
      '-f', 'hls',
      '-hls_time', String(HLS_SEGMENT_SECONDS),
      '-hls_list_size', '0',
      '-hls_playlist_type', 'event',
      '-hls_segment_type', 'mpegts',
      '-hls_flags', 'independent_segments+temp_file',
      // %v is the output index ffmpeg assigns in stream-map order: the video
      // tiers take v0…v{variantCount-1} and the audio renditions follow them.
      // The master playlist points at exactly those directories, so a viewer
      // reads the rendition index from the playlist instead of assuming one.
      // Every rendition shares the same segment timeline.
      '-var_stream_map', streamMap,
      '-master_pl_name', 'master.m3u8',
      '-hls_segment_filename', toExternalPath(path.join(dir, 'v%v', `seg${job.runId}_%05d.ts`)),
      '-start_number', '0',
      toExternalPath(path.join(dir, 'v%v', 'index.m3u8')),
    ], { windowsHide: true })
    trackFfmpegProcess(proc)
    job.proc = proc
    if (job.idleTimer) clearInterval(job.idleTimer)
    job.idleTimer = setInterval(() => {
      // A prewarmed job nobody joined yet lives on its own, longer budget: it
      // has to get far enough to be worth the wait. As soon as a viewer shows
      // up the normal watch clock applies again.
      const budget = job.prewarm ? hlsPrewarmIdleMs : hlsIdleMs
      if (Date.now() - job.lastActivity > budget) {
        console.log('[hls] abandoning idle transcode:', videoId)
        abandonHlsJob(job, 'Live transcoding stopped because nobody was watching')
      }
      // The tick scales with the idle window so tests can shrink both.
    }, Math.max(250, Math.min(15_000, hlsIdleMs / 3)))
    let buffer = ''
    let stderrTail = ''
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
        hlsProgress.set(key, {
          percent, speed: speedMatch ? Number(speedMatch[1]) : null, running: true,
          ...(job.softwareFallback ? { degraded: true } : {}),
        })
      }
    })
    proc.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000)
    })
    proc.on('close', code => {
      releasePool()
      if (job.settled) return // abandoned — cleanup already ran
      if (code === 0) {
        settleHlsJob(job, true)
        return
      }
      const tail = stderrTail.split('\n').filter(Boolean).slice(-3).join(' | ')
      // Runtime fallback: a hardware encoder that passed probing can still
      // fail on real input (driver mismatch, minimum-size limits, pix_fmt
      // quirks). Re-plan with libx264 and try once more before giving up.
      // Abandonments (idle / eviction / shutdown) carry abortReason and must
      // NOT trigger a retry — the user already walked away.
      if (!job.abortReason && !job.softwareFallback && activePlan.encoder !== 'libx264' && planInput) {
        job.softwareFallback = true
        job.lastErrorTail = tail
        console.warn(`[hls] ${activePlan.encoder} failed (code ${code}); retrying ${videoId} with libx264`)
        rotateAttemptId()
        const softwarePlan = planLiveLadder(
          { ...planInput, encoder: 'libx264', availableEncoders: [] },
          planLadderTiers(sourceSize, { software: true, maxRungs: softwareLadderBudget() }),
        )
        hlsProgress.set(key, { percent: 0, speed: null, running: true, degraded: true })
        launchWithPlan(softwarePlan)
        return
      }
      // Surface a readable complaint; the original ffmpeg tail stays in the
      // details so a developer can still diagnose the underlying cause.
      const hwNote = job.softwareFallback && job.lastErrorTail
        ? `Hardware encoder also failed earlier (${job.lastErrorTail}); software fallback did not recover. `
        : ''
      settleHlsJob(job, false, job.abortReason ?? `${hwNote}ffmpeg exited with code ${code}${tail ? `: ${tail}` : ''}`)
    })
    proc.on('error', err => {
      console.error('[hls spawn error]', err.message)
      releasePool()
      if (!job.settled) settleHlsJob(job, false, job.abortReason ?? err.message)
    })
  }
  launch()
  return job
}


// The startup sweep and shutdown kill live here because the HLS state they
// touch is module-private; the entry point calls them at the same spots the
// single-file version did.
// One ladder directory per video: `<id>`. Alternate-audio directories
// (`<id>-a<n>`) belong to the pre-shared-audio builds, and per-tier directories
// (`<id>-p720`) to even older ones. Neither can be served any more, so the
// sweep removes them instead of leaving gigabytes of stale segments behind.
export function hlsDirTier(name: string): { videoId: string } | null {
  const match = /^(v_[a-z0-9]{1,16})(?:-a\d{1,2})?$/.exec(name)
  return match ? { videoId: match[1] } : null
}

export function cleanupStaleHlsDirs(): number {
  let wiped = 0
  try {
    for (const entry of fs.readdirSync(HLS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(HLS_DIR, entry.name)
      // A leftover per-tier directory can never be served by the ladder.
      if (/^v_[a-z0-9]{1,16}-p(?:720|480)(?:-a\d{1,2})?$/.test(entry.name)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); wiped++ } catch { /* best effort */ }
        continue
      }
      // An old per-audio directory is unreachable now that the master carries
      // every rendition: a play rebuilds the shared ladder in one run.
      if (/^v_[a-z0-9]{1,16}-a\d{1,2}$/.test(entry.name)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); wiped++ } catch { /* best effort */ }
        continue
      }
      const tier = hlsDirTier(entry.name)
      if (tier && !hlsLadderCompleted(tier.videoId)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); wiped++ } catch { /* best effort */ }
      }
    }
  } catch { /* no hls cache dir yet */ }
  return wiped
}

// Set once by the shutdown sequence in index.ts. While it is set, kills are
// recognisable as shutdowns and nothing may spawn a replacement ffmpeg child.
export let streamShuttingDown = false

export function markShutdown(): void {
  streamShuttingDown = true
}

export function killAllHlsTranscodes(): void {
  for (const job of hlsJobs.values()) {
    if (streamShuttingDown && !job.abortReason) {
      // A shutdown kill must read as an abandonment to the close handler:
      // without abortReason it would re-plan with libx264 and spawn a fresh
      // ffmpeg child into a process that is already closing.
      job.abortReason = 'Server shutting down'
    }
    if (job.idleTimer) clearInterval(job.idleTimer)
    try { job.proc?.kill() } catch { /* already gone */ }
  }
}

hlsHook.abandon = (videoId, reason) => {
  // Library moves address a video across all its quality tiers at once.
  for (const job of hlsJobs.values()) {
    if (job.videoId === videoId) abandonHlsJob(job, reason)
  }
}
hlsHook.forgetProgress = videoId => {
  for (const key of [...hlsProgress.keys()]) {
    if (key.startsWith(`${videoId}:`)) hlsProgress.delete(key)
  }
}

export function setHlsIdleMs(ms: number): void { hlsIdleMs = ms }
// The prewarm budget lives on its own clock: a head start has to survive
// longer than a watched stream before it is worth anything.
export function setHlsPrewarmIdleMs(ms: number): void { hlsPrewarmIdleMs = ms }
export function stopAllHlsJobs(): void {
  for (const job of [...hlsJobs.values()]) abandonHlsJob(job, 'Server stopped')
}
export async function waitHlsIdle(): Promise<void> {
  while (hlsJobs.size > 0) await new Promise(resolve => setTimeout(resolve, 100))
}
// Test-only seed for the concurrency-cap test (convert-cache): pins the slot
// budget with an inert live job. A real ladder encodes a small fixture in well
// under a second — shorter than a status poll on a fast runner — so the
// refusal path cannot be observed through real timing without gambling on
// encode speed. The seed is settled from birth: every lifecycle path (abandon,
// teardown, idle sweeps) ignores it, and only the registry size — which IS
// what hlsMaxConcurrent bounds — is real.
export function seedLiveHlsJobForTests(videoId: string): void {
  const key = hlsJobKey(videoId)
  hlsJobs.set(key, {
    videoId, audioTracks: 0, audioLanguages: [], runId: 'seed', dir: getHlsRootDir(videoId),
    proc: null, launched: true, settled: true, abortReason: null,
    lastActivity: Date.now(), idleTimer: null, softwareFallback: false, lastErrorTail: '',
    prewarm: false, manifestWaiters: 0,
  })
  hlsProgress.set(key, { percent: 5, speed: null, running: true })
}
export function removeHlsJobForTests(videoId: string): void {
  const key = hlsJobKey(videoId)
  hlsJobs.delete(key)
  hlsProgress.delete(key)
}
