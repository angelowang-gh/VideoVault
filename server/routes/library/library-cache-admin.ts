import fs from 'fs'
import path from 'path'
import type { VideoInfo } from '../../core/types'
import { app } from '../../app'
import {
  loadData,
  readLibrarySnapshotRows,
  collectCacheStats,
  persistSettingScalar,
  resetCacheStatsMemo,
  getWatchState,
  DEFAULT_PROFILE_ID,
  DB_FILE,
  DATA_DIR,
} from '../../core/data'
import { LEGACY_DATA_FILE, LEGACY_SNAPSHOT_FILE } from '../../core/paths'
import { scanDirectory } from '../../core/scan'
import { getThumbPath } from '../../core/paths'
import { clearJob, journalJob, readJob } from '../../core/job-journal'
import { isLocalControlRequest, isTrustedWriteRequest } from '../../core/access'
import { ensureThumbnail, ensureShots, enforceDerivedCacheLimit } from '../stream'


// --- Derived-cache statistics + one-click rebuild ---
// Thumbnails, shots and remux twins regenerate on demand, but after a cache
// loss the first browsing pass turns into a slow serial trickle. The rebuild
// walks the library once and regenerates whatever is missing up front; a
// manifest in every database backup records what existed at backup time.
export interface CacheRebuildState {
  running: boolean
  total: number
  done: number
  failed: number
  startedAt: number
  finishedAt: number | null
  // Set when the previous run was cut off by a server restart. The progress
  // endpoint still answers (so the settings panel can say so) but nothing is
  // running: the operator starts a fresh rebuild explicitly.
  interrupted?: boolean
}
export let cacheRebuild: CacheRebuildState | null = null

// The rebuild outlives neither a taskkill nor a crash, and a half-rebuilt cache
// is invisible without a trace: the progress panel would just show "never run".
// The journal records the counters at job boundaries so the next start can
// report that a rebuild was interrupted.
export const CACHE_REBUILD_KIND = 'cache-rebuild'
export const CACHE_REBUILD_CHECKPOINT_EVERY = 25

// Storage overview beside the per-tier census. The database is the one part
// that cannot be rebuilt, and a full disk explains both failed writes and
// failed transcodes — reporting both saves a trip to the diagnostics bundle.
export function databaseFileBytes(): number {
  let total = 0
  for (const suffix of ['', '-wal', '-shm']) {
    try { total += fs.statSync(DB_FILE + suffix).size } catch { /* sidecar not present */ }
  }
  return total
}

export function diskSpace(): { freeBytes: number; totalBytes: number } | null {
  try {
    const info = fs.statfsSync(DATA_DIR)
    return { freeBytes: info.bavail * info.bsize, totalBytes: info.blocks * info.bsize }
  } catch {
    return null
  }
}

// JSON-era data files. SQLite superseded them and migration never deletes the
// originals (they are the last resort if a database restore goes wrong), so
// they linger forever. This allowlist is exact names under DATA_DIR — no glob,
// no recursion — and cleanup only runs once the database itself exists.
export const LEGACY_SUFFIXES = ['', '.bak', '.tmp', '.old']
export function listLegacyFiles(): Array<{ name: string; bytes: number }> {
  const bases = [path.basename(LEGACY_DATA_FILE), path.basename(LEGACY_SNAPSHOT_FILE)]
  // Migration renames the originals to `<name>.imported-<timestamp>` rather
  // than deleting them, so those copies count as legacy too.
  const isLegacy = (name: string) => bases.some(base =>
    LEGACY_SUFFIXES.some(suffix => name === base + suffix) || name.startsWith(`${base}.imported-`))
  const found: Array<{ name: string; bytes: number }> = []
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (!isLegacy(name)) continue
    try {
      const stat = fs.statSync(path.join(DATA_DIR, name))
      if (stat.isFile()) found.push({ name, bytes: stat.size })
    } catch { /* raced with another cleanup */ }
  }
  return found
}

app.get('/api/library/cache-stats', (_req, res) => {
  const caches = collectCacheStats()
  const data = loadData()
  const derivedBytes = Object.values(caches).reduce((sum, entry) => sum + entry.bytes, 0)
  res.json({
    success: true,
    data: {
      caches,
      videos: Object.keys(readLibrarySnapshotRows()).length,
      cacheLimitBytes: data.cacheLimitBytes ?? 0,
      shotsCacheLimitBytes: data.shotsCacheLimitBytes ?? 0,
      databaseBytes: databaseFileBytes(),
      derivedBytes,
      disk: diskSpace(),
      legacy: listLegacyFiles(),
    },
  })
})

app.post('/api/library/legacy-cleanup', (req, res) => {
  // Deleting the pre-SQLite originals cannot be undone, so this stays host-only
  // and requires the same same-origin proof as every other destructive write.
  if (!isLocalControlRequest(req) || !isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Only the host machine may remove legacy files' })
    return
  }
  if (!fs.existsSync(DB_FILE) || fs.statSync(DB_FILE).size === 0) {
    res.status(409).json({ success: false, error: 'The database is not initialized; refusing to delete the last copy of the data' })
    return
  }
  const removed = listLegacyFiles()
  for (const entry of removed) {
    try { fs.rmSync(path.join(DATA_DIR, entry.name), { force: true }) } catch { /* report what remains */ }
  }
  const remaining = listLegacyFiles()
  const removedNames = new Set(remaining.map(entry => entry.name))
  const deleted = removed.filter(entry => !removedNames.has(entry.name))
  res.json({
    success: true,
    data: { removed: deleted, freedBytes: deleted.reduce((sum, entry) => sum + entry.bytes, 0) },
  })
})

