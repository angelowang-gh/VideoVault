import fs from 'fs'
import path from 'path'
import express from 'express'
import { app } from '../../app'
import { loadData } from '../../core/data'
import { HLS_DIR, getHlsRootDir } from '../../core/paths'
import { lookupVideoRaw } from '../../core/scan'
import { streamFile } from '../../core/media'
import { clientKey, isTrustedWriteRequest } from '../../core/access'
import { createRateLimiter } from '../../core/rate-limit'

// Cross-module wiring (symbols moved with their owning state).
import { bumpCacheAccess } from './cache'
import { abandonHlsJob, activeHlsFailureCooldown, HLS_EVICT_IDLE_MS, hlsFingerprintStillValid, hlsJobKey, hlsJobs, hlsLadderCompleted, hlsMasterPath, hlsMaxConcurrent, hlsProgress, parseHlsAudio, parseHlsVariant, readHlsFingerprint, removeUnfinishedHlsDir, startHlsTranscode, touchHlsActivity } from './hls'
export const hlsManifestLimiter = createRateLimiter({ capacity: 20, refillPerSecond: 2 })
// Prewarming starts an ffmpeg job ahead of any viewer, so it gets a tighter
// budget than the manifest route (which the player legitimately retries).
export const hlsPrewarmLimiter = createRateLimiter({ capacity: 6, refillPerSecond: 0.5 })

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
//
// The handler never reads a body, so without a same-origin check a cross-site
// form POST (no content type, no preflight) could start an encoder run on
// every LAN visitor's host. The proof comes before the budget: a rejected
// request must not be able to drain a real viewer's bucket. Viewer role stays
// enough — the manifest GET below starts the identical job for any viewer.
app.post('/api/videos/:videoId/hls-prewarm', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Transcode prewarming is only available to the host machine or same-origin clients' })
    return
  }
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
export const BROWSER_NATIVE_CODECS = new Set(['h264', 'avc1', 'av1', 'vp8', 'vp9'])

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
export function ensureFreshHlsState(videoId: string, srcPath: string): void {
  if (hlsJobs.has(hlsJobKey(videoId))) return
  if (!fs.existsSync(getHlsRootDir(videoId))) return
  if (!hlsLadderCompleted(videoId)) {
    removeUnfinishedHlsDir(videoId)
    return
  }
  if (!hlsFingerprintStillValid(videoId, srcPath)) removeUnfinishedHlsDir(videoId)
}

export function castToken(raw: unknown): string {
  return typeof raw === 'string' ? raw : ''
}

// Appends the cast token to every URI a playlist emits. The token must travel
// on segments too: a TV resolves them itself and never carries the session
// cookie. Audio is part of the master playlist now, so no selector needs to be
// re-attached — a rendition URI is already a distinct path.
export function appendHlsToken(text: string, token = ''): string {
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

export async function answerHlsMaster(res: express.Response, videoId: string, token = ''): Promise<void> {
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

export async function requestHlsMaster(res: express.Response, videoId: string, token = ''): Promise<void> {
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
