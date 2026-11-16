import fs from 'fs'
import path from 'path'
import { getSubtitleDir, toExternalPath } from './paths'
import {
  isFfmpegCancelled, isFfmpegQueueFull, runFfmpeg, probeVideoInfoCached,
  type ProbeInfo,
} from './media'

// Subtitle discovery for the player. Two sources feed the same WebVTT files:
// sidecar subtitles next to the video (movie.en.srt, movie.zh-CN.vtt...) and
// text subtitle streams embedded in the container. Conversion never happens on
// this side up front — the player asks for a track list, then the <track>
// element fetches a .vtt URL, which converts on demand and caches the result
// under data/subtitles/<videoId>/.

export type SubtitleSource = 'sidecar' | 'embedded'

export interface SubtitleTrack {
  /** Stable across requests; also the cache file name (`sc-<hash>` / `em-<n>`). */
  id: string
  label: string
  /** BCP-47-ish language code for `<track srclang>`, or null when unknown. */
  language: string | null
  source: SubtitleSource
  /** Source container/codec, shown in the menu (srt, ass, subrip...). */
  format: string
  default: boolean
}

export interface AudioTrackInfo {
  /** Ordinal among audio streams — the `-map 0:a:<index>` value. */
  index: number
  label: string
  language: string | null
  codec: string
  channels: number | null
  default: boolean
}

export interface PlaybackTracks {
  subtitles: SubtitleTrack[]
  audio: AudioTrackInfo[]
}

const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.ass', '.ssa'])
// The accepted upload extensions, exported for the upload route's validation.
export const SUBTITLE_FILE_EXTENSIONS = SUBTITLE_EXTENSIONS

// Recognized language tokens: the name is what the menu shows, the code goes
// into `srclang`. Matching is case-insensitive and tolerates the usual ISO
// 639-1/639-2 forms plus common "chs/cht" style suffixes.
const LANGUAGES: Record<string, { code: string; label: string }> = {
  en: { code: 'en', label: 'English' },
  eng: { code: 'en', label: 'English' },
  zh: { code: 'zh', label: 'Chinese' },
  chi: { code: 'zh', label: 'Chinese' },
  zho: { code: 'zh', label: 'Chinese' },
  chs: { code: 'zh-CN', label: 'Chinese (Simplified)' },
  hans: { code: 'zh-CN', label: 'Chinese (Simplified)' },
  'zh-cn': { code: 'zh-CN', label: 'Chinese (Simplified)' },
  'zh-hans': { code: 'zh-CN', label: 'Chinese (Simplified)' },
  cht: { code: 'zh-TW', label: 'Chinese (Traditional)' },
  hant: { code: 'zh-TW', label: 'Chinese (Traditional)' },
  'zh-tw': { code: 'zh-TW', label: 'Chinese (Traditional)' },
  'zh-hant': { code: 'zh-TW', label: 'Chinese (Traditional)' },
  ja: { code: 'ja', label: 'Japanese' },
  jpn: { code: 'ja', label: 'Japanese' },
  ko: { code: 'ko', label: 'Korean' },
  kor: { code: 'ko', label: 'Korean' },
  fr: { code: 'fr', label: 'French' },
  fre: { code: 'fr', label: 'French' },
  fra: { code: 'fr', label: 'French' },
  de: { code: 'de', label: 'German' },
  ger: { code: 'de', label: 'German' },
  deu: { code: 'de', label: 'German' },
  es: { code: 'es', label: 'Spanish' },
  spa: { code: 'es', label: 'Spanish' },
  it: { code: 'it', label: 'Italian' },
  ita: { code: 'it', label: 'Italian' },
  pt: { code: 'pt', label: 'Portuguese' },
  por: { code: 'pt', label: 'Portuguese' },
  'pt-br': { code: 'pt-BR', label: 'Portuguese (Brazil)' },
  ru: { code: 'ru', label: 'Russian' },
  rus: { code: 'ru', label: 'Russian' },
  ar: { code: 'ar', label: 'Arabic' },
  ara: { code: 'ar', label: 'Arabic' },
  th: { code: 'th', label: 'Thai' },
  tha: { code: 'th', label: 'Thai' },
  vi: { code: 'vi', label: 'Vietnamese' },
  vie: { code: 'vi', label: 'Vietnamese' },
  nl: { code: 'nl', label: 'Dutch' },
  dut: { code: 'nl', label: 'Dutch' },
  nld: { code: 'nl', label: 'Dutch' },
  pl: { code: 'pl', label: 'Polish' },
  pol: { code: 'pl', label: 'Polish' },
  tr: { code: 'tr', label: 'Turkish' },
  tur: { code: 'tr', label: 'Turkish' },
  sv: { code: 'sv', label: 'Swedish' },
  swe: { code: 'sv', label: 'Swedish' },
  da: { code: 'da', label: 'Danish' },
  dan: { code: 'da', label: 'Danish' },
  fi: { code: 'fi', label: 'Finnish' },
  fin: { code: 'fi', label: 'Finnish' },
  no: { code: 'no', label: 'Norwegian' },
  nor: { code: 'no', label: 'Norwegian' },
  cs: { code: 'cs', label: 'Czech' },
  cze: { code: 'cs', label: 'Czech' },
  ces: { code: 'cs', label: 'Czech' },
  hu: { code: 'hu', label: 'Hungarian' },
  hun: { code: 'hu', label: 'Hungarian' },
  el: { code: 'el', label: 'Greek' },
  gre: { code: 'el', label: 'Greek' },
  ell: { code: 'el', label: 'Greek' },
  he: { code: 'he', label: 'Hebrew' },
  heb: { code: 'he', label: 'Hebrew' },
  hi: { code: 'hi', label: 'Hindi' },
  hin: { code: 'hi', label: 'Hindi' },
  uk: { code: 'uk', label: 'Ukrainian' },
  ukr: { code: 'uk', label: 'Ukrainian' },
  ro: { code: 'ro', label: 'Romanian' },
  rum: { code: 'ro', label: 'Romanian' },
  ron: { code: 'ro', label: 'Romanian' },
  id: { code: 'id', label: 'Indonesian' },
  ind: { code: 'id', label: 'Indonesian' },
  ms: { code: 'ms', label: 'Malay' },
  may: { code: 'ms', label: 'Malay' },
  msa: { code: 'ms', label: 'Malay' },
  fa: { code: 'fa', label: 'Persian' },
  per: { code: 'fa', label: 'Persian' },
  fas: { code: 'fa', label: 'Persian' },
  bn: { code: 'bn', label: 'Bengali' },
  ben: { code: 'bn', label: 'Bengali' },
  ta: { code: 'ta', label: 'Tamil' },
  tam: { code: 'ta', label: 'Tamil' },
  te: { code: 'te', label: 'Telugu' },
  tel: { code: 'te', label: 'Telugu' },
  ml: { code: 'ml', label: 'Malayalam' },
  mal: { code: 'ml', label: 'Malayalam' },
  tl: { code: 'tl', label: 'Filipino' },
  fil: { code: 'fil', label: 'Filipino' },
}

