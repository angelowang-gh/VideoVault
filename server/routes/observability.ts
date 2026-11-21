import fs from 'fs'
import path from 'path'
import { app } from '../app'
import { hasPassword, requestAuthenticated } from '../core/auth'
import { isLocalControlRequest } from '../core/access'
import { readBuildSummary } from '../core/build-info'
import { getBackupHealth, getDatabaseHealth, loadData, readLibrarySnapshotRows } from '../core/data'
import { scanPathsHealthCached } from '../core/scan'
import { FFMPEG_BACKGROUND_LIMIT, FFMPEG_MAX_CONCURRENT, activeFfmpegCount } from '../core/media'
import { requestCounters } from '../core/metrics'
import { compareVersions, fetchLatestRelease, updateCheckEnabled } from '../core/update-check'

// Public identity of the running build. Nothing here is secret: an operator
// deciding whether to upgrade needs the version, and the same numbers are in
// the startup log. build-info.json only exists in packaged installs, so a
// source checkout reports the manifest as null.
function readPackageVersion(): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

app.get('/api/about', (_req, res) => {
  const build = readBuildSummary()
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    success: true,
    data: {
      name: 'VideoVault',
      version: readPackageVersion(),
      build,
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      uptimeSeconds: Math.round(process.uptime()),
      updateCheck: updateCheckEnabled(),
    },
  })
})

// Manual update check. Cache the answer for an hour (a minute on failure) so a
// repeat click cannot turn into a request loop against Gitee, and share one
// in-flight request between concurrent clicks.
interface UpdateCheckData {
  enabled: boolean
  current: string
  latest: string | null
  updateAvailable: boolean
  url: string | null
  checkedAt: number | null
  error?: string
}

let updateCache: { current: string; at: number; data: UpdateCheckData } | null = null
let updateInFlight: Promise<UpdateCheckData> | null = null

app.get('/api/update-check', async (_req, res) => {
  const current = readPackageVersion()
  res.setHeader('Cache-Control', 'no-store')
  if (!updateCheckEnabled()) {
    res.json({ success: true, data: {
      enabled: false, current, latest: null, updateAvailable: false, url: null, checkedAt: null,
    } })
    return
  }
  if (updateCache && updateCache.current === current && Date.now() - updateCache.at < (updateCache.data.error ? 60_000 : 3_600_000)) {
    res.json({ success: true, data: updateCache.data })
    return
  }
  try {
    if (!updateInFlight) {
      updateInFlight = fetchLatestRelease(globalThis.fetch).then(release => {
        const data: UpdateCheckData = {
          enabled: true,
          current,
          latest: release.version,
          updateAvailable: compareVersions(release.version, current) > 0,
          url: release.url,
          checkedAt: Date.now(),
        }
        updateCache = { current, at: Date.now(), data }
        return data
      }).catch((err: Error) => {
        const data: UpdateCheckData = {
          enabled: true,
          current,
          latest: null,
          updateAvailable: false,
          url: null,
          checkedAt: Date.now(),
          error: err.message || 'update check failed',
        }
        updateCache = { current, at: Date.now(), data }
        return data
      }).finally(() => { updateInFlight = null })
    }
    res.json({ success: true, data: await updateInFlight })
  } catch (err) {
    res.json({ success: true, data: {
      enabled: true, current, latest: null, updateAvailable: false, url: null, checkedAt: Date.now(),
      error: (err as Error).message || 'update check failed',
    } })
  }
})

// Prometheus text format. A monitor polling /api/health gets one JSON blob;
// this endpoint is the one scrape target that survives a dashboard, and it
// never runs the expensive probes (no ffmpeg spawn, no folder census beyond
// the cached verdict). The password gate mirrors the full health report: the
// host always reads it, a LAN client only when signed in.
function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

app.get('/api/metrics', (req, res) => {
  if (!isLocalControlRequest(req) && !(hasPassword() && requestAuthenticated(req))) {
    res.status(403).type('text/plain').send('metrics are available on the host machine or to a signed-in client\n')
    return
  }

  const counters = requestCounters()
  const database = getDatabaseHealth()
  const backups = getBackupHealth()
  const health = scanPathsHealthCached(loadData().scanPaths)
  const unreachable = health.filter(entry => entry.status !== 'online').length
  const memory = process.memoryUsage()
  const lines: string[] = []

  const metric = (name: string, help: string, type: 'counter' | 'gauge', samples: string[]) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples)
  }

  metric('videovault_up', 'Whether the process answers scrapes.', 'gauge', ['videovault_up 1'])
  metric('videovault_uptime_seconds', 'Seconds since the process started.', 'gauge',
    [`videovault_uptime_seconds ${Math.round(process.uptime())}`])
  metric('videovault_process_resident_memory_bytes', 'Resident memory size.', 'gauge',
    [`videovault_process_resident_memory_bytes ${memory.rss}`])
  metric('videovault_process_heap_used_bytes', 'V8 heap in use.', 'gauge',
    [`videovault_process_heap_used_bytes ${memory.heapUsed}`])
  metric('videovault_http_requests_total', 'API and stream requests by status class.', 'counter',
    [`videovault_http_requests_total ${counters.total}`,
      ...counters.byClass.map(entry => `videovault_http_requests_total{class="${escapeLabel(`${entry.statusClass}xx`)}"} ${entry.count}`)])
  metric('videovault_videos_total', 'Rows in the library snapshot.', 'gauge',
    [`videovault_videos_total ${Object.keys(readLibrarySnapshotRows()).length}`])
  metric('videovault_scan_paths_total', 'Configured scan paths.', 'gauge',
    [`videovault_scan_paths_total ${health.length}`])
  metric('videovault_scan_paths_unreachable', 'Scan paths that are offline or unreadable.', 'gauge',
    [`videovault_scan_paths_unreachable ${unreachable}`])
  metric('videovault_database_writable', '1 when the database accepts a write probe.', 'gauge',
    [`videovault_database_writable ${database.writable ? 1 : 0}`])
  metric('videovault_ffmpeg_active', 'ffmpeg children currently running.', 'gauge',
    [`videovault_ffmpeg_active ${activeFfmpegCount()}`])
  metric('videovault_ffmpeg_max_concurrent', 'Concurrency cap of the ffmpeg pool.', 'gauge',
    [`videovault_ffmpeg_max_concurrent ${FFMPEG_MAX_CONCURRENT}`])
  metric('videovault_ffmpeg_background_limit', 'Slots background jobs may occupy.', 'gauge',
    [`videovault_ffmpeg_background_limit ${FFMPEG_BACKGROUND_LIMIT}`])
  // Milliseconds are exported as seconds to match Prometheus conventions.
  metric('videovault_last_backup_timestamp_seconds', 'Last published backup, 0 when none ran yet.', 'gauge',
    [`videovault_last_backup_timestamp_seconds ${backups.lastBackupAt / 1000}`])
  metric('videovault_last_backup_verified_timestamp_seconds', 'Last quick_check verification, 0 when none ran yet.', 'gauge',
    [`videovault_last_backup_verified_timestamp_seconds ${backups.lastBackupVerifiedAt / 1000}`])

  res.setHeader('Cache-Control', 'no-store')
  res.type('text/plain; version=0.0.4; charset=utf-8').send(`${lines.join('\n')}\n`)
})
