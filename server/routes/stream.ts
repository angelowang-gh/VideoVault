import fs from 'fs'
import { app } from '../app'
import { loadData } from '../core/data'
import { getRemuxPath } from '../core/paths'
import { lookupVideoRaw } from '../core/scan'
import { streamFile, parseRangeHeader, captureProbeMeta, waitProbeJobsIdle } from '../core/media'
import { clientKey, isTrustedWriteRequest } from '../core/access'
import { createCastToken } from '../core/auth'
import {
  planLiveTranscode,
  planLiveLadder,
  planLadderTiers,
  type LiveTranscodeInput,
  type LiveTranscodePlan,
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
// --- Split modules (pure moves; route registration order preserved) ---
import './stream/subtitles'
import './stream/hls-playlist'
import './stream/thumbnails'
import './stream/remux'
import './stream/offline'
import './stream/convert'
import './stream/shots'
import { remuxLimiter, REMUX_EXTENSIONS, LEGACY_VIDEO_CODECS, trackRemuxWaiter, remuxToMp4 } from './stream/remux'
import { bumpCacheAccess } from './stream/cache'
import { thumbJobs } from './stream/thumbnails'
import { shotJobs } from './stream/shots'
import { stopAllHlsJobs, waitHlsIdle } from './stream/hls'

// Public surface unchanged: server/index.ts, routes/library.ts and
// routes/health.ts keep importing these names from './stream'.
export { remuxToMp4, cancelRemux } from './stream/remux'
export { enforceDerivedCacheLimit, getTranscodeRuntimeStats, type CacheEvictionResult } from './stream/cache'
export { ensureThumbnail } from './stream/thumbnails'
export { ensureShots } from './stream/shots'
export { restoreConvertQueue, runTranscode, convertQueueDepth, type ConvertQueueItem } from './stream/convert'
export { cleanupStaleHlsDirs, markShutdown, killAllHlsTranscodes, setHlsIdleMs, setHlsPrewarmIdleMs,
  stopAllHlsJobs, waitHlsIdle, seedLiveHlsJobForTests, removeHlsJobForTests,
  type HlsQuality, type HlsProgress, type HlsJob } from './stream/hls'
export { prewarmHlsTranscode, type HlsPrewarmReason, type HlsPrewarmResult } from './stream/hls-playlist'

// The signed-in browser asks for a token before handing a media URL to a TV.
// The token is bound to this video and to a two-hour lifetime; the stream and
// thumbnail routes accept it when the session cookie cannot travel. Minting is
// a write for the same reason every other one is: with no password set a
// foreign page could otherwise mint tokens from a LAN visitor's browser — it
// cannot read the answer, so this is defence in depth, not the whole door.
app.post('/api/videos/:videoId/cast-token', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Cast tokens are only available to the host machine or same-origin clients' })
    return
  }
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
