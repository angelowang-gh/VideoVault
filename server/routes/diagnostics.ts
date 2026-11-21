import fs from 'fs'
import os from 'os'
import { app } from '../app'
import { isLocalControlRequest } from '../core/access'
import { hasPassword } from '../core/auth'
import { readBuildSummary, readPackageVersion } from '../core/build-info'
import { getBackupHealth, getDatabaseHealth, loadData, readLibrarySnapshotRows } from '../core/data'
import { redactPaths, redactSecrets, tailLogLines } from '../core/diagnostics'
import { logFilePath } from '../core/logger'
import { activeFfmpegCount } from '../core/media'
import { requestCounters } from '../core/metrics'
import { DATA_DIR } from '../core/paths'
import { scanPathsHealthCached } from '../core/scan'
import { updateCheckEnabled } from '../core/update-check'

const LOG_TAIL_BYTES = 256 * 1024
const LOG_TAIL_LINES = 500

function readLogTail(): { lines: string[]; truncated: boolean; readable: boolean } {
  const file = logFilePath()
  try {
    const info = fs.statSync(file)
    const start = Math.max(0, info.size - LOG_TAIL_BYTES)
    const buffer = Buffer.alloc(info.size - start)
    const fd = fs.openSync(file, 'r')
    try { fs.readSync(fd, buffer, 0, buffer.length, start) } finally { fs.closeSync(fd) }
    const tail = tailLogLines(buffer.toString('utf8'), { maxLines: LOG_TAIL_LINES, startedMidFile: start > 0 })
    return { ...tail, truncated: tail.truncated || start > 0, readable: true }
  } catch {
    return { lines: [], truncated: false, readable: false }
  }
}

// A support bundle an operator can attach to a bug report without handing over
// the library. Host-only: the log tail and folder reachability are machine
// details, not something a LAN session needs. Paths and credential-looking
// key/value pairs are replaced before anything serializes.
app.post('/api/diagnostics/export', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Diagnostics are only available to local clients' })
    return
  }

  const data = loadData()
  const health = scanPathsHealthCached(data.scanPaths)
  const backups = getBackupHealth()
  const database = getDatabaseHealth()
  const log = readLogTail()

  const report = {
    generatedAt: new Date().toISOString(),
    app: {
      name: 'VideoVault',
      version: readPackageVersion(),
      build: readBuildSummary(),
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
        uptimeSeconds: Math.round(process.uptime()),
      },
    },
    settings: {
      passwordConfigured: hasPassword(),
      trustLanEnv: process.env.VIDEOVAULT_TRUST_LAN === '1',
      bind: process.env.VIDEOVAULT_BIND ?? 'default',
      allowedHostsConfigured: Boolean(process.env.VIDEOVAULT_ALLOWED_HOSTS),
      tmdbConfigured: Boolean(process.env.VIDEOVAULT_TMDB_API_KEY),
      updateCheckEnabled: updateCheckEnabled(),
    },
    health: {
      database,
      backups,
      ffmpegActive: activeFfmpegCount(),
      // Positions stand in for the folder names: enough to see "one share is
      // offline" without leaking the user's directory layout.
      scanPaths: health.map((entry, index) => ({ path: `<media-${index + 1}>`, status: entry.status })),
    },
    library: {
      videos: Object.keys(readLibrarySnapshotRows()).length,
      tags: data.tags.length,
      collections: data.collections.length,
    },
    metrics: requestCounters(),
    logs: { file: 'server.log', ...log },
  }

  const replacements = [
    { value: DATA_DIR, placeholder: '<data>' },
    { value: os.homedir(), placeholder: '<home>' },
    ...data.scanPaths.map((value, index) => ({ value, placeholder: `<media-${index + 1}>` })),
  ]
  const safe = redactPaths(redactSecrets(JSON.stringify(report, null, 2)), replacements)
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')

  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="videovault-diagnostics-${stamp}.json"`)
  res.setHeader('Cache-Control', 'no-store')
  // A file download, not an API envelope.
  res.send(safe)
})