const FORCED_TOKENS = new Set(['forced', 'for'])
const SDH_TOKENS = new Set(['sdh', 'cc', 'hi', 'hoh'])

function lookupLanguage(token: string | undefined): { code: string; label: string } | null {
  if (!token) return null
  const normalized = token.trim().toLowerCase().replace(/_/g, '-')
  const direct = LANGUAGES[normalized]
  if (direct) return direct
  const primary = normalized.split('-')[0]
  return primary ? LANGUAGES[primary] ?? null : null
}

// 32-bit FNV-1a. The id only needs stability across requests, not uniqueness
// against an adversary: it is looked up in the freshly scanned sidecar list.
function fnv1a(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

interface SidecarEntry extends SubtitleTrack {
  sourcePath: string
}

// Sidecar files share the video's base name and add dot-separated suffixes
// before the subtitle extension: "Movie.srt", "Movie.en.srt",
// "Movie.zh-CN.forced.srt". Only files in the same directory count.
function scanSidecars(videoPath: string): SidecarEntry[] {
  const dir = path.dirname(videoPath)
  const videoExt = path.extname(videoPath)
  const base = path.basename(videoPath, videoExt)
  const prefix = `${base.toLowerCase()}.`
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const tracks: SidecarEntry[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const lower = entry.name.toLowerCase()
    const ext = path.extname(lower)
    if (!SUBTITLE_EXTENSIONS.has(ext)) continue
    if (!lower.startsWith(prefix)) continue
    // "Movie.srt" has no suffix at all; "Movie.en.srt" carries the language.
    const tail = entry.name.slice(base.length, entry.name.length - ext.length)
    const tokens = tail.split('.').filter(Boolean)
    const language = tokens.map(lookupLanguage).find(Boolean) ?? null
    const forced = tokens.some(token => FORCED_TOKENS.has(token.toLowerCase()))
    const sdh = tokens.some(token => SDH_TOKENS.has(token.toLowerCase()))
    const suffix = [forced ? 'Forced' : '', sdh ? 'SDH' : ''].filter(Boolean).join(' ')
    const label = language
      ? `${language.label}${suffix ? ` (${suffix})` : ''}`
      : suffix || tokens.join(' ') || 'Subtitles'
    tracks.push({
      id: `sc-${fnv1a(entry.name)}`,
      label,
      language: language?.code ?? null,
      source: 'sidecar',
      format: ext.slice(1),
      default: false,
      sourcePath: path.join(dir, entry.name),
    })
  }
  // Stable menu order: language first, then file name (folded into the id).
  tracks.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
  return uniquifyLabels(tracks)
}

function uniquifyLabels<T extends SubtitleTrack>(tracks: T[]): T[] {
  const seen = new Map<string, number>()
  for (const track of tracks) {
    const count = (seen.get(track.label) ?? 0) + 1
    seen.set(track.label, count)
    if (count > 1) track.label = `${track.label} (${count})`
  }
  return tracks
}

export function listSidecarSubtitles(videoPath: string): SubtitleTrack[] {
  return scanSidecars(videoPath).map(({ sourcePath: _sourcePath, ...track }) => track)
}

export function listEmbeddedSubtitles(info: ProbeInfo): SubtitleTrack[] {
  return (info.subtitleStreams ?? []).map((stream, i) => {
    const language = lookupLanguage(stream.language)
    return {
      id: `em-${stream.ordinal}`,
      label: language?.label ?? `Embedded ${i + 1} (${stream.codec})`,
      language: language?.code ?? null,
      source: 'embedded',
      format: stream.codec,
      default: stream.default,
    }
  })
}

const CHANNEL_LABELS: Record<number, string> = { 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }

export function listAudioTracks(info: ProbeInfo): AudioTrackInfo[] {
  return (info.audioStreams ?? []).map((stream, index) => {
    const language = lookupLanguage(stream.language)
    const parts = [
      language?.label ?? `Track ${index + 1}`,
      stream.codec.toUpperCase(),
      stream.channels ? CHANNEL_LABELS[stream.channels] ?? `${stream.channels}ch` : '',
    ]
    return {
      index,
      label: parts.filter(Boolean).join(' · '),
      language: language?.code ?? null,
      codec: stream.codec,
      channels: stream.channels ?? null,
      default: stream.default,
    }
  })
}

// --- Track listing (cached probe) ---
// The endpoint is polled once per player open; a probe per open would spawn an
// ffmpeg just to read the container header. Sidecars are cheap enough to rescan
// every time (they can appear without a library rescan), the embedded streams
// come from a short-lived cache.
const TRACK_CACHE_TTL_MS = 60_000
// Expired entries are only noticed when the same video is asked for again, so
// one entry per video ever played would otherwise stay resident forever.
const TRACK_CACHE_MAX_ENTRIES = 256
const trackCache = new Map<string, { at: number; embedded: SubtitleTrack[]; audio: AudioTrackInfo[] }>()
const trackJobs = new Map<string, Promise<PlaybackTracks>>()

// A sidecar and an embedded stream can describe the same language; suffixing
// duplicates keeps the menu unambiguous. Embedded entries are cloned because
// uniquifyLabels mutates labels and the cache reuses those objects.
function composeTracks(sidecars: SubtitleTrack[], embedded: SubtitleTrack[], audio: AudioTrackInfo[]): PlaybackTracks {
  return {
    subtitles: uniquifyLabels([...sidecars, ...embedded.map(track => ({ ...track }))]),
    audio,
  }
}

export function listPlaybackTracks(videoId: string, videoPath: string): Promise<PlaybackTracks> {
  const cached = trackCache.get(videoId)
  if (cached && Date.now() - cached.at < TRACK_CACHE_TTL_MS) {
    // Sidecars may have changed since the cache entry was written; only the
    // embedded streams and audio come from the cached probe.
    return Promise.resolve(composeTracks(listSidecarSubtitles(videoPath), cached.embedded, cached.audio))
  }
  const pending = trackJobs.get(videoId)
  if (pending) return pending
  const job = (async () => {
    const sidecars = listSidecarSubtitles(videoPath)
    let info: ProbeInfo = {}
    try {
      info = await probeVideoInfoCached(videoId, videoPath)
    } catch (err) {
      // Shutdown cancels the probe; a full queue is a temporary miss. Neither
      // is an answer about the file, so neither may be cached: writing an empty
      // track list here hid embedded subtitles and audio for the whole TTL
      // whenever the pool was busy. The caller gets the busy signal instead.
      if (isFfmpegCancelled(err) || isFfmpegQueueFull(err)) throw err
      // A genuine probe failure (unreadable/corrupt header) still leaves the
      // sidecars usable, and the next request retries rather than serving a
      // cached "there is nothing embedded".
      return composeTracks(sidecars, [], [])
    }
    const embedded = listEmbeddedSubtitles(info)
    const audio = listAudioTracks(info)
    trackCache.set(videoId, { at: Date.now(), embedded, audio })
    pruneTrackCache()
    return composeTracks(sidecars, embedded, audio)
  })()
  trackJobs.set(videoId, job)
  void job.finally(() => trackJobs.delete(videoId)).catch(() => {})
  return job
}

export function resetPlaybackTrackCache(): void {
  trackCache.clear()
}

function pruneTrackCache(now = Date.now()): void {
  if (trackCache.size <= TRACK_CACHE_MAX_ENTRIES) return
  for (const [key, entry] of trackCache) {
    if (now - entry.at >= TRACK_CACHE_TTL_MS) trackCache.delete(key)
  }
  // Still over the cap means the entries are all fresh (a full-library pass);
  // drop the oldest insertions, which Map iteration yields first.
  while (trackCache.size > TRACK_CACHE_MAX_ENTRIES) {
    const oldest = trackCache.keys().next().value
    if (oldest === undefined) break
    trackCache.delete(oldest)
  }
}

// --- WebVTT conversion ---
const vttJobs = new Map<string, Promise<boolean>>()

export function subtitleCachePath(videoId: string, trackId: string): string {
  return path.join(getSubtitleDir(videoId), `${trackId}.vtt`)
}

function isFresh(cachePath: string, sourcePath: string): boolean {
  try {
    return fs.statSync(cachePath).size > 0
      && fs.statSync(cachePath).mtimeMs >= fs.statSync(sourcePath).mtimeMs
  } catch {
    return false
  }
}

// Sidecar subtitles in the wild are frequently GBK/Big5/UTF-16 encoded, while
// ffmpeg's subtitle decoders mostly assume UTF-8 for text formats (and the
// WebVTT fast path used to be a plain byte copy). Everything is decoded here
// first and re-encoded to UTF-8 before conversion, so every cached track is
// clean UTF-8. Detection: a BOM wins, then a strict UTF-8 decode, then — when
// the bytes are neither — gb18030 vs big5 decided by a plausibility score.
// The two encodings' byte ranges overlap, so both strict decoders often
// "succeed"; the score counts characters against a small set of the most
// common Chinese characters and penalizes the rare-hanzi garbage a wrong
// encoding produces. GB18030 wins ties (Simplified subtitles dominate).
const COMMON_CJK_SET = new Set([
  ...'的一是了我不人在他有这上们来到时大地为子中你说生国年着就那和要她出也得里后自以会家可下而过天去能对小多然于心学么之都好看起发当没成只如事把还用第样道想作种开',
  ...'的一是了我不人在他有這上們來到時大為子中你說生國年著就那和要她出也得裡後自以會家可下而過天去能對小多然於心學麼之都好看起發當沒成只如事把還用第樣道想作種開',
  ...'你好世界简体繁體字幕时间轴下载来自网盘资源组請勿用于商業轉載完結劇場版第一季特別篇',
])

function scoreDecodedText(text: string): number {
  let score = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code >= 0x3400 && code <= 0x9FFF) {
      score += COMMON_CJK_SET.has(char) ? 1 : -2
    }
  }
  return score
}

