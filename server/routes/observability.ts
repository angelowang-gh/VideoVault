import fs from 'fs'
import { app } from '../app'
import { DATA_DIR } from '../core/paths'
import { hasPassword, requestAuthenticated } from '../core/auth'
import { isLocalControlRequest } from '../core/access'
import { readBuildSummary, readPackageVersion } from '../core/build-info'
import { getBackupHealth, getDatabaseHealth, loadData, peekCacheStats } from '../core/data'
import { scanPathsHealthCached } from '../core/scan'
import { FFMPEG_BACKGROUND_LIMIT, FFMPEG_MAX_CONCURRENT, activeFfmpegCount, decodeFailureCount } from '../core/media'
import { DURATION_BUCKETS, requestCounters, requestDurations } from '../core/metrics'
import { requestHasMetricsToken } from '../core/metrics-token'
import { compareVersions, fetchLatestRelease, updateCheckEnabled } from '../core/update-check'
import { convertQueueDepth, getTranscodeRuntimeStats } from './stream'
import { servedLibraryRowCount } from './library/library-query'

// Public identity of the running build. Nothing here is secret: an operator
// deciding whether to upgrade needs the version, and the same numbers are in
// the startup log. build-info.json only exists in packaged installs, so a
// source checkout reports the manifest as null.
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
// this endpoint is the one scrape target that survives a dashboard.
//
// Who may read it: the host machine; a signed-in browser when an access
// password is set (mirroring the full health report); or a caller presenting
// the scrape token (VIDEOVAULT_METRICS_TOKEN, see core/metrics-token.ts) —
// a monitor on another machine, which otherwise could never get past the
// password gate and has no business holding a session that can write.
//
// What a scrape never does is work. It reads counters, cached verdicts and the
// last cache census; it spawns no ffmpeg, walks no folder, takes no directory
// census and builds no library rows, so a scrape every few seconds cannot
// make the server stutter.
function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