// Capacity caps per derived-cache tier; 0 on a tier disables its eviction.
// Omitted fields keep their current value.
app.put('/api/library/cache-limit', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cache settings are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  const validLimit = (value: unknown): value is number =>
    Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 4 * 1024 * 1024 * 1024 * 1024
  const { limitBytes, shotsLimitBytes } = body as { limitBytes?: unknown; shotsLimitBytes?: unknown }
  if (limitBytes !== undefined && !validLimit(limitBytes)) {
    res.status(400).json({ success: false, error: 'limitBytes must be an integer between 0 and 4 TiB (0 = unlimited)' })
    return
  }
  if (shotsLimitBytes !== undefined && !validLimit(shotsLimitBytes)) {
    res.status(400).json({ success: false, error: 'shotsLimitBytes must be an integer between 0 and 4 TiB (0 = unlimited)' })
    return
  }
  if (limitBytes === undefined && shotsLimitBytes === undefined) {
    res.status(400).json({ success: false, error: 'At least one of limitBytes or shotsLimitBytes is required' })
    return
  }
  const data = loadData()
  if (limitBytes !== undefined) {
    data.cacheLimitBytes = limitBytes as number
    persistSettingScalar('cacheLimitBytes', limitBytes as number)
  }
  if (shotsLimitBytes !== undefined) {
    data.shotsCacheLimitBytes = shotsLimitBytes as number
    persistSettingScalar('shotsCacheLimitBytes', shotsLimitBytes as number)
  }
  res.json({ success: true, data: { limitBytes: data.cacheLimitBytes ?? 0, shotsLimitBytes: data.shotsCacheLimitBytes ?? 0 } })
})

// Runs one LRU eviction pass right now and reports what it freed.
app.post('/api/library/cache-evict', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cache eviction is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  res.json({ success: true, data: await enforceDerivedCacheLimit() })
})

app.post('/api/library/cache-rebuild', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cache rebuild is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  if (cacheRebuild?.running) {
    res.status(409).json({ success: false, error: 'A cache rebuild is already running' })
    return
  }
  void runCacheRebuild()
  res.json({ success: true, data: { started: true } })
})

app.get('/api/library/cache-rebuild/progress', (_req, res) => {
  res.json({ success: true, data: cacheRebuild ?? { running: false, total: 0, done: 0, failed: 0, startedAt: 0, finishedAt: null } })
})

export async function runCacheRebuild(): Promise<void> {
  cacheRebuild = { running: true, total: 0, done: 0, failed: 0, startedAt: Date.now(), finishedAt: null }
  journalJob(CACHE_REBUILD_KIND, cacheRebuild)
  try {
    const data = loadData(true)
    const all: VideoInfo[] = []
    for (const scanPath of data.scanPaths) {
      if (fs.existsSync(scanPath)) {
        all.push(...scanDirectory(scanPath, data.videoTags, data.videoMeta,
          // The rebuild's VideoInfo projection only feeds thumbnail/shots
          // generation; the shared default member's view is the right caller-
          // agnostic answer here.
          videoId => getWatchState(data, DEFAULT_PROFILE_ID, videoId)))
      }
    }
    cacheRebuild.total = all.length
    for (const video of all) {
      if (!cacheRebuild.running) break
      try {
        // Both helpers are no-ops when their cache already exists and intact.
        // Background priority: a bulk rebuild holds at most half the pool.
        if (!fs.existsSync(getThumbPath(video.id))) await ensureThumbnail(video, 'background')
        await ensureShots(video, 'background')
      } catch {
        cacheRebuild.failed++
      }
      cacheRebuild.done++
      if (cacheRebuild.done % CACHE_REBUILD_CHECKPOINT_EVERY === 0) journalJob(CACHE_REBUILD_KIND, cacheRebuild)
    }
  } finally {
    if (cacheRebuild) cacheRebuild.running = false
    if (cacheRebuild) cacheRebuild.finishedAt = Date.now()
    clearJob(CACHE_REBUILD_KIND)
    // The rebuild deliberately changed the caches; the memoized census must
    // not keep reporting the pre-rebuild numbers to the next stats poll.
    resetCacheStatsMemo()
  }
}

// Called once on production start, after listening. A journal entry means the
// previous process died mid-rebuild: the counters are kept as a finished,
// interrupted snapshot so the settings panel reports it instead of showing
// "last rebuild" from before the crash. Nothing is resumed automatically —
// thumbnails and shots regenerate on demand anyway, and resuming a bulk pass
// unasked would repeat exactly the kind of silent background load this
// journal exists to surface.
export function restoreInterruptedCacheRebuild(): void {
  const entry = readJob<CacheRebuildState>(CACHE_REBUILD_KIND)
  if (!entry) return
  clearJob(CACHE_REBUILD_KIND)
  const saved = entry.data
  cacheRebuild = {
    running: false,
    total: saved?.total ?? 0,
    done: saved?.done ?? 0,
    failed: saved?.failed ?? 0,
    startedAt: saved?.startedAt ?? entry.at,
    finishedAt: entry.at,
    interrupted: true,
  }
  console.log(`[cache-rebuild] the previous rebuild was interrupted at ${cacheRebuild.done}/${cacheRebuild.total}`)
}

