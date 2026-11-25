import fs from 'fs'
import ffmpegPath from 'ffmpeg-static'
import { ENCODER_PROBE_FILE } from './paths'
import { runFfmpegCapture } from './media'

// ── Pure transcode decision logic ──
// Everything in this file is a *decision*: which encoder to use, how to
// build the ffmpeg arguments, how to cap resolution, whether HDR needs tone
// mapping. None of it touches job state, file paths outside the given
// inputs, or the HTTP layer — the stateful orchestration (queueing, pool
// slots, retry with a software fallback) lives in routes/stream.ts.
//
// Split out of routes/stream.ts so the HLS / convert paths can be reasoned
// about without scrolling through routing and job bookkeeping.

// 'auto' picks the first working hardware encoder and falls back to libx264;
// an explicit pick falls back the same way when the hardware disappears.
export const HW_ENCODER_CANDIDATES = [
  { id: 'h264_nvenc', label: 'NVIDIA NVENC' },
  { id: 'h264_qsv', label: 'Intel QSV' },
  { id: 'h264_amf', label: 'AMD AMF' },
  { id: 'h264_mf', label: 'Media Foundation (Windows)' },
] as const

let encoderProbe: { probedAt: number; available: string[]; probing: Promise<string[]> | null } | null = null

// Probe by really encoding three frames: an encoder listed by -encoders still
// fails at runtime without the hardware present. The single 256x256 sample is
// intentionally cheap; runtime failures on real inputs are covered by the
// libx264 fallback in the close handler rather than by a slower probe.
//
// All candidates probe at once — they are independent processes, and the old
// serial loop burned up to 4×10s while the HLS first-segment window is 30s,
// which alone caused first-play 503s on GPU-less machines. The settled result
// is also persisted: the second cold start seeds from the file and plays
// without any probing at all.
const ENCODER_PROBE_SEED_TTL_MS = 24 * 60 * 60 * 1000
const KNOWN_ENCODER_IDS = new Set<string>(HW_ENCODER_CANDIDATES.map(candidate => candidate.id))

function readPersistedProbe(): { probedAt: number; available: string[] } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(ENCODER_PROBE_FILE, 'utf8'))
    if (!parsed || typeof parsed.probedAt !== 'number' || !Array.isArray(parsed.available)) return null
    if (Date.now() - parsed.probedAt > ENCODER_PROBE_SEED_TTL_MS) return null
    if (!parsed.available.every((id: unknown) => typeof id === 'string')) return null
    // Only ids this build knows can seed the cache; anything else (a
    // hand-edited file, an older build's hardware) degrades `auto` silently
    // instead of probing for real.
    const available = parsed.available.map(String).filter((id: string) => KNOWN_ENCODER_IDS.has(id))
    if (available.length === 0) return null
    return { probedAt: parsed.probedAt, available }
  } catch { /* missing or unreadable file — probe for real */ }
  return null
}

const persistedProbe = readPersistedProbe()
if (persistedProbe) {
  encoderProbe = { probedAt: persistedProbe.probedAt, available: persistedProbe.available, probing: null }
}

