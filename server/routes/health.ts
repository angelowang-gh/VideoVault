import fs from 'fs'
import { spawn } from 'child_process'
import express from 'express'
import ffmpegPath from 'ffmpeg-static'
import { app } from '../app'
import { DATA_DIR } from '../core/paths'
import { hasPassword, requestAuthenticated } from '../core/auth'
import { isLocalControlRequest } from '../core/access'
import { getDatabaseHealth, getBackupHealth, getLastDiskFullAt, loadData } from '../core/data'
import { scanPathsHealth } from '../core/scan'
import { getFacePipelineStatus } from '../core/face-pipeline'
import { getMetaBackfillStatus } from '../core/meta-backfill'
import { hasFaceModels } from '../core/face-engine'
import { activeFfmpegCount, decodeFailureCount } from '../core/media'

// ffmpeg-static only promises a path; a broken install (deleted binary,
// quarantined by antivirus) would still report "available". Actually running
// `-version` — cheap, and cached for a minute so monitor polling does not
// spawn-storm — turns that into a real signal.
type FfmpegVersionCheck = { outcome: 'ok' | 'failed' | 'timeout'; checkedAt: number }
let ffmpegVersionCache: FfmpegVersionCheck | null = null
const FFMPEG_VERSION_CACHE_MS = 60 * 1000

async function checkFfmpegVersion(): Promise<FfmpegVersionCheck> {
  if (ffmpegVersionCache && Date.now() - ffmpegVersionCache.checkedAt < FFMPEG_VERSION_CACHE_MS) {
    return ffmpegVersionCache
  }
  const outcome = new Promise<FfmpegVersionCheck['outcome']>(resolve => {
    if (!ffmpegPath) { resolve('failed'); return }
    const child = spawn(ffmpegPath, ['-version'], { windowsHide: true })
    const timer = setTimeout(() => { try { child.kill() } catch { /* already gone */ } resolve('timeout') }, 3000)
    child.on('close', code => { clearTimeout(timer); resolve(code === 0 ? 'ok' : 'failed') })
    child.on('error', () => { clearTimeout(timer); resolve('failed') })
  })
  const check = { outcome: await outcome, checkedAt: Date.now() }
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
  const database = getDatabaseHealth()
  const paths = scanPathsHealth(loadData().scanPaths)
  const offlinePaths = paths.filter(entry => entry.status !== 'online')
  const ffmpegVersion = await checkFfmpegVersion()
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
    queues: { faces: getFacePipelineStatus(), metadata: getMetaBackfillStatus() },
  }
  res.setHeader('Cache-Control', 'no-store')
  res.status(data.status === 'ok' ? 200 : 503).json({ success: true, data })
})
