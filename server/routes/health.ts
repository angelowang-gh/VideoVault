import fs from 'fs'
import express from 'express'
import ffmpegPath from 'ffmpeg-static'
import { app } from '../app'
import { DATA_DIR } from '../core/paths'
import { getDatabaseHealth, getBackupHealth, getLastDiskFullAt, loadData } from '../core/data'
import { scanPathsHealth } from '../core/scan'
import { getFacePipelineStatus } from '../core/face-pipeline'
import { getMetaBackfillStatus } from '../core/meta-backfill'
import { hasFaceModels } from '../core/face-engine'

// One endpoint an external monitor (or the settings page) can poll. It reports
// the dependencies a video server actually fails on — a writable database,
// ffmpeg, the face models, disk headroom and folder reachability — instead of
// only "the process answers", which the scan-health route already covered.
app.get('/api/health', (_req, res) => {
  const database = getDatabaseHealth()
  const paths = scanPathsHealth(loadData().scanPaths)
  const offlinePaths = paths.filter(entry => entry.status !== 'online')
  let disk: { freeBytes: number; totalBytes: number } | null = null
  try {
    const stats = fs.statfsSync(DATA_DIR)
    disk = { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize }
  } catch { /* statfs unsupported or the data directory is missing */ }

  const data = {
    status: database.writable && ffmpegPath ? (offlinePaths.length > 0 ? 'degraded' : 'ok') : 'degraded',
    uptimeSeconds: Math.round(process.uptime()),
    database: { ...database, lastDiskFullAt: getLastDiskFullAt() },
    // Wall-clock timestamps of the last published backup and its quick_check
    // verification; 0 until this process has backed up. A monitor watching a
    // stale value knows the backup pipeline silently stopped.
    backups: getBackupHealth(),
    disk,
    ffmpeg: { available: !!ffmpegPath },
    faceModels: { ready: hasFaceModels() },
    scanPaths: { complete: offlinePaths.length === 0, total: paths.length, unreachable: offlinePaths.length },
    queues: { faces: getFacePipelineStatus(), metadata: getMetaBackfillStatus() },
  }
  res.setHeader('Cache-Control', 'no-store')
  res.status(data.status === 'ok' ? 200 : 503).json({ success: true, data })
})