export function decodeSubtitleBytes(raw: Buffer): string {
  // Byte-order marks identify their encoding outright.
  if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
    return raw.subarray(3).toString('utf8')
  }
  if (raw.length >= 2 && raw[0] === 0xFF && raw[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(raw.subarray(2))
  }
  if (raw.length >= 2 && raw[0] === 0xFE && raw[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(raw.subarray(2))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch { /* not UTF-8 — try the CJK legacy encodings */ }
  // ASCII is a subset of every candidate below; the interesting case is CJK
  // content. gb18030 and big5 both strictly decode most of each other's byte
  // pairs (their ranges overlap), so "a decode succeeded" proves nothing —
  // compare plausibility instead.
  const candidates: Array<{ encoding: string; text: string }> = []
  for (const encoding of ['gb18030', 'big5'] as const) {
    try {
      candidates.push({ encoding, text: new TextDecoder(encoding, { fatal: true }).decode(raw) })
    } catch { /* not this encoding */ }
  }
  if (candidates.length === 1) return candidates[0].text
  if (candidates.length === 2) {
    const gbScore = scoreDecodedText(candidates[0].text)
    const big5Score = scoreDecodedText(candidates[1].text)
    return gbScore >= big5Score ? candidates[0].text : candidates[1].text
  }
  // Nothing decoded strictly (mixed garbage): fall back to lossy UTF-8 so the
  // track still renders instead of failing outright.
  return raw.toString('utf8')
}


// Middle tokens of an uploaded subtitle name ("movie.chs.forced" ->
// ["chs", "forced"]). A leading token that merely names the original video
// is dropped when a later token already carries the language/variant — the
// target name is built from the VIDEO base, not the uploaded base.
export function subtitleVariantTokens(uploadedBase: string): string[] {
  const tokens = uploadedBase.split('.').filter(Boolean)
  if (tokens.length > 1) {
    const rest = tokens.slice(1)
    const meaningful = rest.some(token =>
      lookupLanguage(token) !== null
      || FORCED_TOKENS.has(token.toLowerCase())
      || SDH_TOKENS.has(token.toLowerCase()))
    if (meaningful) return rest
  }
  return tokens
}
// Normalizes one sidecar file to UTF-8 text and hands the caller the decoded
// string plus its extension. Exported for the upload route, which applies the
// same normalization before storing.
export function readSidecarText(sourcePath: string): { text: string; ext: string } {
  return { text: decodeSubtitleBytes(fs.readFileSync(sourcePath)), ext: path.extname(sourcePath).toLowerCase() }
}

// Converts (or extracts) one track into its cached WebVTT file. Concurrent
// requests for the same track share one ffmpeg job; conversion runs through the
// shared pool, so playback and thumbnails keep their slots.
export function ensureSubtitleVtt(videoId: string, videoPath: string, track: SubtitleTrack): Promise<boolean> {
  const outPath = subtitleCachePath(videoId, track.id)
  let sourcePath: string | null = null
  if (track.source === 'sidecar') {
    sourcePath = scanSidecars(videoPath).find(entry => entry.id === track.id)?.sourcePath ?? null
    if (!sourcePath) return Promise.resolve(false)
  }
  if (isFresh(outPath, sourcePath ?? videoPath)) return Promise.resolve(true)

  const key = `${videoId}:${track.id}`
  const pending = vttJobs.get(key)
  if (pending) return pending
  const job = (async () => {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    const tmpPath = `${outPath}.tmp-${Date.now()}.vtt`
    let utf8InputPath: string | null = null
    try {
      let ok = false
      if (track.source === 'sidecar' && sourcePath) {
        // Decode once to UTF-8 regardless of the source encoding; ffmpeg then
        // only ever sees clean input, and .vtt files skip the ffmpeg hop by
        // writing the decoded text straight out.
        const { text, ext } = readSidecarText(sourcePath)
        if (ext === '.vtt') {
          fs.writeFileSync(tmpPath, Buffer.from(text, 'utf8'))
          ok = true
        } else {
          utf8InputPath = `${outPath}.in-${Date.now()}${ext}`
          fs.writeFileSync(utf8InputPath, Buffer.from(text, 'utf8'))
          ok = await runFfmpeg(['-i', toExternalPath(utf8InputPath), '-f', 'webvtt', toExternalPath(tmpPath)], 60_000)
        }
      } else {
        const ordinal = Number(track.id.slice('em-'.length))
        if (Number.isInteger(ordinal) && ordinal >= 0) {
          // Demux only: `-map 0:s:<n>` extracts the stream without decoding
          // video or audio, so a feature-length file settles in seconds.
          ok = await runFfmpeg([
            '-i', toExternalPath(videoPath),
            '-map', `0:s:${ordinal}`,
            '-f', 'webvtt', toExternalPath(tmpPath),
          ], 120_000)
        }
      }
      const converted = ok && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0
      if (converted) fs.renameSync(tmpPath, outPath)
      else fs.rmSync(tmpPath, { force: true })
      return converted
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }) } catch { /* gone already */ }
      // Cancellation and a full queue are not conversion verdicts — let the
      // route answer 503 instead of caching a failure.
      if (isFfmpegCancelled(err) || isFfmpegQueueFull(err)) throw err
      return false
    } finally {
      if (utf8InputPath) { try { fs.rmSync(utf8InputPath, { force: true }) } catch { /* gone already */ } }
    }
  })()
  vttJobs.set(key, job)
  void job.finally(() => vttJobs.delete(key)).catch(() => {})
  return job
}

/** Test hook: the sidecar scan with its source paths, and cache invalidation. */
export const __subtitleTest = {
  scanSidecars,
  listEmbeddedSubtitles,
  listAudioTracks,
  subtitleCachePath,
  decodeSubtitleBytes,
  ensureSubtitleVtt,
  subtitleVariantTokens,
  resetTrackCache: resetPlaybackTrackCache,
}
