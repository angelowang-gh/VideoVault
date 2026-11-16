import fs from 'fs'
import ffmpegPath from 'ffmpeg-static'
import { app } from '../app'
import { DATA_DIR } from '../core/paths'
import { hasPassword, requestAuthenticated } from '../core/auth'
import { clientKey, isLocalControlRequest } from '../core/access'
import { createRateLimiter } from '../core/rate-limit'
import { getDatabaseHealth, getBackupHealth, getLastDiskFullAt, loadData } from '../core/data'
import { scanPathsHealthCached } from '../core/scan'
import { getFacePipelineStatus } from '../core/face-pipeline'
import { getMetaBackfillStatus } from '../core/meta-backfill'
import { hasFaceModels } from '../core/face-engine'
import { activeFfmpegCount, decodeFailureCount, isFfmpegQueueFull, runFfmpegCapture } from '../core/media'
import { getTranscodeRuntimeStats } from './stream'

// ffmpeg-static only promises a path; a broken install (deleted binary,
// quarantined by antivirus) would still report "available". Actually running
// `-version` — cheap, and cached for a minute so monitor polling does not
// spawn-storm — turns that into a real signal.
type FfmpegVersionCheck = { outcome: 'ok' | 'failed' | 'timeout' | 'busy'; checkedAt: number }
let ffmpegVersionCache: FfmpegVersionCheck | null = null
const FFMPEG_VERSION_CACHE_MS = 60 * 1000

// The full report does a database write probe, a statfs, queue snapshots and a
// (cached) folder census. A monitor polls every few seconds; a script could
// otherwise hammer it and starve the ffmpeg pool. Rate-limit per client with
// the same bucketing model as every other protected GET route.
const healthLimiter = createRateLimiter({ capacity: 30, refillPerSecond: 2 })

async function checkFfmpegVersion(): Promise<FfmpegVersionCheck> {
  if (ffmpegVersionCache && Date.now() - ffmpegVersionCache.checkedAt < FFMPEG_VERSION_CACHE_MS) {
    return ffmpegVersionCache
  }
  // Through the shared ffmpeg pool: `-version` is trivial, but spawning it
  // outside the pool made a polling monitor able to run alongside every
  // transcode without the concurrency accounting noticing.
  let check: FfmpegVersionCheck
  try {
    const capture = await runFfmpegCapture(['-version'], { timeoutMs: 3000 })
    // A child that ran and exited non-zero is a broken install, not a slow
    // one. Reporting it as "timeout" sent operators chasing load instead of
    // the binary (deleted, quarantined by antivirus, wrong architecture); a
    // spawn failure lands here the same way with a null exit code.
    check = {
      outcome: capture.timedOut ? 'timeout' : capture.exitCode === 0 ? 'ok' : 'failed',
      checkedAt: Date.now(),
    }
  } catch (err) {
    // No verdict: shutdown cancellation or a momentarily full pool. Return a
    // transient answer without caching it, so the next poll asks again and a
    // busy queue is never remembered as a broken binary.
    return { outcome: isFfmpegQueueFull(err) ? 'busy' : 'timeout', checkedAt: Date.now() }
  }
  ffmpegVersionCache = check
  return check
}

// One endpoint an external monitor (or the settings page) can poll. It reports
// the dependencies a video server actually fails on — a writable database,
// a working ffmpeg, the face models, disk headroom and folder reachability —
// instead of only "the process answers", which the scan-health route already
// covered.
app.get('/api/health', async (req, res) => {
  // The auth gate lets /api/health through so a monitor can see the process is
  // alive without credentials. The full report is not free — a BEGIN
  // IMMEDIATE, a statfs, a directory census and possibly an ffmpeg spawn per
  // call — so an unauthenticated caller only gets the liveness bit.
  if (hasPassword() && !isLocalControlRequest(req) && !requestAuthenticated(req)) {
    res.setHeader('Cache-Control', 'no-store')
    res.json({ success: true, data: { status: 'alive', uptimeSeconds: Math.round(process.uptime()) } })
    return
  }
  if (!healthLimiter.take(clientKey(req))) {
    res.setHeader('Retry-After', '2')
    res.status(429).json({ success: false, error: 'Health checks are coming too fast' })
    return
  }
  const database = getDatabaseHealth()
  // The 2-second cached verdict avoids a synchronous stat/readdir on every
  // poll — a dropped NAS would otherwise block until the connect timeout.
  const paths = scanPathsHealthCached(loadData().scanPaths)
  const offlinePaths = paths.filter(entry => entry.status !== 'online')
  const ffmpegVersion = await checkFfmpegVersion()
  const memory = process.memoryUsage()
  let disk: { freeBytes: number; totalBytes: number } | null = null
  try {
    const stats = fs.statfsSync(DATA_DIR)
    disk = { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize }
  } catch { /* statfs unsupported or the data directory is missing */ }

  const data = {
    status: database.writable && ffmpegVersion.outcome === 'ok'
      ? (offlinePaths.length > 0 ? 'degraded' : 'ok')
      : 'degraded',
    uptimeSeconds: Math.round(process.uptime()),
    database: { ...database, lastDiskFullAt: getLastDiskFullAt() },
    // Wall-clock timestamps of the last published backup and its quick_check
    // verification; 0 until this process has backed up. A monitor watching a
    // stale value knows the backup pipeline silently stopped.
    backups: getBackupHealth(),
    disk,
    ffmpeg: { available: !!ffmpegPath, versionCheck: ffmpegVersion.outcome, checkedAt: ffmpegVersion.checkedAt },
    // Workload signals: ffmpeg children in flight and sources currently
    // flagged unreadable. A climbing decodeFailures number points at a
    // systematic problem (offline share, storage dying), not a few bad files.
    ffmpegActive: activeFfmpegCount(),
    decodeFailures: decodeFailureCount(),
    faceModels: { ready: hasFaceModels() },
    scanPaths: { complete: offlinePaths.length === 0, total: paths.length, unreachable: offlinePaths.length },
    // Long-run leak signals: resident memory plus the sizes of the caches that
    // were historically unbounded. A monitor can alert on monotonic growth
    // instead of waiting for the process to die.
    memory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
    },
    transcode: getTranscodeRuntimeStats(),
    queues: { faces: getFacePipelineStatus(), metadata: getMetaBackfillStatus() },
  }
  res.setHeader('Cache-Control', 'no-store')
  res.status(data.status === 'ok' ? 200 : 503).json({ success: true, data })
})