// An all-fail probe (GPU driver wedge, machine under load, the 10s timeouts)
// must NOT be persisted: the seed lives for a day, so one transient empty
// result would disable hardware encoding for a day. The in-memory cache still
// remembers the empty answer for the 5-minute freshness window, and
// hasSettledEncoderProbe() below treats an empty answer as unsettled so the
// play path retries in the background until hardware shows up.
function persistProbe(available: string[]): void {
  if (available.length === 0) return
  try {
    const tmpPath = `${ENCODER_PROBE_FILE}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify({ probedAt: Date.now(), available }))
    fs.renameSync(tmpPath, ENCODER_PROBE_FILE)
  } catch { /* persistence is best-effort; the in-memory cache still works */ }
}

// Probes run at most two encodes at a time: all four at once compete with the
// first play's transcode for CPU/GPU, and the results land in the background
// anyway. The children go through the shared ffmpeg pool (as background work)
// so they queue behind — and are counted by — everything else instead of
// stacking on top of the pool's own budget.
const PROBE_CONCURRENCY = 2

export function probeEncoders(force = false): Promise<string[]> {
  if (!force && encoderProbe && Date.now() - encoderProbe.probedAt < 5 * 60_000) return Promise.resolve(encoderProbe.available)
  if (encoderProbe?.probing) return encoderProbe.probing
  const probing = (async () => {
    if (!ffmpegPath) {
      encoderProbe = { probedAt: Date.now(), available: [], probing: null }
      return []
    }
    const candidates = [...HW_ENCODER_CANDIDATES]
    const results: Array<string | null> = []
    for (let index = 0; index < candidates.length; index += PROBE_CONCURRENCY) {
      const batch = candidates.slice(index, index + PROBE_CONCURRENCY)
      results.push(...await Promise.all(batch.map(async candidate => {
        const capture = await runFfmpegCapture([
          '-f', 'lavfi', '-i', 'testsrc=duration=0.3:size=256x256:rate=10', '-frames:v', '3',
          '-c:v', candidate.id, '-f', 'null', '-',
        ], { timeoutMs: 10_000, priority: 'background' }).catch(() => null)
        return capture?.exitCode === 0 ? candidate.id as string : null
      })))
    }
    const available = results.filter((id): id is string => id !== null)
    encoderProbe = { probedAt: Date.now(), available, probing: null }
    persistProbe(available)
    return available
  })()
  encoderProbe = { probedAt: encoderProbe?.probedAt ?? 0, available: encoderProbe?.available ?? [], probing }
  return probing
}

// Last probe result without re-probing. Callers that only want "what did we
// already learn" use this instead of awaiting probeEncoders() again.
export function cachedEncoders(): string[] {
  return encoderProbe?.available ?? []
}

// True when a settled, non-empty probe result exists (in memory or seeded
// from the persisted file). First-time callers that see false should start
// with the libx264 fallback and fire a background probeEncoders() — waiting
// for the probe in line is what made cold first plays miss the first-segment
// window. An EMPTY answer deliberately reads as unsettled: the play path
// keeps re-probing in the background (bounded by the 5-minute freshness) so
// hardware that reappears is picked up instead of locked out for a day.
export function hasSettledEncoderProbe(): boolean {
  return encoderProbe !== null && !encoderProbe.probing && encoderProbe.available.length > 0
}

// The probe really encodes sample frames, which a sandboxed test against a
// fake ffmpeg binary can never do. Seeding the cache directly lets the
// spawn-failure leak tests reach the hardware-encoder fallback branch — the
// only path where a settled job used to relaunch unmanaged.
export function seedEncoderProbeForTests(available: string[]): void {
  encoderProbe = { probedAt: Date.now(), available, probing: null }
}

export function resetEncoderProbeForTests(): void {
  encoderProbe = null
}

export function resolveConvertEncoder(encoder: string, available: string[]): string {
  if (encoder === 'auto') return available[0] ?? 'libx264'
  if (encoder === 'libx264') return 'libx264'
  return available.includes(encoder) ? encoder : 'libx264'
}

// Filter availability is probed: the HDR tone-mapping chain needs zscale +
// tonemap, which not every ffmpeg build ships. Only an answer from a clean
// child exit (the complete -filters listing) is cached for the life of the
// process — a timeout answer is a TRUNCATED listing, and caching it permanently
// let one cold-start stall (slow disk, wedged child) disable HDR→SDR tone
// mapping for the whole session. Timeout and spawn-error answers are therefore
// remembered only briefly: the current play still uses whatever was parsed,
// but the next probe after the TTL retries for real.
let filterProbe: { value: { zscale: boolean; tonemap: boolean }; expiresAt: number } | null = null
let FILTER_PROBE_RETRY_TTL_MS = 30_000

// Lets a test shrink the retry window of an incomplete answer without waiting
// out the real 30s.
export function setFilterProbeRetryTtlForTests(ms: number): void {
  FILTER_PROBE_RETRY_TTL_MS = ms
}

export function probeFilterSupport(timeoutMs = 15_000): Promise<{ zscale: boolean; tonemap: boolean }> {
  if (filterProbe && Date.now() < filterProbe.expiresAt) return Promise.resolve(filterProbe.value)
  if (!ffmpegPath) return Promise.resolve({ zscale: false, tonemap: false })
  // The shared pool counts this child like any other, and its timeout is the
  // same resolution (not a hang): a child that ignores the kill still settles
  // through the capture's own deadline. The listing comes back on stdout.
  return runFfmpegCapture(['-filters'], { timeoutMs }).then(capture => {
    const listing = `${capture.stdout}\n${capture.stderr}`
    const value = { zscale: /zscale/.test(listing), tonemap: /tonemap/.test(listing) }
    // A zero exit means the full listing was seen: cache permanently. A
    // timeout answer is a TRUNCATED listing — it is used for this play but only
    // remembered briefly, so the next probe after the TTL starts over.
    const complete = !capture.timedOut && capture.exitCode === 0
    filterProbe = {
      value,
      expiresAt: complete ? Number.POSITIVE_INFINITY : Date.now() + FILTER_PROBE_RETRY_TTL_MS,
    }
    return value
  }, err => {
    // Shutdown cancellation or a full queue: there is no answer at all, and
    // guessing one is worse than failing. A fabricated "no zscale / tonemap"
    // result silently drops the HDR tone-mapping chain, produces a washed-out
    // picture, and — because the failed play still writes its VOD segments —
    // caches that rendition for every later viewer. Reject so the caller can
    // refuse the transcode (503) and retry when the pool frees up.
    throw err
  })
}

// ── Live-transcode plan ──
// Pure decision logic for the HLS path: picks the encoder (settings + probe),
// caps resolution, tone maps HDR/10-bit sources to 8-bit SDR when the build
// supports it, and copies already-compatible audio instead of re-encoding.
// Everything the spawn needs is decided here so the ffmpeg command stays a
// flat assembly of plan pieces.
export interface LiveTranscodeInput {
  encoder: string
  availableEncoders: string[]
  quality: number
  // Long-side resolution cap in pixels; defaults to the 1080p tier (1920).
  maxSize?: number
  pixFmt?: string
  colorTransfer?: string
  audioCodec?: string
  filters: { zscale: boolean; tonemap: boolean }
}

export interface LiveTranscodePlan {
  encoder: string
  inputColorArgs: string[]
  videoArgs: string[]
  filterChain: string | null
  audioArgs: string[]
}

// The two-scale chain caps the video's long side (landscape width, portrait
// height) at `maxSize` without ever upscaling (mirrors the convert queue).
// 1920 is the historical 1080p default; manual tiers pass their own cap.
export function liveScaleCap(maxSize: number): string {
  return `scale=w='trunc(min(iw,${maxSize})/2)*2':h=-2,scale=w=-2:h='trunc(min(ih,${maxSize})/2)*2'`
}
export const LIVE_SCALE_CAP = liveScaleCap(1920)
const HDR_TRANSFER_RE = /smpte2084|arib-std-b67/
// AAC and MP3 ride inside MPEG-TS and decode in every browser — anything else
// (eac3, dts, flac, pcm...) is re-encoded to AAC stereo.
const TS_COPY_AUDIO_CODECS = new Set(['aac', 'mp3'])

// HDR10 / HLG → SDR colour chain, shared by the single-tier plan and every
// ladder variant: the caller appends its own resolution cap to the prefix.
function liveColorChain(input: LiveTranscodeInput): { prefix: string[]; inputColorArgs: string[] } {
  const hdr = HDR_TRANSFER_RE.test(input.colorTransfer ?? '')
  if (!(hdr && input.filters.zscale && input.filters.tonemap)) {
    return { prefix: [], inputColorArgs: [] }
  }
  const isHlg = /arib-std-b67/.test(input.colorTransfer ?? '')
  return {
    prefix: [
      'zscale=t=linear:npl=100',
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
      'format=yuv420p',
    ],
    inputColorArgs: isHlg
      ? ['-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc']
      : ['-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc'],
  }
}

export function planLiveTranscode(input: LiveTranscodeInput): LiveTranscodePlan {
  const encoder = resolveConvertEncoder(input.encoder, input.availableEncoders)
  const videoArgs = videoEncoderArgs(encoder, input.quality)
  const chain = liveColorChain(input)
  if (chain.inputColorArgs.length > 0) {
    videoArgs.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709')
  }
  const filterChain = [...chain.prefix, liveScaleCap(input.maxSize ?? 1920)].join(',')

  const audioArgs = TS_COPY_AUDIO_CODECS.has(input.audioCodec ?? '')
    ? ['-c:a', 'copy']
    : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']

  return { encoder, inputColorArgs: chain.inputColorArgs, videoArgs, filterChain, audioArgs }
}

// Quality maps to each encoder's native rate control: CRF for x264, CQ/QP
// equivalents for the hardware blocks.
export function videoEncoderArgs(encoder: string, quality: number): string[] {
  switch (encoder) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-rc', 'vbr', '-cq', String(quality), '-b:v', '0', '-pix_fmt', 'yuv420p']
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-global_quality', String(quality), '-pix_fmt', 'nv12']
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', String(quality), '-qp_p', String(quality + 2), '-pix_fmt', 'nv12']
    case 'h264_mf':
      return ['-c:v', 'h264_mf', '-pix_fmt', 'yuv420p']
    default:
      // yuv420p must be explicit: libx264 accepts 10-bit input, which would
      // produce High10 H.264 no browser can decode.
      return ['-c:v', 'libx264', '-crf', String(quality), '-preset', 'veryfast', '-pix_fmt', 'yuv420p']
  }
}

export interface LiveLadderTier {
  // Long-side resolution cap for this variant (no upscaling).
  maxSize: number
  videoKbps: number
}

// Candidate rungs, highest first. They are caps, not promises: a source smaller
// than a rung is never upscaled, and planLadderTiers() drops rungs that would
// produce the exact same output frame as the one above them.
export const LIVE_LADDER_TIERS: LiveLadderTier[] = [
  { maxSize: 1920, videoKbps: 5000 },
  { maxSize: 1280, videoKbps: 2800 },
  { maxSize: 854, videoKbps: 1200 },
]

// Output dimensions follow liveScaleCap(): the long side is capped and the
// short side keeps the aspect ratio, both rounded down to even pixels.
function ladderOutputSize(width: number, height: number, maxSize: number): string {
  const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2)
  const longSide = Math.max(width, height)
  if (longSide <= maxSize) return `${even(width)}x${even(height)}`
  const scale = maxSize / longSide
  return `${even(width * scale)}x${even(height * scale)}`
}

// Software encoding budget. One rung is one realtime libx264 encode, so the
// number of rungs is the CPU bill of a live transcode: a low-power NAS cannot
// sustain three 1080p-class encodes at once, and even two leave the encoder
// behind real time. The default is therefore a single rung (no ABR, but a
// stream that keeps up); users with CPU to spare can trade it back through the
// transcoding settings.
export const SOFTWARE_LADDER_MIN_RUNGS = 1
export const SOFTWARE_LADDER_MAX_RUNGS = 3
export const SOFTWARE_LADDER_DEFAULT_RUNGS = 1

// Trims the fixed candidate list into the ladder this source actually needs.
// Duplicate output sizes are collapsed to the cheapest bitrate — on a 480p
// source every rung decodes to 854x480, so one 1200 kbps encode is the whole
// ladder. Software encoding (libx264) is capped by the CPU budget
// (`maxRungs`, one rung by default): a NAS CPU cannot sustain several
// realtime 1080p-class encodes even when only one viewer waits.
export function planLadderTiers(
  source: { width?: number; height?: number },
  options: { software: boolean; tiers?: LiveLadderTier[]; maxRungs?: number },
): LiveLadderTier[] {
  const tiers = options.tiers ?? LIVE_LADDER_TIERS
  const width = source.width
  const height = source.height
  const known = typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0
  const kept: Array<{ tier: LiveLadderTier; size: string }> = []
  for (const tier of tiers) {
    const size = known ? ladderOutputSize(width, height, tier.maxSize) : `cap${tier.maxSize}`
    const last = kept[kept.length - 1]
    if (last && last.size === size) {
      // Same frame, lower bitrate: keep the cheaper encode.
      last.tier = tier
      continue
    }
    kept.push({ tier, size })
  }
  const ladder = kept.map(entry => entry.tier)
  if (!options.software) return ladder
  const requested = Math.floor(options.maxRungs ?? SOFTWARE_LADDER_DEFAULT_RUNGS)
  const budget = Math.min(Math.max(requested, SOFTWARE_LADDER_MIN_RUNGS), SOFTWARE_LADDER_MAX_RUNGS)
  return ladder.slice(0, budget)
}

export interface LiveLadderPlan {
  encoder: string
  inputColorArgs: string[]
  audioArgs: string[]
  variants: Array<{ maxSize: number; videoArgs: string[]; filterChain: string }>
}

// True ABR: one ffmpeg run encodes every tier from the same decoded frames, so
// all variant playlists share segment boundaries and hls.js can switch levels
// without seeking. Explicit bitrate targets are required — the HLS muxer only
// writes STREAM-INF BANDWIDTH when it has them, and without BANDWIDTH hls.js
// has nothing to rank the levels by.
export function planLiveLadder(input: LiveTranscodeInput, tiers: LiveLadderTier[]): LiveLadderPlan {
  const encoder = resolveConvertEncoder(input.encoder, input.availableEncoders)
  const baseArgs = videoEncoderArgs(encoder, input.quality)
  const chain = liveColorChain(input)
  const variants = tiers.map((tier, index) => {
    // `-c:v:<n>` targets the n-th output video stream; the shared options
    // (CRF/CQ, preset, pix_fmt) apply to every variant of that encoder.
    const videoArgs = baseArgs.map(arg => (arg === '-c:v' ? `-c:v:${index}` : arg))
    videoArgs.push(
      `-b:v:${index}`, `${tier.videoKbps}k`,
      `-maxrate:v:${index}`, `${Math.round(tier.videoKbps * 1.07)}k`,
      `-bufsize:v:${index}`, `${Math.round(tier.videoKbps * 1.5)}k`,
    )
    if (chain.inputColorArgs.length > 0) {
      videoArgs.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709')
    }
    return {
      maxSize: tier.maxSize,
      videoArgs,
      filterChain: [...chain.prefix, liveScaleCap(tier.maxSize)].join(','),
    }
  })
  const audioArgs = TS_COPY_AUDIO_CODECS.has(input.audioCodec ?? '')
    ? ['-c:a', 'copy']
    : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']
  return { encoder, inputColorArgs: chain.inputColorArgs, audioArgs, variants }
}