app.get('/api/metrics', (req, res) => {
  const signedIn = hasPassword() && requestAuthenticated(req)
  if (!isLocalControlRequest(req) && !signedIn && !requestHasMetricsToken(req)) {
    res.status(403).type('text/plain').send('metrics are available on the host machine, to a signed-in client, or with the scrape token\n')
    return
  }

  const counters = requestCounters()
  const durations = requestDurations()
  const data = loadData()
  const database = getDatabaseHealth()
  const backups = getBackupHealth()
  // Fail-closed verdict for the reachability gauges: a folder with no verdict
  // yet counts as unreachable here, as it does for every destructive gate.
  const health = scanPathsHealthCached(data.scanPaths)
  const unreachable = health.filter(entry => entry.status !== 'online').length
  const transcode = getTranscodeRuntimeStats()
  const queue = convertQueueDepth()
  const caches = peekCacheStats()
  const memory = process.memoryUsage()
  const lines: string[] = []

  const metric = (name: string, help: string, type: 'counter' | 'gauge', samples: string[]) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples)
  }
  const labelled = (name: string, labels: Record<string, string | number>, value: number | string): string => {
    const rendered = Object.entries(labels).map(([key, label]) => `${key}="${escapeLabel(String(label))}"`).join(',')
    return `${name}{${rendered}} ${value}`
  }

  metric('videovault_up', 'Whether the process answers scrapes.', 'gauge', ['videovault_up 1'])
  metric('videovault_uptime_seconds', 'Seconds since the process started.', 'gauge',
    [`videovault_uptime_seconds ${Math.round(process.uptime())}`])
  metric('videovault_process_start_time_seconds', 'Unix time the process started, to tell a restart from a stall.', 'gauge',
    [`videovault_process_start_time_seconds ${((Date.now() - process.uptime() * 1000) / 1000).toFixed(3)}`])
  metric('videovault_process_resident_memory_bytes', 'Resident memory size.', 'gauge',
    [`videovault_process_resident_memory_bytes ${memory.rss}`])
  metric('videovault_process_heap_used_bytes', 'V8 heap in use.', 'gauge',
    [`videovault_process_heap_used_bytes ${memory.heapUsed}`])
  metric('videovault_http_requests_total', 'API and stream requests by status class.', 'counter',
    [`videovault_http_requests_total ${counters.total}`,
      ...counters.byClass.map(entry => labelled('videovault_http_requests_total', { class: `${entry.statusClass}xx` }, entry.count))])
  // Prometheus histogram: cumulative buckets, then sum and count. It covers
  // what the request log covers — /api and /video-stream — and its labels are
  // the route TEMPLATE and the method, never a path: a P95 comes from
  //   histogram_quantile(0.95, sum by (le) (rate(videovault_http_request_duration_seconds_bucket{route=~"/api.*"}[15m])))
  // with the long transfers (a whole-file download) taken out of the selector.
  lines.push('# HELP videovault_http_request_duration_seconds Seconds from the start of an API or stream request to the finished response.',
    '# TYPE videovault_http_request_duration_seconds histogram')
  for (const series of durations) {
    for (let index = 0; index < DURATION_BUCKETS.length; index++) {
      lines.push(labelled('videovault_http_request_duration_seconds_bucket',
        { le: String(DURATION_BUCKETS[index]), method: series.method, route: series.route },
        series.buckets[index]))
    }
    lines.push(labelled('videovault_http_request_duration_seconds_bucket', { le: '+Inf', method: series.method, route: series.route }, series.count))
    lines.push(labelled('videovault_http_request_duration_seconds_sum', { method: series.method, route: series.route }, series.sum.toFixed(6)))
    lines.push(labelled('videovault_http_request_duration_seconds_count', { method: series.method, route: series.route }, series.count))
  }
  metric('videovault_videos_total', 'Videos the library lists right now: an offline disk\'s videos are not counted.', 'gauge',
    [`videovault_videos_total ${servedLibraryRowCount(data)}`])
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
  // Both are 0 only when no backup exists at all: at startup they are read
  // back from the newest backup file, so a restart no longer reads as "never
  // backed up".
  metric('videovault_last_backup_timestamp_seconds', 'Last published backup; 0 only when there is none on disk.', 'gauge',
    [`videovault_last_backup_timestamp_seconds ${backups.lastBackupAt / 1000}`])
  metric('videovault_last_backup_verified_timestamp_seconds', 'Last backup that passed quick_check; 0 only when there is none on disk.', 'gauge',
    [`videovault_last_backup_verified_timestamp_seconds ${backups.lastBackupVerifiedAt / 1000}`])
  // The volume the database lives on. When it fills, every write stops.
  try {
    const stats = fs.statfsSync(DATA_DIR)
    metric('videovault_data_disk_free_bytes', 'Free space on the volume holding the data directory.', 'gauge',
      [`videovault_data_disk_free_bytes ${stats.bavail * stats.bsize}`])
    metric('videovault_data_disk_total_bytes', 'Size of the volume holding the data directory.', 'gauge',
      [`videovault_data_disk_total_bytes ${stats.blocks * stats.bsize}`])
  } catch { /* statfs unsupported, or the data directory is missing: no sample rather than a wrong one */ }
  metric('videovault_transcode_queue_pending', 'Conversions waiting in the queue.', 'gauge',
    [`videovault_transcode_queue_pending ${queue.pending}`])
  metric('videovault_transcode_queue_running', '1 while a conversion is running.', 'gauge',
    [`videovault_transcode_queue_running ${queue.running ? 1 : 0}`])
  metric('videovault_transcode_failures', 'Conversions currently recorded as failed.', 'gauge',
    [`videovault_transcode_failures ${queue.failed}`])
  metric('videovault_transcode_hls_jobs_active', 'Live HLS transcodes in flight.', 'gauge',
    [`videovault_transcode_hls_jobs_active ${transcode.activeHlsJobs}`])
  metric('videovault_transcode_remux_jobs_active', 'Remux jobs in flight.', 'gauge',
    [`videovault_transcode_remux_jobs_active ${transcode.activeRemuxJobs}`])
  metric('videovault_transcode_progress_entries', 'Progress entries held in memory; growth across a long run is a leak sign.', 'gauge',
    [`videovault_transcode_progress_entries ${transcode.hlsProgress + transcode.remuxProgress}`])
  metric('videovault_decode_failures', 'Sources currently flagged unreadable.', 'gauge',
    [`videovault_decode_failures ${decodeFailureCount()}`])
  // The last cache census, with the time it was taken. The scrape does not
  // start one: on a large library the walk blocks for seconds, so a settings
  // page or the daily backup refreshes it and a scrape only reports it.
  metric('videovault_cache_census_timestamp_seconds', 'When the derived caches were last counted; 0 until then.', 'gauge',
    [`videovault_cache_census_timestamp_seconds ${(caches?.at ?? 0) / 1000}`])
  const census = Object.entries(caches?.stats ?? {}).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  if (census.length > 0) {
    metric('videovault_cache_bytes', 'Bytes held by a derived cache, as of the last census.', 'gauge',
      census.map(([cache, entry]) => labelled('videovault_cache_bytes', { cache }, entry.bytes)))
    metric('videovault_cache_files', 'Files in a derived cache, as of the last census.', 'gauge',
      census.map(([cache, entry]) => labelled('videovault_cache_files', { cache }, entry.files)))
  }

  res.setHeader('Cache-Control', 'no-store')
  res.type('text/plain; version=0.0.4; charset=utf-8').send(`${lines.join('\n')}\n`)
})
