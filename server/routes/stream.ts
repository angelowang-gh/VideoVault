import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import express from 'express'
import ffmpegPath from 'ffmpeg-static'
import type { AppData, VideoInfo } from '../core/types'
import { v4 as uuidv4 } from 'uuid'
import { app } from '../app'
import { defaultMeta, loadData, persistVideoMeta, persistSettingScalar, resetCacheStatsMemo, readLibrarySnapshotRows, getRecentlyDeleted } from '../core/data'
import { DATA_DIR, REMUX_DIR, HLS_DIR, SHOTS_DIR, THUMB_DIR, FACES_DIR, ensureDataDir, getThumbPath, getCoverPath, getPosterPath, getRemuxPath, getHlsRootDir, toExternalPath } from '../core/paths'
import {
  lookupVideoRaw, findVideo, moveVideoFile, noteLibraryStructureChanged, hlsHook,
} from '../core/scan'
import {
  streamFile, parseRangeHeader, THUMB_WIDTH, runFfmpeg, runFfmpegCollect, captureProbeMeta, probeVideoInfoCached,
  isDecodeFailureCached, recordDecodeFailure, clearDecodeFailure, isFfmpegCancelled, isFfmpegQueueFull, waitProbeJobsIdle,
  acquireFfmpegSlot, releaseFfmpegSlot, deferFfmpegLaunch, tryDeferFfmpegLaunch, trackFfmpegProcess,
  type FfmpegPriority,
} from '../core/media'
import { clientKey, isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { createCastToken } from '../core/auth'
import { capabilityAtLeast } from '../core/capability'
import { createRateLimiter } from '../core/rate-limit'
import { ensureSubtitleVtt, listPlaybackTracks, subtitleCachePath, decodeSubtitleBytes, subtitleVariantTokens, SUBTITLE_FILE_EXTENSIONS } from '../core/subtitles'
import { clearJob, journalJob, readJob } from '../core/job-journal'
import {
  HW_ENCODER_CANDIDATES, cachedEncoders,
  planLiveTranscode, planLiveLadder, planLadderTiers, probeEncoders, probeFilterSupport, hasSettledEncoderProbe,
  resolveConvertEncoder, videoEncoderArgs,
  SOFTWARE_LADDER_DEFAULT_RUNGS, SOFTWARE_LADDER_MAX_RUNGS, SOFTWARE_LADDER_MIN_RUNGS,
  type LiveTranscodeInput, type LiveTranscodePlan, type LiveLadderPlan,
} from '../core/transcode-plan'

// The pure transcode decision logic lives in core/transcode-plan.ts. Only the
// planner is re-exported: server/index.ts hands it to the test harness, and
// keeping the name resolvable from here avoids touching that wiring.
export { planLiveTranscode, planLiveLadder, planLadderTiers }
export type { LiveTranscodeInput, LiveTranscodePlan }

// Per-client budgets for the GET routes that can start an ffmpeg job. The pool
// caps concurrency; these cap how fast one client can queue work into it.
// Whatever is still cached keeps serving over the stream/static paths, which
// carry no limiter — only job-triggering requests are throttled.
const thumbnailLimiter = createRateLimiter({ capacity: 100, refillPerSecond: 25 })
const hlsManifestLimiter = createRateLimiter({ capacity: 20, refillPerSecond: 2 })
// Prewarming starts an ffmpeg job ahead of any viewer, so it gets a tighter
// budget than the manifest route (which the player legitimately retries).
const hlsPrewarmLimiter = createRateLimiter({ capacity: 6, refillPerSecond: 0.5 })
const shotsLimiter = createRateLimiter({ capacity: 30, refillPerSecond: 1 })
const remuxLimiter = createRateLimiter({ capacity: 6, refillPerSecond: 0.2 })
// Listing is a cheap probe; fetching a .vtt can convert one track on demand.
const subtitleLimiter = createRateLimiter({ capacity: 40, refillPerSecond: 3 })

// The signed-in browser asks for a token before handing a media URL to a TV.
// The token is bound to this video and to a two-hour lifetime; the stream and
// thumbnail routes accept it when the session cookie cannot travel.
app.post('/api/videos/:videoId/cast-token', (req, res) => {
  if (!lookupVideoRaw(req.params.videoId)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  res.json({ success: true, data: createCastToken(req.params.videoId) })
})

// --- Video streaming ---
app.get('/video-stream/:videoId', async (req, res) => {
  // Express 4 does not forward async-handler rejections to error middleware:
  // a throw here (TOCTOU between existsSync and statSync, a probe or remux
  // failure, ENOSPC during a meta write) would hang this response forever.
  try {
    const { videoId } = req.params
    // Hot path: an index lookup plus one stat — no full scan walk, no entry
    // decoration, no ensureDataDir or defaults write.
    const resolved = lookupVideoRaw(videoId)
    if (!resolved) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }

    let servePath = resolved.path
    const mimeTypes: Record<string, string> = {
      mp4: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
      mov: 'video/quicktime', wmv: 'video/x-ms-wmv', flv: 'video/x-flv',
      webm: 'video/webm', m4v: 'video/x-m4v', mpg: 'video/mpeg',
      mpeg: 'video/mpeg', '3gp': 'video/3gpp', ts: 'video/mp2t',
    }
    let contentType = mimeTypes[resolved.extension] || 'video/mp4'

    // A generated MP4 twin always beats the original container; ?remux=1 asks
    // for one to be created on the spot (the browser retries with this flag
    // after the native container failed to decode).
    const remuxedPath = getRemuxPath(videoId)
    if (REMUX_EXTENSIONS.has(resolved.extension) && fs.existsSync(remuxedPath)) {
      servePath = remuxedPath
      contentType = 'video/mp4'
      bumpCacheAccess(remuxedPath)
    } else if (req.query.remux === '1') {
      // A remux is a full-file transcode trigger; only the per-client budget
      // stops a retry loop from queueing one per request.
      if (!remuxLimiter.take(clientKey(req))) {
        res.status(429).json({ success: false, error: 'Too many remux requests — try again in a moment' })
        return
      }
      if (!REMUX_EXTENSIONS.has(resolved.extension)) {
        res.status(409).json({ success: false, error: 'This file already uses a browser-friendly container; remuxing cannot help' })
        return
      }
      // A legacy codec survives any remux — refuse fast instead of converting
      // gigabytes into another unplayable file.
      if (typeof loadData().videoMeta[videoId]?.codec !== 'string') await captureProbeMeta(videoId, resolved.path)
      const codec = loadData().videoMeta[videoId]?.codec
      if (typeof codec === 'string' && LEGACY_VIDEO_CODECS.has(codec)) {
        res.status(409).json({ success: false, error: `The video codec (${codec.toUpperCase()}) cannot be decoded by browsers, so remuxing cannot help — use the system player` })
        return
      }
      const duration = loadData().videoMeta[videoId]?.duration
      // A full-file remux can run for minutes. If the browser navigates away,
      // stop its ffmpeg child instead of transcoding to completion for nobody.
      let clientGone = res.destroyed
      const releaseWaiter = trackRemuxWaiter(videoId, res)
      res.on('close', () => {
        if (!res.writableEnded) clientGone = true
        releaseWaiter(clientGone)
      })
      let ok = false
      try {
        ok = await remuxToMp4(videoId, resolved.path, duration)
      } finally {
        releaseWaiter(clientGone)
      }
      if (clientGone) return
      if (!ok) {
        res.status(409).json({ success: false, error: 'The streams in this file cannot be remuxed into a browser-compatible container or the transcode queue is full' })
        return
      }
      servePath = remuxedPath
      contentType = 'video/mp4'
    }

    const fileSize = fs.statSync(servePath).size
    const range = parseRangeHeader(req.headers.range, fileSize)
    if (range === 'unsatisfiable') {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}`, 'Accept-Ranges': 'bytes' })
      res.end()
      return
    }

    if (range) {
      const { start, end } = range
      const chunkSize = end - start + 1
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
      })
      streamFile(servePath, res, { start, end })
    } else {
      res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': contentType })
      streamFile(servePath, res)
    }
  } catch (err) {
    console.error('[video-stream] failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Video stream unavailable' })
    else res.destroy()
  }
})
// --- Playback tracks (subtitles + audio) ---
// The player renders one <track> per subtitle entry; each .vtt URL converts the
// sidecar or embedded stream on demand. The same list works for native and
// live-transcode playback: HTML text tracks sit on top of the media element
// regardless of whether hls.js feeds it through MSE.

// Upload (or replace) a sidecar subtitle for one video. The file lands next
// to the video like every other sidecar, so the existing scan/conversion
// chain picks it up with no new state to maintain; the same-name target is
// the documented replace semantics. Manager-only: writing into the user's
// media folders is a library-organizing write.
const SUBTITLE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024
app.post('/api/videos/:videoId/subtitles', express.json({ limit: '16mb' }), (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Subtitle uploads are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const { videoId } = req.params
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const body = req.body ?? {}
  const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
  const contentBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : ''
  // '/', '\' and '..' stay out of the target name: the file must land next to
  // the video, never at an attacker-chosen path.
  const hasSeparator = filename.includes('/') || filename.includes('\\') || filename.includes('..')
  if (!filename || filename.length > 255 || hasSeparator) {
    res.status(400).json({ success: false, error: 'A subtitle file name is required' })
    return
  }
  const ext = path.extname(filename).toLowerCase()
  if (!SUBTITLE_FILE_EXTENSIONS.has(ext)) {
    res.status(400).json({ success: false, error: 'Only .srt, .vtt, .ass and .ssa files are supported' })
    return
  }
  let raw: Buffer
  try {
    raw = Buffer.from(contentBase64, 'base64')
  } catch {
    res.status(400).json({ success: false, error: 'contentBase64 is not valid base64' })
    return
  }
  if (raw.length === 0 || raw.length > SUBTITLE_UPLOAD_MAX_BYTES) {
    res.status(400).json({ success: false, error: 'Subtitle content must be between 1 byte and 10 MB' })
    return
  }
  // Target name: the video base plus whatever language/variant tokens the
  // uploaded name carried ("movie.chs.forced.srt" -> "video.chs.forced.srt"),
  // so replacing keeps the same sidecar id and the conversion cache
  // invalidates naturally through the file mtime.
  const videoBase = path.basename(resolved.path, path.extname(resolved.path))
  const uploadedBase = path.basename(filename, ext)
  const tokens = subtitleVariantTokens(uploadedBase)
  const targetName = `${videoBase}${tokens.length > 0 ? '.' + tokens.join('.') : ''}${ext}`
  const targetPath = path.join(path.dirname(resolved.path), targetName)
  try {
    // Normalized to UTF-8 on write: the conversion chain then treats the
    // file like any other, and GBK uploads keep their characters.
    fs.writeFileSync(targetPath, Buffer.from(decodeSubtitleBytes(raw), 'utf8'))
  } catch (err) {
    res.status(500).json({ success: false, error: `Writing the subtitle failed: ${err instanceof Error ? err.message : 'unknown error'}` })
    return
  }
  res.json({ success: true, data: { filename: targetName } })
})

app.get('/api/videos/:videoId/tracks', async (req, res) => {
  try {
    // The first call per video runs a header probe, so it needs the same
    // per-client budget as the other job-triggering GETs.
    if (!subtitleLimiter.take(clientKey(req))) {
      res.status(429).json({ success: false, error: 'Too many track requests — try again in a moment' })
      return
    }
    const { videoId } = req.params
    const resolved = lookupVideoRaw(videoId)
    if (!resolved) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    const tracks = await listPlaybackTracks(videoId, resolved.path)
    res.json({ success: true, data: tracks })
  } catch (err) {
    if (isFfmpegQueueFull(err)) {
      // The track list is temporarily unknowable, not empty: the player should
      // retry instead of treating embedded tracks as absent.
      res.status(503).json({ success: false, error: 'The media probe is busy — try again in a moment' })
      return
    }
    console.error('[playback-tracks] failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Could not read this video\'s tracks' })
  }
})

app.get('/api/videos/:videoId/subtitles/:file', async (req, res) => {
  try {
    const { videoId } = req.params
    // Sidecar ids are `sc-<hash>`, embedded ones `em-<stream ordinal>`; the
    // strict shape keeps path separators and traversal attempts out.
    const file = String(req.params.file)
    const match = /^((?:sc-[0-9a-f]{1,16})|(?:em-\d{1,3}))\.vtt$/i.exec(file)
    if (!match) {
      res.status(404).json({ success: false, error: 'Not found' })
      return
    }
    if (!subtitleLimiter.take(clientKey(req))) {
      res.status(429).json({ success: false, error: 'Too many subtitle requests' })
      return
    }
    const trackId = match[1]
    const resolved = lookupVideoRaw(videoId)
    if (!resolved) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    const { subtitles } = await listPlaybackTracks(videoId, resolved.path)
    const track = subtitles.find(entry => entry.id === trackId)
    if (!track) {
      res.status(404).json({ success: false, error: 'Subtitle track not found' })
      return
    }
    let ready: boolean
    try {
      ready = await ensureSubtitleVtt(videoId, resolved.path, track)
    } catch (err) {
      if (isFfmpegQueueFull(err)) {
        res.status(503).json({ success: false, error: 'The subtitle converter is busy — try again in a moment' })
        return
      }
      throw err
    }
    if (!ready) {
      res.status(404).json({ success: false, error: 'This subtitle track could not be converted' })
      return
    }
    const cachePath = subtitleCachePath(videoId, track.id)
    const stat = fs.statSync(cachePath)
    res.writeHead(200, {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Content-Length': stat.size,
      // Short-lived: regenerating a sidecar is as cheap as re-reading it, and a
      // subtitle file edited next to the video should show up on the next play.
      // Private: subtitle text is content, not a shared proxy asset.
      'Cache-Control': 'private, max-age=300',
    })
    streamFile(cachePath, res)
  } catch (err) {
    if (isFfmpegQueueFull(err)) {
      res.status(503).json({ success: false, error: 'The media probe is busy — try again in a moment' })
      return
    }
    console.error('[subtitle-vtt] failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Subtitle unavailable' })
  }
})
// --- HLS live-transcode playback ---
// The master-manifest request doubles as the transcode trigger: the first
// fetcher starts one ffmpeg run that encodes every quality tier, later fetchers
// join the run in progress. Every HLS route refreshes the job's idle clock —
// their traffic is what proves somebody is still watching.

app.get('/video-stream/:videoId/hls/master.m3u8', (req, res) => {
  // The manifest request is what starts a live transcode; the per-client budget
  // keeps a manifest retry loop from queuing one job after another.
  if (!hlsManifestLimiter.take(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many HLS manifest requests' })
    return
  }
  // Express 4 leaves an async rejection unanswered (no error middleware hop),
  // and the fire-and-forget form below hides it as an unhandledRejection —
  // attach a terminal catch so the player gets a real 500 instead of hanging.
  requestHlsMaster(res, req.params.videoId, castToken(req.query.token)).catch(err => {
    console.error('[hls-manifest] failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'HLS manifest unavailable' })
  })
})

// Media playlist for one variant (v0 is the highest video tier; v10+n is the
// audio rendition for track n). hls.js resolves these against the master URL,
// so they arrive without a query string — the audio selector lives in the
// master's EXT-X-MEDIA entries now.
app.get('/video-stream/:videoId/hls/:variant/index.m3u8', async (req, res) => {
  const { videoId } = req.params
  const variant = parseHlsVariant(req.params.variant)
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId) || variant === null) {
    res.status(404).json({ success: false, error: 'Not found' })
    return
  }
  touchHlsActivity(videoId)
  const rootDir = getHlsRootDir(videoId)
  bumpCacheAccess(rootDir)
  const playlistPath = path.join(rootDir, `v${variant}`, 'index.m3u8')
  // The playlist is rewritten in place on every segment completion; retry a
  // briefly before answering 404 to a player that is fetching it right now.
  for (let attempt = 0; ; attempt++) {
    try {
      const text = appendHlsToken(fs.readFileSync(playlistPath, 'utf8'), castToken(req.query.token))
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': Buffer.byteLength(text),
        // Manifests change while the transcode runs; segments carry their own
        // immutable caching, so a manifest must never be cached.
        'Cache-Control': 'no-store',
      })
      res.end(text)
      return
    } catch {
      if (attempt >= 2) {
        res.status(404).json({ success: false, error: 'The HLS variant for this video is not ready' })
        return
      }
      await new Promise(resolve => setTimeout(resolve, 60))
    }
  }
})

app.get('/video-stream/:videoId/hls/:variant/:file', (req, res) => {
  const { videoId } = req.params
  const variant = parseHlsVariant(req.params.variant)
  const file = String(req.params.file)
  // videoId and variant are interpolated into a filesystem path below. Express
  // decodes route params, so an encoded "../.." would escape HLS_DIR — and
  // bumpCacheAccess() would even rewrite that foreign directory's mtime.
  // Enforce the same id shape as every other endpoint before touching disk.
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId) || variant === null) {
    res.status(404).json({ success: false, error: 'Not found' })
    return
  }
  // Only run-token segment names are served; anything else (and any path
  // separator) is a miss. .ts.tmp files stay invisible for the same reason.
  if (!/^seg[a-z0-9]+_\d{5}\.ts$/i.test(file)) {
    res.status(404).json({ success: false, error: 'Not found' })
    return
  }
  // `?a=` is validated and then ignored: one run holds every rendition now, so
  // an old URL still addresses the same directory.
  parseHlsAudio(req.query.a)
  touchHlsActivity(videoId)
  const rootDir = getHlsRootDir(videoId)
  const segPath = path.join(rootDir, `v${variant}`, file)
  // Defense in depth: resolve the final path and refuse anything outside the
  // HLS cache root before utimes/stat/read, even if a helper changes later.
  const hlsRoot = path.resolve(HLS_DIR)
  const resolved = path.resolve(segPath)
  if (!resolved.startsWith(hlsRoot + path.sep)) {
    res.status(404).json({ success: false, error: 'Not found' })
    return
  }
  bumpCacheAccess(rootDir)
  let stat: fs.Stats
  try {
    stat = fs.statSync(segPath)
    if (!stat.isFile()) throw new Error('not a file')
  } catch {
    // Normal mid-transcode: the manifest listed a segment ffmpeg has not
    // finished; hls.js retries on its own schedule.
    res.status(404).json({ success: false, error: 'Segment not ready' })
    return
  }
  res.writeHead(200, {
    'Content-Type': 'video/mp2t',
    'Content-Length': stat.size,
    // Segment content for a given run-token URL never changes (temp_file +
    // atomic rename), so aggressive caching is safe — even across rewinds.
    'Cache-Control': 'public, max-age=31536000, immutable',
  })
  streamFile(segPath, res)
})

// Pollable live-transcode status for the player's progress chip. Polling also
// counts as watching: it refreshes the idle clock like manifest/segment reads.
app.get('/api/videos/:videoId/hls-status', (req, res) => {
  const { videoId } = req.params
  if (!lookupVideoRaw(videoId)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  // `q` is ignored: the ladder encodes every tier in one run. It stays accepted
  // so a page loaded before the upgrade keeps working.
  // `?a=` (the old per-audio-track selector) is accepted and ignored for the
  // same reason: every rendition lives in this one run.
  parseHlsAudio(req.query.a)
  const key = hlsJobKey(videoId)
  touchHlsActivity(videoId)
  const progress = hlsProgress.get(key)
  if (progress) {
    res.json({ success: true, data: progress })
    return
  }
  const cooled = activeHlsFailureCooldown(key)
  res.json({
    success: true,
    data: {
      running: false,
      percent: 0,
      speed: null,
      done: hlsLadderCompleted(videoId),
      // A cooled-down failure rides along so the player can explain why the
      // transcode button won't help right now.
      ...(cooled ? { error: cooled.error } : {}),
    },
  })
})
// Starts the live transcode ahead of the first viewer: the player asks for it
// when it opens a file the browser cannot decode, so the encoder is already
// working when the viewer hits play. The answer says what happened, so the
// client can tell "already running" from "not needed at all".
app.post('/api/videos/:videoId/hls-prewarm', (req, res) => {
  const { videoId } = req.params
  if (!hlsPrewarmLimiter.take(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many prewarm requests — try again in a moment' })
    return
  }
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const codecHint = typeof req.query.codec === 'string' ? req.query.codec : ''
  const duration = loadData().videoMeta[videoId]?.duration
  const result = prewarmHlsTranscode(videoId, resolved.path, duration, codecHint)
  res.json({ success: true, data: result })
})
const thumbJobs = new Map<string, Promise<boolean>>()
// --- On-demand container remux ---
// Browsers only demux a handful of containers (MP4/WebM). Files in Flash-era
// or other wrappers (FLV, MKV, AVI, MPEG-PS/TS...) usually still carry
// H.264/AAC streams the browser CAN decode, so a lossless `-c copy` remux into
// MP4 makes them playable without re-encoding. Streams whose codecs themselves
// are unsupported (WMV3...) fail the remux and the client falls back to the
// system player. Generated once per video into data/remuxed/<id>.mp4.
const REMUX_EXTENSIONS = new Set([
  'flv', 'mkv', 'avi', 'wmv', 'asf', 'divx', 'mpg', 'mpeg', 'mpe', 'ts', 'm2ts', 'vob', '3gp', '3g2',
])

// Codecs no browser can decode even inside a friendly container. Remuxing a
// file that carries one produces an equally unplayable file, so the attempt is
// refused up front. Keep in sync with LEGACY_VIDEO_CODECS in src/lib/types.ts.
const LEGACY_VIDEO_CODECS = new Set([
  'vp6', 'vp6f', 'vp6a', 'h263', 'h263i', 'flv1', 'wmv1', 'wmv2', 'wmv3',
  'wmv3image', 'wmva', 'vc1', 'mpeg4', 'msmpeg4v1', 'msmpeg4v2', 'msmpeg4v3',
  'rv30', 'rv40', 'theora', 'indeo3', 'indeo4', 'indeo5',
])

// Live remux/convert progress (% of the source duration + encoder speed),
// surfaced through /api/videos/:videoId/remux-progress while a job runs.
// `done`/`error` mark how a finished job ended.
const remuxProgress = new Map<string, { percent: number; speed: number | null; running: boolean; done?: boolean; error?: string }>()

// A terminal progress entry only needs to survive long enough for the last
// poll to see it. Leaving every finished job in the map for the rest of the
// process run made both progress maps grow with the number of videos ever
// transcoded. The timer deletes only its own entry, so a re-run for the same
// video is never erased by the previous run's expiry.
const PROGRESS_TERMINAL_TTL_MS = 15 * 60 * 1000
function setTerminalProgress<T>(map: Map<string, T>, key: string, entry: T, ttlMs = PROGRESS_TERMINAL_TTL_MS): void {
  map.set(key, entry)
  const timer = setTimeout(() => { if (map.get(key) === entry) map.delete(key) }, ttlMs)
  timer.unref?.()
}

const remuxJobs = new Map<string, Promise<boolean>>()
// Live children by video so a client disconnect can kill only its own remux.
const remuxProcs = new Map<string, ReturnType<typeof spawn>>()
// Remuxes are full-file copies: cap them independently of the short-lived pool
// jobs so a burst of ?remux=1 requests cannot monopolize every ffmpeg slot.
const REMUX_MAX_ACTIVE = 2
let remuxActive = 0
// Responses awaiting one remux job (several viewers can share it). The job is
// only cancelled once the last of them disconnects.
const remuxWaiters = new Map<string, Set<express.Response>>()

export function cancelRemux(videoId: string): void {
  const proc = remuxProcs.get(videoId)
  if (proc) {
    try { proc.kill() } catch { /* already gone */ }
  }
}

function trackRemuxWaiter(videoId: string, res: express.Response): (disconnected: boolean) => void {
  let waiters = remuxWaiters.get(videoId)
  if (!waiters) { waiters = new Set(); remuxWaiters.set(videoId, waiters) }
  waiters.add(res)
  let released = false
  return (disconnected: boolean) => {
    if (released) return
    released = true
    waiters!.delete(res)
    if (waiters!.size === 0) {
      remuxWaiters.delete(videoId)
      // Only a genuine disconnect cancels; a successful caller finishing its
      // range request must not kill the shared remux for a still-active viewer.
      if (disconnected) cancelRemux(videoId)
    }
  }
}

// Exported for the spawn-failure leak regression tests (ffmpeg-pool.test.cjs).
export function remuxToMp4(videoId: string, videoPath: string, durationSeconds: number | undefined): Promise<boolean> {
  const pending = remuxJobs.get(videoId)
  if (pending) return pending
  if (remuxActive >= REMUX_MAX_ACTIVE) return Promise.resolve(false)
  remuxActive++
  const job = (async () => {
    const outPath = getRemuxPath(videoId)
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return true
    fs.mkdirSync(REMUX_DIR, { recursive: true })
    const tmpPath = `${outPath}.tmp-${Date.now()}.mp4`
    // Dropped on the retry after a subtitle pass that the MP4 muxer rejects
    // (bitmap subtitles such as PGS/DVD cannot become mov_text).
    let withSubtitles = true
    const ok = await new Promise<boolean>(resolve => {
      let settled = false
      function finish(ok: boolean) {
        // `error` precedes `close` on a failed spawn; both reach this handler,
        // so releasing the shared ffmpeg slot twice would lift the cap.
        if (settled) return
        settled = true
        releaseFfmpegSlot()
        remuxProcs.delete(videoId)
        remuxActive--
        resolve(ok)
      }
      // Runs one ffmpeg attempt. The caller already holds a pool slot, and the
      // subtitle retry reuses it: acquiring a second slot per attempt would
      // leak one every time a bitmap-subtitle file is remuxed, and a handful
      // of those would starve every other ffmpeg job in the app.
      const spawnAttempt = () => {
        if (!ffmpegPath) { finish(false); return }
        let buffer = ''
        // Map every video and audio stream explicitly: the default stream
        // selection keeps only one of each, so a dual-language file lost its
        // second track on remux. Capital -map 0:V matters — ffmpeg reports
        // embedded cover art as a real "Video: mjpeg (attached pic)" stream,
        // so a lowercase 0:v muxes the poster in as a second video track.
        // Text subtitles come along as mov_text (the only subtitle format MP4
        // carries) — bitmap subtitles cannot be converted, so a failure retries
        // without them instead of losing the whole remux. Attachments and data
        // streams stay out on purpose; the MP4 muxer rejects them.
        const streamArgs = withSubtitles
          ? ['-map', '0:V', '-map', '0:a?', '-map', '0:s?', '-c', 'copy', '-c:s', 'mov_text']
          : ['-map', '0:V', '-map', '0:a?', '-sn', '-dn', '-c', 'copy']
        // faststart moves the index to the head so playback starts from the
        // first range request; -progress reports out_time for the UI.
        const proc = spawn(ffmpegPath, [
          '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
          '-i', toExternalPath(videoPath), ...streamArgs, '-movflags', '+faststart', '-f', 'mp4', toExternalPath(tmpPath),
        ], { windowsHide: true })
        trackFfmpegProcess(proc)
        remuxProcs.set(videoId, proc)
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
        proc.on('close', code => {
          // A failed spawn reaches `error` (which already settled the job)
          // *and* then `close`; the guard lives here at the entry — not only
          // inside finish() — so the subtitle retry can never re-spawn after
          // the job is over, racing the caller's tmp-file cleanup slot-free.
          if (settled) return
          if (code !== 0 && withSubtitles) {
            // The subtitle pass is the only new failure mode the remux can
            // hit: bitmap subtitles (PGS, DVD, DVB) have no mov_text form.
            // Retry once without them — losing subtitles beats losing playback.
            withSubtitles = false
            remuxProgress.set(videoId, { percent: 0, speed: null, running: true })
            console.log('[remux] subtitle pass failed, retrying without subtitles:', videoId)
            spawnAttempt()
            return
          }
          setTerminalProgress(remuxProgress, videoId, {
            percent: 100, speed: null, running: false,
            ...(code === 0 ? { done: true } : { error: `ffmpeg exited with code ${code}` }),
          })
          if (code === 0) enforceCacheLimitQuietly()
          finish(code === 0)
        })
        proc.on('error', err => {
          console.error('[ffmpeg spawn error]', err.message)
          remuxProgress.delete(videoId)
          finish(false)
        })
      }
      const launch = () => {
        if (!acquireFfmpegSlot()) {
          // The old uncapped defer let a burst of remuxes grow the wait list
          // without bound and starve every other ffmpeg user.
          if (!tryDeferFfmpegLaunch(launch)) {
            setTerminalProgress(remuxProgress, videoId, { percent: 0, speed: null, running: false, error: 'transcode queue is full' })
            finish(false)
          }
          return
        }
        spawnAttempt()
      }
      launch()
    })
    if (ok && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
      fs.renameSync(tmpPath, outPath)
      return true
    }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch { /* retried next request */ }
    return false
  })()
  remuxJobs.set(videoId, job)
  // The cleanup clone must not outlive the callers' handling: a rejection
  // here (renameSync, shutdown cancel) would otherwise be unhandled.
  void job.finally(() => remuxJobs.delete(videoId)).catch(() => {})
  return job
}
// --- Derived-cache access tracking + capacity eviction ---
// data/hls, data/remuxed and data/shots only ever grow on their own: a
// finished transcode is a full VOD worth GBs, and every browsed video
// accumulates 36 shots plus a thumbnail. Every access to an eviction-managed
// entry (manifest, segment, remux serve, shot view) bumps its mtime, so the
// filesystem itself carries the last-access record the LRU eviction needs.
// Auto thumbnails used to share the budget, but at ~20 KB apiece they are
// only ~170 MB library-wide while each regeneration is an ffmpeg pass per
// browsed card — they are census-only now, never evicted. Face crops are
// likewise NOT managed here: their bytes come from the face pipeline's
// detection thumbs and have no cheap re-derivation path.

// Serves count as cache access; a vanished entry is harmless.
function bumpCacheAccess(target: string): void {
  try {
    const now = new Date()
    fs.utimesSync(target, now, now)
  } catch { /* gone already — eviction will handle it */ }
}

export interface CacheEvictionResult { freedBytes: number; evicted: string[] }

// A failed eviction pass must never break the write that triggered it.
function enforceCacheLimitQuietly(): void {
  void enforceDerivedCacheLimit().catch(err => console.error('[cache-evict]', err))
}

// Removes caches whose owning record no longer exists: auto thumbnails for
// videos that left the library and face crops for deleted faces. The library
// snapshot is the keep-list (it already carries entries for temporarily
// offline scan paths and for subfolders the last walk could not read, while
// pruning removed scan paths), and user-chosen covers (.cover.jpg) and
// recently deleted videos are never touched so a recycle-bin restore keeps
// working. Only root reachability gates the pass (a locked subfolder must not
// look like "every video disappeared"): the probe is asynchronous, so a dead
// network share cannot stall the event loop while this pass runs after startup.
async function scanRootsReachable(scanPaths: string[]): Promise<boolean> {
  for (const scanPath of scanPaths) {
    try {
      const stat = await fs.promises.stat(scanPath)
      if (!stat.isDirectory()) return false
      const handle = await fs.promises.opendir(scanPath)
      await handle.close()
    } catch {
      return false
    }
  }
  return true
}

async function evictOrphanCaches(data: AppData): Promise<{ freedBytes: number; evicted: string[] }> {
  if (!(await scanRootsReachable(data.scanPaths))) return { freedBytes: 0, evicted: [] }
  const snapshot = readLibrarySnapshotRows()
  // A fresh database (or one whose snapshot was just cleared) is not evidence
  // that every cached file is an orphan.
  if (Object.keys(snapshot).length === 0) return { freedBytes: 0, evicted: [] }
  return evictOrphanCachesNow(data, snapshot)
}

async function evictOrphanCachesNow(
  data: AppData,
  snapshot: Record<string, unknown>,
): Promise<{ freedBytes: number; evicted: string[] }> {
  const keepVideos = new Set(Object.keys(snapshot))
  for (const record of getRecentlyDeleted()) keepVideos.add(record.videoId)
  const freed: string[] = []
  let freedBytes = 0
  const removeFile = async (filePath: string): Promise<void> => {
    try {
      const stat = await fs.promises.stat(filePath)
      await fs.promises.rm(filePath, { force: true })
      freedBytes += stat.size
      freed.push(path.basename(filePath))
    } catch { /* vanished or locked — retried next pass */ }
  }
  try {
    for (const name of await fs.promises.readdir(THUMB_DIR)) {
      // Only the automatic `<id>.jpg`; `<id>.cover.jpg` is a user choice.
      const match = /^(v_[a-z0-9]{1,16})\.jpg$/.exec(name)
      if (!match || keepVideos.has(match[1])) continue
      await removeFile(path.join(THUMB_DIR, name))
    }
  } catch { /* no thumbnails dir yet */ }
  const keepFaces = new Set(Object.keys(data.faces))
  try {
    for (const name of await fs.promises.readdir(FACES_DIR)) {
      if (!name.endsWith('.jpg')) continue
      if (keepFaces.has(name.slice(0, -'.jpg'.length))) continue
      await removeFile(path.join(FACES_DIR, name))
    }
  } catch { /* no faces dir yet */ }
  return { freedBytes, evicted: freed }
}

// Evicts least-recently-used cache entries per tier until each tier fits its
// own byte limit: hls tier dirs + remux twins under cacheLimitBytes, chapter
// shot dirs under shotsCacheLimitBytes. The split is the point — sharing one
// budget let a growing transcode cache evict nearly every shot while it
// hunted for bytes. User-chosen covers (.cover.jpg) are never touched, and
// entries for videos with a running live transcode or in-flight generation
// are skipped. 0 on a tier disables that tier's limit.
// `skipOrphans` exists for the boot pass: the orphan sweep probes every scan
// root, and even asynchronously it can wait out a dead network share's connect
// timeout before any cleanup happens. Once the server is listening the same
// sweep runs in the background.
// The walk is asynchronous on purpose: it used to run synchronously after
// every completed transcode, so a large cache meant a multi-second event-loop
// stall that froze unrelated requests (video streams included).
export function enforceDerivedCacheLimit(options: { skipOrphans?: boolean } = {}): Promise<CacheEvictionResult> {
  // Coalesce overlapping triggers (every finished transcode asks): run one
  // pass at a time and let every caller observe its result.
  if (cacheLimitPass) return cacheLimitPass
  cacheLimitPass = runCacheLimitPass(options).finally(() => { cacheLimitPass = null })
  return cacheLimitPass
}
let cacheLimitPass: Promise<CacheEvictionResult> | null = null

// /api/health needs a cheap view of the resident progress maps: a size that
// keeps climbing across a long run is the earliest sign of a leak, and it was
// previously invisible from outside the process.
export function getTranscodeRuntimeStats(): {
  hlsProgress: number
  remuxProgress: number
  activeHlsJobs: number
  activeRemuxJobs: number
} {
  let activeRemuxJobs = 0
  for (const entry of remuxProgress.values()) if (entry.running) activeRemuxJobs += 1
  return {
    hlsProgress: hlsProgress.size,
    remuxProgress: remuxProgress.size,
    activeHlsJobs: hlsJobs.size,
    activeRemuxJobs,
  }
}

async function runCacheLimitPass(options: { skipOrphans?: boolean }): Promise<CacheEvictionResult> {
  const data = loadData()
  const protectedVideos = new Set([...hlsJobs.values()].map(job => job.videoId))
  const isBusy = (videoId: string): boolean => protectedVideos.has(videoId)
    || shotJobs.has(videoId)

  const dirSize = async (dir: string): Promise<number> => {
    let bytes = 0
    const walk = async (d: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name)
        if (entry.isDirectory()) await walk(p)
        else { try { bytes += (await fs.promises.stat(p)).size } catch { /* vanished mid-walk */ } }
      }
    }
    try { await walk(dir) } catch { /* vanished mid-walk */ }
    return bytes
  }
  interface Candidate { path: string; bytes: number; mtime: number; videoId: string; hls: boolean }
  const transcodeCandidates: Candidate[] = []
  try {
    for (const entry of await fs.promises.readdir(HLS_DIR, { withFileTypes: true })) {
      const tier = entry.isDirectory() ? hlsDirTier(entry.name) : null
      if (!tier) continue
      const dir = path.join(HLS_DIR, entry.name)
      transcodeCandidates.push({ path: dir, bytes: await dirSize(dir), mtime: (await fs.promises.stat(dir)).mtimeMs, videoId: tier.videoId, hls: true })
    }
  } catch { /* no hls dir yet */ }
  try {
    for (const entry of await fs.promises.readdir(REMUX_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mp4')) continue
      const p = path.join(REMUX_DIR, entry.name)
      const stat = await fs.promises.stat(p)
      transcodeCandidates.push({ path: p, bytes: stat.size, mtime: stat.mtimeMs, videoId: entry.name.replace(/\.mp4$/, ''), hls: false })
    }
  } catch { /* no remux dir yet */ }
  const shotCandidates: Candidate[] = []
  try {
    for (const entry of await fs.promises.readdir(SHOTS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^v_[a-z0-9]{1,16}$/.test(entry.name)) continue
      const dir = path.join(SHOTS_DIR, entry.name)
      shotCandidates.push({ path: dir, bytes: await dirSize(dir), mtime: (await fs.promises.stat(dir)).mtimeMs, videoId: entry.name, hls: false })
    }
  } catch { /* no shots dir yet */ }

  const evictTier = async (candidates: Candidate[], limit: number): Promise<{ freedBytes: number; evicted: string[] }> => {
    const evicted: string[] = []
    let freedBytes = 0
    if (!(limit > 0)) return { freedBytes, evicted }
    let total = candidates.reduce((sum, c) => sum + c.bytes, 0)
    candidates.sort((a, b) => a.mtime - b.mtime)
    for (const candidate of candidates) {
      if (total <= limit) break
      if (isBusy(candidate.videoId)) continue
      try {
        await fs.promises.rm(candidate.path, { recursive: true, force: true })
      } catch { /* in use or gone — leave it for the next pass */ continue }
      total -= candidate.bytes
      freedBytes += candidate.bytes
      evicted.push(path.basename(candidate.path))
      if (candidate.hls) {
        for (const key of [...hlsProgress.keys()]) {
          if (key.startsWith(`${candidate.videoId}:`)) hlsProgress.delete(key)
        }
      }
    }
    return { freedBytes, evicted }
  }

  const transcode = await evictTier(transcodeCandidates, data.cacheLimitBytes ?? 0)
  const shots = await evictTier(shotCandidates, data.shotsCacheLimitBytes ?? 0)
  // Orphans are removed regardless of the byte limits: they belong to records
  // that no longer exist, so keeping them only grows the cache forever.
  const orphans = options.skipOrphans ? { freedBytes: 0, evicted: [] as string[] } : await evictOrphanCaches(data)
  const freedBytes = transcode.freedBytes + shots.freedBytes + orphans.freedBytes
  if (freedBytes > 0) resetCacheStatsMemo()
  return { freedBytes, evicted: [...transcode.evicted, ...shots.evicted, ...orphans.evicted] }
}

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
const HLS_SEGMENT_SECONDS = 4
let hlsIdleMs = 90_000
// A job started ahead of any viewer ("提前预转") only proves its worth if the
// encoder gets long enough to finish (or at least to fill the first
// segments), so it survives a longer stretch without traffic than a job
// somebody is watching. A live request takes it over and puts it back on the
// normal watch clock.
let hlsPrewarmIdleMs = 10 * 60_000
// Concurrent live transcodes are capped separately from the global ffmpeg
// pool: HLS jobs run for the whole video, so two dedicated slots keep several
// viewers served while thumbnails, probes and the convert queue keep their
// share of the pool. Requests beyond the cap first evict jobs nobody has
// been watching for a while, then answer 503.
const HLS_MAX_CONCURRENT = 2
// One ladder job is three encoders. Two jobs' worth of hardware sessions is
// fine; six simultaneous libx264 transcodes fall behind realtime, so a
// software-only server gets a single slot instead of stacking them.
const HLS_SOFTWARE_MAX_CONCURRENT = 1
const HLS_EVICT_IDLE_MS = 30_000

// The cap follows the encoder that will actually run: an explicit libx264
// preference or a probe that found no hardware encoder means one ladder at a
// time. Before the probe settles the default cap applies; the plan is built
// (and may fall back) inside the job anyway.
function hlsMaxConcurrent(): number {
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
function softwareLadderBudget(): number {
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
const HLS_MAX_VARIANTS = 16
const HLS_MAX_AUDIO_TRACKS = 6
// ffmpeg caps the ladder at 4 video outputs and the source at 6 audio tracks,
// so 16 slots is already generous; the route accepts 0–15 to keep old
// playlists working.
function parseHlsVariant(raw: unknown): number | null {
  const match = /^v(\d{1,2})$/.exec(String(raw))
  if (!match) return null
  const index = Number(match[1])
  return index >= 0 && index < HLS_MAX_VARIANTS ? index : null
}
// One job per video now: every audio rendition is encoded by the same run, so
// the audio ordinal is no longer part of the identity. It is still accepted on
// the query string (`?a=N`) so a page loaded before the upgrade keeps working.
function parseHlsAudio(raw: unknown): number {
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 && value <= 15 ? value : 0
}
const hlsJobKey = (videoId: string) => `${videoId}:ladder`

export interface HlsProgress { percent: number; speed: number | null; running: boolean; done?: boolean; error?: string; degraded?: boolean }
const hlsProgress = new Map<string, HlsProgress>()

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
const hlsJobs = new Map<string, HlsJob>()

// Discovered audio-stream count per video, filled by the probe that starts a
// ladder and dropped on invalidation. The fingerprint records it on disk, so a
// cached ladder can be validated after a restart without probing.
const hlsAudioTrackCounts = new Map<string, number>()

// A source whose live transcode died inside ffmpeg (corrupt container, dead
// stream) fails identically on every immediate retry — and every retry is a
// full transcode attempt that the fallback panel button and hls.js manifest
// retries will happily trigger again. Cool the video+tier down instead.
// Abandonments (idle, eviction, shutdown) carry an abortReason and never land
// in the cooldown; a later success clears it.
const HLS_FAILURE_COOLDOWN_MS = 10 * 60 * 1000
const hlsFailureCooldowns = new Map<string, { at: number; error: string }>()

function activeHlsFailureCooldown(key: string): { at: number; error: string } | null {
  const entry = hlsFailureCooldowns.get(key)
  if (!entry) return null
  if (Date.now() - entry.at > HLS_FAILURE_COOLDOWN_MS) {
    hlsFailureCooldowns.delete(key)
    return null
  }
  return entry
}

function hlsMasterPath(videoId: string): string {
  return path.join(getHlsRootDir(videoId), 'master.m3u8')
}

function hlsVariantPlaylistPath(videoId: string, index: number): string {
  return path.join(getHlsRootDir(videoId), `v${index}`, 'index.m3u8')
}

// A completed ladder is a self-contained VOD: ffmpeg writes #EXT-X-ENDLIST to
// every variant playlist once the whole source has been converted, so the
// highest tier is representative.
function hlsLadderCompleted(videoId: string): boolean {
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
const HLS_CACHE_VERSION = 3
const HLS_FINGERPRINT_FILE = 'source.json'
// Bump whenever the rung policy changes: old ladders then fail the fingerprint
// check and are rebuilt instead of serving a layout the player no longer expects.
// v2 ("one run per audio track") ladders are invalid by version alone.
const HLS_LADDER_POLICY = 'shared-audio-v1'

interface HlsSourceFingerprint {
  version: number
  size: number
  mtimeMs: number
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

function expectedHlsFingerprint(srcPath: string, audioTracks: number): HlsSourceFingerprint | null {
  try {
    const stat = fs.statSync(srcPath)
    const data = loadData()
    return {
      version: HLS_CACHE_VERSION,
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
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

function readHlsFingerprint(dir: string): HlsSourceFingerprint | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, HLS_FINGERPRINT_FILE), 'utf8')) as Partial<HlsSourceFingerprint>
    if (parsed.version !== HLS_CACHE_VERSION
      || typeof parsed.size !== 'number' || typeof parsed.mtimeMs !== 'number'
      || typeof parsed.encoder !== 'string' || typeof parsed.quality !== 'number'
      || typeof parsed.softwareRungs !== 'number' || typeof parsed.audioTracks !== 'number'
      || typeof parsed.ladder !== 'string') return null
    return parsed as HlsSourceFingerprint
  } catch {
    return null
  }
}

function sameFingerprint(actual: HlsSourceFingerprint | null, expected: HlsSourceFingerprint | null): boolean {
  if (!actual || !expected) return false
  return actual.version === expected.version
    && actual.size === expected.size
    && actual.mtimeMs === expected.mtimeMs
    && actual.encoder === expected.encoder
    && actual.quality === expected.quality
    && actual.softwareRungs === expected.softwareRungs
    && actual.audioTracks === expected.audioTracks
    && actual.ladder === expected.ladder
}

// How many audio renditions the ladder for this video carries. The source is
// probed once per play and the count lives only in memory (the fingerprint on
// disk records it), so this never blocks a request on ffmpeg: an unknown count
// reads as "one track", which is exactly what every single-audio source has.
function audioTrackCountFor(videoId: string): number {
  return hlsAudioTrackCounts.get(videoId) ?? 1
}

// True when the ladder directory (finished or still running) belongs to the
// source file and settings as they are right now.
function hlsFingerprintStillValid(videoId: string, srcPath: string): boolean {
  return sameFingerprint(
    readHlsFingerprint(getHlsRootDir(videoId)),
    expectedHlsFingerprint(srcPath, audioTrackCountFor(videoId)),
  )
}

function writeHlsFingerprint(dir: string, srcPath: string, audioTracks: number): void {
  const fingerprint = expectedHlsFingerprint(srcPath, audioTracks)
  if (!fingerprint) return
  try { fs.writeFileSync(path.join(dir, HLS_FINGERPRINT_FILE), JSON.stringify(fingerprint)) } catch { /* best effort */ }
}

function touchHlsActivity(videoId: string): void {
  const job = hlsJobs.get(hlsJobKey(videoId))
  if (job) job.lastActivity = Date.now()
}

// Wipes the only state a finished-but-never-completed run can leave: a
// directory whose EVENT playlists have no ENDLIST. Called before a fresh
// transcode starts and once at server startup.
function removeUnfinishedHlsDir(videoId: string): void {
  try { fs.rmSync(getHlsRootDir(videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  hlsProgress.delete(hlsJobKey(videoId))
}

function settleHlsJob(job: HlsJob, ok: boolean, error?: string): void {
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

function abandonHlsJob(job: HlsJob, reason: string): void {
  if (job.settled) return
  job.abortReason = reason
  try { job.proc?.kill() } catch { /* already gone */ }
  // When no process was ever spawned (still waiting for a pool slot) nobody
  // else settles the job; with one, the close handler carries the reason.
  if (!job.launched) settleHlsJob(job, false, reason)
}

function startHlsTranscode(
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

// --- Prewarming ("提前预转") ---
// The live transcode already plays while it encodes (the EVENT playlist grows
// behind the viewer), but it only starts when the player asks for the master
// playlist — on a slow software encoder the first segment arrives seconds
// later, and a file the viewer never gets past the opening credits costs the
// same CPU as the whole movie.
//
// The prewarm starts exactly the same job one step earlier, so a viewer that
// arrives later joins the segments already on disk instead of waiting for the
// encoder. It is strictly opportunistic: it never queues behind live traffic,
// it is dropped when a real viewer needs the slot, and it expires on its own
// when nobody joins it.

// Codecs every mainstream browser plays from a <video> element. These never
// need a live transcode, so the prewarm skips them instead of burning CPU.
// (Mirrored in src/lib/types.ts — the client uses the same list to decide
// whether asking for a prewarm is worth the round trip at all.)
const BROWSER_NATIVE_CODECS = new Set(['h264', 'avc1', 'av1', 'vp8', 'vp9'])

export type HlsPrewarmReason =
  | 'started'
  | 'running'
  | 'cached'
  | 'native'
  | 'busy'
  | 'unknown-codec'
  | 'missing'

export interface HlsPrewarmResult {
  started: boolean
  reason: HlsPrewarmReason
  videoId: string
}

// Starts the ladder for a video ahead of its first viewer. `codecHint` is the
// codec the client already knows (its card shows it); the server falls back
// to its own metadata and, without a codec, declines rather than probing:
// guessing wrong would transcode a file the browser plays perfectly well.
export function prewarmHlsTranscode(
  videoId: string,
  srcPath: string,
  durationSeconds: number | undefined,
  codecHint?: string,
): HlsPrewarmResult {
  const key = hlsJobKey(videoId)
  // Somebody is already transcoding this file: their run is the prewarm.
  if (hlsJobs.has(key)) return { started: false, reason: 'running', videoId }
  if (!fs.existsSync(srcPath)) return { started: false, reason: 'missing', videoId }
  ensureFreshHlsState(videoId, srcPath)
  if (hlsLadderCompleted(videoId) && hlsFingerprintStillValid(videoId, srcPath)) {
    return { started: false, reason: 'cached', videoId }
  }
  const codec = (loadData().videoMeta[videoId]?.codec ?? codecHint ?? '').toLowerCase()
  if (!codec) return { started: false, reason: 'unknown-codec', videoId }
  if (BROWSER_NATIVE_CODECS.has(codec)) return { started: false, reason: 'native', videoId }
  // Do not take a slot a viewer may need: on a software-only machine there is
  // exactly one, and a head start is worth less than a stream that starts now.
  if (hlsJobs.size >= hlsMaxConcurrent()) return { started: false, reason: 'busy', videoId }
  startHlsTranscode(videoId, srcPath, durationSeconds, { prewarm: true })
  return { started: true, reason: 'started', videoId }
}

// A directory left behind by a crashed server or an abandoned run holds an
// EVENT playlist that can never finish — wipe it so a fresh play re-transcodes.
// Finished ladders survive only while their source fingerprint still matches.
function ensureFreshHlsState(videoId: string, srcPath: string): void {
  if (hlsJobs.has(hlsJobKey(videoId))) return
  if (!fs.existsSync(getHlsRootDir(videoId))) return
  if (!hlsLadderCompleted(videoId)) {
    removeUnfinishedHlsDir(videoId)
    return
  }
  if (!hlsFingerprintStillValid(videoId, srcPath)) removeUnfinishedHlsDir(videoId)
}

function castToken(raw: unknown): string {
  return typeof raw === 'string' ? raw : ''
}

// Appends the cast token to every URI a playlist emits. The token must travel
// on segments too: a TV resolves them itself and never carries the session
// cookie. Audio is part of the master playlist now, so no selector needs to be
// re-attached — a rendition URI is already a distinct path.
function appendHlsToken(text: string, token = ''): string {
  if (!token) return text
  const query = `token=${encodeURIComponent(token)}`
  const append = (target: string) => `${target}${target.includes('?') ? '&' : '?'}${query}`
  return text
    .split('\n')
    .map(line => {
      const uri = line.trim()
      if (!uri) return line
      if (uri.startsWith('#')) {
        // EXT-X-MEDIA carries its URI inside the tag.
        return line.replace(/URI="([^"]+)"/g, (_match, target: string) => `URI="${append(target)}"`)
      }
      if (/^(?:https?:)?\/\//i.test(uri)) return line
      return append(uri)
    })
    .join('\n')
}

async function answerHlsMaster(res: express.Response, videoId: string, token = ''): Promise<void> {
  bumpCacheAccess(getHlsRootDir(videoId))
  // The master is written once, before the first segment; reading it can still
  // race that write, so retry briefly before giving up.
  for (let attempt = 0; ; attempt++) {
    try {
      // ffmpeg writes the variant URIs with Windows separators on Windows.
      // Browsers resolve them as URLs, where a backslash is not a separator.
      const text = appendHlsToken(
        fs.readFileSync(hlsMasterPath(videoId), 'utf8').replace(/\\/g, '/'),
        token,
      )
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': Buffer.byteLength(text),
        // Manifests change while the transcode runs; segments carry their own
        // immutable caching, so a manifest must never be cached.
        'Cache-Control': 'no-store',
      })
      res.end(text)
      return
    } catch {
      if (attempt >= 2) {
        res.status(404).json({ success: false, error: 'The HLS stream for this video is not ready' })
        return
      }
      await new Promise(resolve => setTimeout(resolve, 60))
    }
  }
}

async function requestHlsMaster(res: express.Response, videoId: string, token = ''): Promise<void> {
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const key = hlsJobKey(videoId)
  // A run started under the old bytes/settings cannot be trusted either: stop
  // it before the checks below, which would otherwise just join it. The stamp
  // is written by the planning stage, after the probe that counts the audio
  // tracks — a brand-new job may legitimately have no stamp yet (a second
  // viewer arriving during that window must not abandon the first one's run).
  const runningJob = hlsJobs.get(key)
  if (runningJob
    && readHlsFingerprint(getHlsRootDir(videoId)) !== null
    && !hlsFingerprintStillValid(videoId, resolved.path)) {
    abandonHlsJob(runningJob, 'The source file or the transcode settings changed')
  }
  ensureFreshHlsState(videoId, resolved.path)
  if (hlsLadderCompleted(videoId)) {
    await answerHlsMaster(res, videoId, token)
    return
  }
  // A recent genuine failure (ffmpeg died on the source) blocks immediate
  // restarts — the retry would burn a transcode slot to fail the same way.
  const cooled = activeHlsFailureCooldown(key)
  if (cooled && !hlsJobs.has(key)) {
    res.status(503).json({
      success: false,
      error: `Live transcoding of this video failed recently (${cooled.error}). Retry is paused for a few minutes — the source file may be corrupt or unreadable.`,
    })
    return
  }
  // Concurrency cap: a viewer joining an EXISTING job must never be refused —
  // startHlsTranscode reuses the same key, so there is no extra transcode. Only
  // a genuinely new key competes for the slot budget, which shrinks to one on
  // software encoders (see hlsMaxConcurrent).
  const maxConcurrent = hlsMaxConcurrent()
  if (!hlsJobs.has(key) && hlsJobs.size >= maxConcurrent) {
    const idle = [...hlsJobs.values()]
      .filter(job => Date.now() - job.lastActivity > HLS_EVICT_IDLE_MS)
      .sort((a, b) => a.lastActivity - b.lastActivity)
    for (const job of idle.slice(0, hlsJobs.size - maxConcurrent + 1)) {
      abandonHlsJob(job, 'Evicted: concurrent live-transcode limit')
    }
    // A prewarmed job nobody joined is the cheapest thing to give up: it
    // holds a transcode slot that a real viewer needs right now. Dropping it
    // frees the slot — the viewer starts its own run, which is no worse than
    // the wait it would have faced anyway.
    const prewarmed = [...hlsJobs.values()]
      .filter(job => job.prewarm && job.manifestWaiters === 0)
      .sort((a, b) => a.lastActivity - b.lastActivity)
    for (const job of prewarmed) {
      if (hlsJobs.size < maxConcurrent) break
      abandonHlsJob(job, 'Preempted by a live playback request')
    }
    if (hlsJobs.size >= maxConcurrent) {
      res.status(503).json({
        success: false,
        error: `Too many concurrent live transcodes (limit ${maxConcurrent}) — try again in a moment`,
      })
      return
    }
  }
  const duration = loadData().videoMeta[videoId]?.duration
  const job = startHlsTranscode(videoId, resolved.path, duration)
  // A viewer is here: this is no longer a head start but a live stream, so
  // the job goes back on the normal watch clock.
  job.prewarm = false
  job.manifestWaiters += 1
  try {
    touchHlsActivity(videoId)
    // A player that navigates away while this request still waits for the first
    // segment must not keep the job alive: the 200ms touch below would otherwise
    // refresh the idle clock for the full 30 seconds and hold one of the two HLS
    // slots for nobody. `close` also fires on an aborted fetch — the response is
    // only ended on the answer paths, so `writableEnded` distinguishes them.
    let clientGone = res.destroyed
    res.on('close', () => { if (!res.writableEnded) clientGone = true })
    // Gate the first answer on the first finished segment: a master playlist
    // whose variants list no segments sends the player into a stall-retry loop.
    // The settled check comes second — a short source can legitimately finish
    // before this poll notices, which is just a completed VOD.
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (clientGone) {
        // Only when the last waiter leaves: another client may be waiting on
        // the same job and killing it would 503 a viewer who is still here.
        if (job.manifestWaiters <= 1) abandonHlsJob(job, 'Client disconnected before the stream started')
        return
      }
      // Re-read runId every tick: a hardware-encoder failure swaps it when the
      // software fallback relaunches (rotateAttemptId), and a cached path here
      // would wait forever on a segment the new run will never write. v0 is the
      // highest tier, encoded first in the same pass as the others.
      const firstSegment = path.join(job.dir, 'v0', `seg${job.runId}_00000.ts`)
      if (fs.existsSync(firstSegment)) {
        await answerHlsMaster(res, videoId, token)
        return
      }
      // The player is right here waiting for the stream — that is activity too,
      // or a slow-to-start run would be abandoned mid-startup.
      touchHlsActivity(videoId)
      if (job.settled) {
        const reason = hlsProgress.get(key)?.error ?? 'The live transcode could not start'
        res.status(503).json({ success: false, error: reason })
        return
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    res.status(503).json({ success: false, error: 'The live transcode is still starting' })
  } finally {
    job.manifestWaiters -= 1
  }
}
async function writeThumbnailFrame(videoPath: string, seekPos: number | null, outPath: string, width = THUMB_WIDTH, priority: FfmpegPriority = 'foreground', encode: 'jpeg' | 'webp' = 'jpeg'): Promise<boolean> {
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
// --- Random preview screenshots ---
const SHOT_COUNT = 36
const SHOT_WIDTH = 1280
type ShotGeneration = { times: number[]; mode: 'scene' | 'random' } | null
const shotJobs = new Map<string, Promise<ShotGeneration>>()

function getShotsDir(videoId: string): string {
  return path.join(SHOTS_DIR, videoId)
}

function getShotMetaPath(videoId: string): string {
  return path.join(getShotsDir(videoId), 'meta.json')
}

// Screenshots are WebP (~30% smaller than the JPEGs older builds wrote).
// Both extensions are resolved on read so an existing jpg cache keeps working
// until the next regeneration, and a mixed cache can never 404.
function shotFileName(index: number): string {
  return `${index}.webp`
}

function findShotFile(videoId: string, index: number): string | null {
  const dir = getShotsDir(videoId)
  for (const name of [shotFileName(index), `${index}.jpg`]) {
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function randomShotTimes(duration: number): number[] {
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
const SCENE_THRESHOLD = 0.4
// Continuous camera recordings rarely produce hard cuts; a single lonely cut
// makes no chapter, so anything below two cuts falls back to random shots.
const SCENE_MIN_CUTS = 2

async function detectSceneCutTimes(videoPath: string, priority: FfmpegPriority = 'foreground'): Promise<number[] | null> {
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

async function generateShots(video: VideoInfo, options: { scene: boolean }, priority: FfmpegPriority = 'foreground'): Promise<ShotGeneration> {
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
function capShotTimes(times: number[]): number[] {
  if (times.length <= SHOT_COUNT) return times
  const picked: number[] = []
  for (let i = 0; i < SHOT_COUNT; i++) {
    picked.push(times[Math.round(i * (times.length - 1) / (SHOT_COUNT - 1))])
  }
  return [...new Set(picked)]
}

async function captureShot(videoPath: string, seekPos: number, outPath: string, priority: FfmpegPriority = 'foreground'): Promise<boolean> {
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

async function regenerateShots(video: VideoInfo): Promise<ShotGeneration> {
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
const sceneUpgradeQueue: string[] = []
const sceneUpgradeQueued = new Set<string>()
let sceneUpgradeRunning = false

function enqueueSceneUpgrade(videoId: string): void {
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

function runSceneUpgrades(): void {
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

function listShots(videoId: string, times: number[]): Array<{ index: number; url: string; time: number }> {
  const shots: Array<{ index: number; url: string; time: number }> = []
  times.forEach((time, i) => {
    if (findShotFile(videoId, i + 1)) {
      shots.push({ index: i + 1, url: `/api/shots/${videoId}/${i + 1}`, time })
    }
  })
  return shots
}

function readShotsVersion(videoId: string): number {
  try {
    const meta = JSON.parse(fs.readFileSync(getShotMetaPath(videoId), 'utf-8'))
    return typeof meta.generatedAt === 'number' ? meta.generatedAt : 0
  } catch {
    return 0
  }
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
const MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024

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
// Pollable remux progress for the player's "Preparing a compatible stream"
// overlay. Silent while no remux is running.
app.get('/api/videos/:videoId/remux-progress', (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const progress = remuxProgress.get(videoId) ?? { percent: 0, speed: null, running: false }
  res.json({ success: true, data: progress })
})
// --- On-demand transcode: a legacy-codec video becomes a browser-playable
// H.264 copy written next to the source file as "<name> (web).mp4" ---

const CONVERT_SUFFIX = ' (web).mp4'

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

const convertPending: ConvertQueueItem[] = []
let convertCurrent: ConvertQueueItem | null = null
let convertRunning = false
// Failed conversions stay listed until a retry succeeds or the video becomes
// ineligible; the queue indicator surfaces them with a retry action.
const convertFailures: Array<{ videoId: string; name: string; reason: string; at: number }> = []

const CONVERT_QUEUE_KIND = 'convert-queue'

// Queue membership is journaled at job boundaries (enqueue / start / finish),
// never from the progress callback. A force-killed server used to forget the
// whole queue; the next start now resumes it instead of leaving the floating
// indicator to silently disappear.
function persistConvertQueue(): void {
  if (!convertCurrent && convertPending.length === 0) {
    clearJob(CONVERT_QUEUE_KIND)
    return
  }
  journalJob(CONVERT_QUEUE_KIND, { current: convertCurrent, pending: convertPending })
}

function enqueueConvert(item: ConvertQueueItem): void {
  fs.mkdirSync(path.dirname(item.tmpPath), { recursive: true })
  const failureIndex = convertFailures.findIndex(entry => entry.videoId === item.videoId)
  if (failureIndex >= 0) convertFailures.splice(failureIndex, 1)
  convertPending.push(item)
  persistConvertQueue()
  pumpConvertQueue()
}

function pumpConvertQueue(): void {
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
// --- Offline prepared copies ---
// The offline-download flow may need a browser-friendly transcode of a
// source the client cannot decode. It reuses the convert queue with an
// offline item: the product stays in data/convert (never becomes a library
// entry), is excluded from the boot-time tmp sweep through this list, and
// is served (and later deleted) through the manager-only endpoints below.
const OFFLINE_READY_FILE = path.join(DATA_DIR, 'convert', 'offline-ready.json')
const offlineReadyName = (videoId: string) => `${videoId}.offline.mp4`
const offlineReadyPath = (videoId: string) => path.join(DATA_DIR, 'convert', offlineReadyName(videoId))

function readOfflinePrepared(): Set<string> {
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

function writeOfflinePrepared(ids: string[]): void {
  try {
    fs.mkdirSync(path.dirname(OFFLINE_READY_FILE), { recursive: true })
    fs.writeFileSync(OFFLINE_READY_FILE, JSON.stringify(ids))
  } catch (err) {
    console.error('[offline-prepare] persisting the ready list failed:', err instanceof Error ? err.message : err)
  }
}

function rememberOfflinePrepared(videoId: string): void {
  const raw = (() => {
    try { return JSON.parse(fs.readFileSync(OFFLINE_READY_FILE, 'utf8')) as unknown } catch { return [] }
  })()
  const ids = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []
  if (!ids.includes(videoId)) {
    ids.push(videoId)
    writeOfflinePrepared(ids)
  }
}

function forgetOfflinePrepared(videoId: string): void {
  const raw = (() => {
    try { return JSON.parse(fs.readFileSync(OFFLINE_READY_FILE, 'utf8')) as unknown } catch { return [] }
  })()
  const ids = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []
  writeOfflinePrepared(ids.filter(entry => entry !== videoId))
}


// Offline-prepare: queue a browser-friendly transcode of this video into
// data/convert (manager-only — it occupies background ffmpeg slots). The
// strategy (original vs transcode) is the client's decision; this endpoint
// just executes and reports.
app.post('/api/videos/:videoId/offline-prepare', (req, res) => {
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

function convertQueueSnapshot() {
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

// Validation shared by the single and batch convert endpoints: returns the
// queue item, or the reason the video cannot be converted.
async function buildConvertItem(data: AppData, videoId: string): Promise<ConvertQueueItem | string> {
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
const ENCODER_REFRESH_COOLDOWN_MS = 30_000
let encoderRefreshAt = 0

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
})// --- Random preview screenshots ---
async function handleShotsGeneration(req: express.Request, res: express.Response, regenerate: boolean) {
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
function readCachedShots(videoId: string): { times: number[]; mode: 'scene' | 'random' } | null {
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

function shotsResponse(videoId: string, generation: { times: number[]; mode: 'scene' | 'random' }) {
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

// The startup sweep and shutdown kill live here because the HLS state they
// touch is module-private; the entry point calls them at the same spots the
// single-file version did.
// One ladder directory per video: `<id>`. Alternate-audio directories
// (`<id>-a<n>`) belong to the pre-shared-audio builds, and per-tier directories
// (`<id>-p720`) to even older ones. Neither can be served any more, so the
// sweep removes them instead of leaving gigabytes of stale segments behind.
function hlsDirTier(name: string): { videoId: string } | null {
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
let streamShuttingDown = false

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

// Test-fixture drain: waits out every ffmpeg-backed job this module can have
// in flight — live transcodes, shot generation, thumbnails — plus the shared
// probe jobs in core/media. Fixtures await this before closing the database,
// so a verdict that lands late never writes against a closed handle (or a
// half-renamed file on Windows, which locks the fixture directory while any
// writer is alive).
export async function waitMediaJobsIdle(): Promise<void> {
  stopAllHlsJobs()
  await waitHlsIdle()
  const settleJobs = (jobs: Map<string, Promise<unknown>>): Promise<void> =>
    Promise.allSettled([...jobs.values()]).then(() => {})
  await settleJobs(thumbJobs)
  await settleJobs(shotJobs)
  await waitProbeJobsIdle()
  // The settles above can themselves have queued follow-up work (a thumbnail
  // regenerating after its probe answered); one more pass catches it.
  await settleJobs(thumbJobs)
  await settleJobs(shotJobs)
}