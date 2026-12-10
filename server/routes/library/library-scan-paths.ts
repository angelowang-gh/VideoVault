import fs from 'fs'
import path from 'path'
import type { ScanPathDefault } from '../../core/types'
import { app } from '../../app'
import {
  loadData,
  persistSetting,
  readLibrarySnapshotRows,
  saveLibrarySnapshot,
  withDbTransaction,
  purgeScanSnapshot,
  reloadData,
} from '../../core/data'
import {
  syncLibraryWatchers,
  invalidateScanCache,
  isProductionListening,
  generateVideoId,
  pathFingerprint,
  scanPathsHealthAsync,
  isScanComplete,
  applyScanPathDefaults,
  startScanJob,
  cancelScanJob,
  getScanJobs,
} from '../../core/scan'
import { isLocalControlRequest } from '../../core/access'
import { syncDuplicatePaths } from '../duplicates'
// Cross-module wiring (symbols moved with their owning state).
import { loadLibrarySnapshot, migrateVideoData, pruneLibrarySnapshot } from './library-reconcile'


// --- Scan paths ---
app.get('/api/scan-paths', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scanPaths })
})

// Folder-level default metadata (country/scene/year/rating), keyed by scan
// path. Editing the template is a host decision like adding the folder itself;
// writes must be JSON so a form post cannot smuggle one through.
export function validateScanPathDefault(value: unknown): ScanPathDefault | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const accepted: ScanPathDefault = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'country' || key === 'scene') {
      if (typeof entry !== 'string' || entry.length > 60) return null
      if (entry) accepted[key] = entry
    } else if (key === 'year') {
      if (entry === null || entry === undefined || entry === '') continue
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1900 || entry > 2100) return null
      accepted.year = entry
    } else if (key === 'rating') {
      if (entry === null || entry === undefined || entry === '') continue
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0 || entry > 5) return null
      if (entry > 0) accepted.rating = entry
    } else {
      return null
    }
  }
  return accepted
}

app.get('/api/scan-paths/defaults', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scanPathDefaults ?? {} })
})

app.put('/api/scan-paths/defaults', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { path: scanPath, defaults } = req.body ?? {}
  if (!scanPath || typeof scanPath !== 'string') {
    res.status(400).json({ success: false, error: 'Path is required' })
    return
  }
  const data = loadData()
  if (!data.scanPaths.includes(scanPath)) {
    res.status(404).json({ success: false, error: 'Path is not a loaded scan path' })
    return
  }
  // null clears the template; an object replaces it wholesale.
  let next: ScanPathDefault | null = null
  if (defaults !== null && defaults !== undefined) {
    next = validateScanPathDefault(defaults)
    if (!next) {
      res.status(400).json({ success: false, error: 'defaults must be an object of country/scene/year/rating' })
      return
    }
  }
  if (next && Object.keys(next).length > 0) {
    data.scanPathDefaults = { ...(data.scanPathDefaults ?? {}), [scanPath]: next }
  } else {
    const rest = { ...(data.scanPathDefaults ?? {}) }
    delete rest[scanPath]
    data.scanPathDefaults = rest
  }
  persistSetting('scanPathDefaults')
  res.json({ success: true, data: { path: scanPath, defaults: data.scanPathDefaults[scanPath] ?? null } })
})

// Backfill the template (plus filename years) onto every video under a scan
// path, filling blanks only. Works with no template at all, in which case it
// is a pure filename-year backfill.
app.post('/api/scan-paths/apply-defaults', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { path: scanPath } = req.body ?? {}
  const data = loadData()
  if (!scanPath || typeof scanPath !== 'string' || !data.scanPaths.includes(scanPath)) {
    res.status(404).json({ success: false, error: 'Path is not a loaded scan path' })
    return
  }
  const result = applyScanPathDefaults(data, scanPath)
  res.json({ success: true, data: result })
})

// Directory listing for the folder picker: Windows drives at the root,
// subdirectories below. Read-only companion to POST /api/scan-paths so a new
// user never has to type a path by hand — one typo'd character silently
// scanned nothing. Enumerating arbitrary paths (and drives) is a host-only
// capability: a LAN client must not walk the server's filesystem.
app.get('/api/browse-dir', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Folder browsing is only available to local clients' })
    return
  }
  const raw = typeof req.query.path === 'string' ? req.query.path.trim() : ''
  if (!raw) {
    const drives: Array<{ name: string; path: string; kind: 'dir' | 'zip' }> = []
    for (let code = 65; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`
      try { if (fs.statSync(drive).isDirectory()) drives.push({ name: drive, path: drive, kind: 'dir' }) } catch { /* no such drive */ }
    }
    res.json({ success: true, data: { current: null, parent: null, entries: drives } })
    return
  }
  const current = path.resolve(raw)
  let stat: fs.Stats
  try { stat = fs.statSync(current) } catch {
    res.status(400).json({ success: false, error: 'Path does not exist' })
    return
  }
  if (!stat.isDirectory()) {
    res.status(400).json({ success: false, error: 'Path is not a folder' })
    return
  }
  const entries: Array<{ name: string; path: string; kind: 'dir' | 'zip' }> = []
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    // Windows system folders are never scan candidates and often throw.
    if (entry.name.startsWith('$') || entry.name === 'System Volume Information') continue
    const entryPath = path.join(current, entry.name)
    try { if (fs.statSync(entryPath).isDirectory()) entries.push({ name: entry.name, path: entryPath, kind: 'dir' }) } catch { /* inaccessible */ }
  }
  // `files=zip` serves the model-import picker: .zip files listed after the
  // folders. Same host-only capability as the directory walk itself — this
  // lists one level of one directory the local operator asked for.
  if (req.query.files === 'zip') {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
        entries.push({ name: entry.name, path: path.join(current, entry.name), kind: 'zip' })
      }
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const parent = current === path.parse(current).root ? null : path.dirname(current)
  res.json({ success: true, data: { current, parent, entries } })
})

// --- Virtual directory tree over the library snapshot ---
// The scan roots are a flat list; this endpoint exposes the subfolder
// hierarchy that actually contains videos, aggregated in memory from the
// snapshot (no filesystem walk, so it is safe to serve to every reader).
// `path` empty lists the roots; a subpath must sit inside a loaded root,
// which keeps the endpoint from probing arbitrary filesystem locations.
export function pathUnderRoot(childPath: string, rootPath: string): boolean {
  const child = path.resolve(childPath)
  const root = path.resolve(rootPath)
  const fold = (value: string) => (process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value)
  const normalizedRoot = fold(root.endsWith(path.sep) ? root : root + path.sep)
  return fold(child).startsWith(normalizedRoot)
}

app.get('/api/library/dirs', (req, res) => {
  const data = loadData(true)
  const snapshot = readLibrarySnapshotRows()
  const entries = Object.values(snapshot)
  const raw = typeof req.query.path === 'string' ? req.query.path.trim() : ''
  const dirName = (value: string) => value.split(/[\\/]/).filter(Boolean).pop() ?? value
  if (!raw) {
    const children = data.scanPaths.map(scanPath => ({
      name: dirName(scanPath),
      path: scanPath,
      count: entries.filter(entry => pathUnderRoot(entry.path, scanPath)).length,
    })).sort((a, b) => a.name.localeCompare(b.name))
    res.json({ success: true, data: { parent: null, children } })
    return
  }
  const requested = path.resolve(raw)
  const root = data.scanPaths.find(scanPath =>
    pathUnderRoot(requested, scanPath) || path.resolve(scanPath) === requested)
  if (!root) {
    res.status(400).json({ success: false, error: 'Path is not inside the loaded folders' })
    return
  }
  const prefix = requested.endsWith(path.sep) ? requested : requested + path.sep
  const childDirs = new Map<string, number>()
  let ownCount = 0
  for (const entry of entries) {
    if (!pathUnderRoot(entry.path, requested)) continue
    ownCount++
    const relative = entry.path.slice(prefix.length)
    // The tree expands one level at a time: only the FIRST segment of the
    // relative path is a child here (deeper levels come from expanding that
    // child). A single-segment relative path is a file sitting directly in
    // this folder — it contributes to the count but has no child node.
    const segments = relative.split(/[\\/]/)
    if (segments.length > 1 && segments[0]) {
      childDirs.set(segments[0], (childDirs.get(segments[0]) ?? 0) + 1)
    }
  }
  const children = [...childDirs.entries()].map(([segment, count]) => ({
    name: segment,
    path: path.join(requested, segment),
    count,
  })).sort((a, b) => a.name.localeCompare(b.name))
  const parent = path.resolve(requested) === path.resolve(root)
    ? null
    : path.dirname(requested)
  res.json({ success: true, data: { parent, children, count: ownCount } })
})

// Adding or removing scan paths decides which local folders the server reads
// and watches — a host decision, not something a LAN client may make.
// Windows and macOS volumes are case-insensitive: C:\Videos and c:\videos are
// the same folder, but path.resolve preserves the case it was given. Comparing
// raw strings let both roots coexist, and since the video id hashes the path
// string the same file then appeared twice, each with its own thumbnail,
// tags and progress.
export function scanPathKey(scanPath: string): string {
  const resolved = path.resolve(scanPath)
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
}

app.post('/api/scan-paths', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  const { path: scanPath } = req.body
  if (!scanPath || typeof scanPath !== 'string') {
    res.status(400).json({ success: false, error: 'Path is required' })
    return
  }
  const normalizedPath = path.resolve(scanPath)
  if (!fs.existsSync(normalizedPath)) {
    res.status(400).json({ success: false, error: 'Path does not exist' })
    return
  }
  const data = loadData()
  const alreadyPresent = data.scanPaths.some(existing => scanPathKey(existing) === scanPathKey(normalizedPath))
  if (!alreadyPresent) {
    data.scanPaths.push(normalizedPath)
    persistSetting('scanPaths')
    syncDuplicatePaths(data.scanPaths)
    syncLibraryWatchers(data.scanPaths)
    // First scan runs as an observable background job: the client polls the
    // progress endpoint and can cancel instead of staring at a spinner while a
    // large folder is walked synchronously inside the list request.
    if (isProductionListening()) startScanJob(normalizedPath)
  }
  res.json({ success: true, data: data.scanPaths })
})

// --- Explicit, cancellable scan (progress + ETA for the first big folder) ---
app.get('/api/library/scan-progress', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan progress is only available to local clients' })
    return
  }
  res.json({ success: true, data: { jobs: getScanJobs(loadData().scanPaths) } })
})

app.post('/api/library/scan', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scanning is only available to local clients' })
    return
  }
  const scanPaths = loadData().scanPaths
  const started = scanPaths.filter(scanPath => startScanJob(scanPath)?.state === 'scanning').length
  res.json({ success: true, data: { started, jobs: getScanJobs(scanPaths) } })
})

app.post('/api/library/scan/cancel', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scanning is only available to local clients' })
    return
  }
  const body = req.body ?? {}
  const scanPath = typeof body.scanPath === 'string' ? body.scanPath : undefined
  res.json({ success: true, data: { cancelled: cancelScanJob(scanPath) } })
})

app.delete('/api/scan-paths', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  const { path: scanPath } = req.body
  const data = loadData()
  data.scanPaths = data.scanPaths.filter(p => scanPathKey(p) !== scanPathKey(scanPath))
  persistSetting('scanPaths')
  // Files under a removed path stay on disk unlisted; they must not pose as
  // "vanished" candidates when identical files show up elsewhere later.
  pruneLibrarySnapshot(path.resolve(scanPath))
  // The removed folder must not keep serving cached entries.
  invalidateScanCache(path.resolve(scanPath))
  purgeScanSnapshot(path.resolve(scanPath))
  syncDuplicatePaths(data.scanPaths)
  syncLibraryWatchers(data.scanPaths)
  res.json({ success: true, data: data.scanPaths })
})

// --- Scan path prefix remap ---
// Renaming a root folder, moving the library to another drive, or restoring a
// machine onto a new disk changes every absolute path — and because video ids
// hash the full path, a plain rescan re-ids the whole library: tags, ratings,
// progress, faces, collections and watch history all detach, and the orphan
// cleanup (which also scrubs the daily backups) would then destroy them for
// good. This endpoint remaps the old prefix to the new one BEFORE any rescan:
// every snapshot row under the old prefix whose file exists at the new
// location migrates its id with the same machinery a batch move uses, so
// nothing detaches at all. Video files themselves are not touched — only ids,
// the snapshot, the configured scan paths and the per-id disk caches move.
//
// A row whose file is NOT at the new location is reported, never guessed at,
// and while there is one nothing is committed unless the request says
// `force: true`. A missing file usually means the move is still running — a
// copy half done, a folder half restored — and committing then would point
// the scan paths at the new prefix while that file is still only at the old
// one. The next scan would take it for gone and drop its snapshot row, after
// which the orphan cleanup (which scrubs the daily backups too) can erase its
// records for good. Such a job ends as 'blocked' with the list of what is
// missing; nothing has changed on disk or in the database.
export interface ScanPathRemapJob {
  state: 'planning' | 'blocked' | 'migrating' | 'done' | 'failed'
  total: number
  migratedCount: number
  current: string | null
  unmatched: Array<{ path: string; name: string }>
  error: string | null
  finishedAt: number | null
}
export const scanPathRemapJobs = new Map<string, ScanPathRemapJob>()
export const SCAN_PATH_REMAP_JOB_TTL_MS = 5 * 60 * 1000
export function pruneScanPathRemapJobs(): void {
  const now = Date.now()
  for (const [id, job] of scanPathRemapJobs) {
    if (job.finishedAt !== null && now - job.finishedAt > SCAN_PATH_REMAP_JOB_TTL_MS) scanPathRemapJobs.delete(id)
  }
}

app.post('/api/scan-paths/remap', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { oldPrefix, newPrefix, force } = req.body ?? {}
  if (typeof oldPrefix !== 'string' || !oldPrefix.trim() || typeof newPrefix !== 'string' || !newPrefix.trim()) {
    res.status(400).json({ success: false, error: 'An oldPrefix and a newPrefix are required' })
    return
  }
  // `force` commits the files that are there even when others are missing.
  // It has to be said outright; anything that is not the boolean is a typo.
  if (force !== undefined && typeof force !== 'boolean') {
    res.status(400).json({ success: false, error: 'force must be true or false' })
    return
  }
  const resolvedOld = path.resolve(oldPrefix.trim())
  const resolvedNew = path.resolve(newPrefix.trim())
  // Byte equality only: a case-only rename (Media → media) changes every id
  // just like a drive change does — the ids hash the path string verbatim —
  // so the lowercase comparison scanPathKey uses elsewhere must not reject it.
  if (resolvedOld === resolvedNew) {
    res.status(400).json({ success: false, error: 'The new path must differ from the old one' })
    return
  }
  if (!fs.existsSync(resolvedNew) || !fs.statSync(resolvedNew).isDirectory()) {
    res.status(400).json({ success: false, error: 'The new path does not exist' })
    return
  }
  pruneScanPathRemapJobs()
  if ([...scanPathRemapJobs.values()].some(job => job.finishedAt === null)) {
    res.status(409).json({ success: false, error: 'A remap is already running — poll its progress first' })
    return
  }
  // Planning is pure string work over the in-memory snapshot: every row under
  // the old prefix (case-insensitive on Windows) is a candidate. Whether the
  // file actually exists at the new location is checked in the job — thousands
  // of stats must not run on the request thread.
  const oldKey = scanPathKey(resolvedOld)
  const prefixKey = oldKey.endsWith(path.sep) ? oldKey : oldKey + path.sep
  const snapshot = loadLibrarySnapshot()
  const candidates: Array<{ oldId: string; name: string; rel: string }> = []
  for (const [id, entry] of Object.entries(snapshot)) {
    const entryKey = scanPathKey(entry.path)
    // scanPathKey resolves+lowercases; the entry path is already resolved, so
    // the lowercase form matches the prefix key while the slice below stays on
    // the original strings. Strictly-under-the-prefix only: a row exactly at
    // the prefix path itself cannot exist (the prefix is a directory).
    if (!entryKey.startsWith(prefixKey)) continue
    candidates.push({ oldId: id, name: entry.name, rel: entry.path.slice(resolvedOld.length) })
  }
  if (candidates.length === 0) {
    res.status(404).json({ success: false, error: 'No library entries are recorded under that path' })
    return
  }
  const jobId = `remap-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const job: ScanPathRemapJob = {
    state: 'planning', total: candidates.length, migratedCount: 0, current: null,
    unmatched: [], error: null, finishedAt: null,
  }
  scanPathRemapJobs.set(jobId, job)
  pumpScanPathRemap(job, resolvedOld, resolvedNew, candidates, force === true)
  res.status(202).json({ success: true, data: { started: true, jobId, total: candidates.length } })
})

export function pumpScanPathRemap(
  job: ScanPathRemapJob,
  resolvedOld: string,
  resolvedNew: string,
  candidates: Array<{ oldId: string; name: string; rel: string }>,
  force = false,
): void {
  void (async () => {
    const data = loadData()
    try {
      // Which files actually made it to the new location? Anything missing
      // stays untouched and is reported, never guessed at.
      const matched: Array<{ oldId: string; newPath: string; name: string }> = []
      for (const candidate of candidates) {
        job.current = candidate.name
        const newPath = resolvedNew + candidate.rel
        if (fs.existsSync(newPath)) {
          matched.push({ oldId: candidate.oldId, newPath, name: candidate.name })
        } else {
          job.unmatched.push({ path: resolvedOld + candidate.rel, name: candidate.name })
        }
      }
      // A file not there yet means the move is not finished. Nothing is
      // written until the caller says so with force: see the comment above
      // ScanPathRemapJob for what a commit would cost the missing files.
      if (job.unmatched.length > 0 && !force) {
        job.state = 'blocked'
        return
      }
      // Plain ids go to the lexicographically first path, matching how a
      // scanner resolves hash collisions; anything already claimed takes the
      // fingerprint-derived id, exactly like disambiguateIds.
      matched.sort((a, b) => (a.newPath < b.newPath ? -1 : a.newPath > b.newPath ? 1 : 0))
      const snapshot = loadLibrarySnapshot()
      const remappedOldIds = new Set(matched.map(entry => entry.oldId))
      const claimedIds = new Set(Object.keys(snapshot).filter(id => !remappedOldIds.has(id)))
      const idFor = (newPath: string): string => {
        const plain = generateVideoId(newPath)
        if (!claimedIds.has(plain)) {
          claimedIds.add(plain)
          return plain
        }
        const derived = plain + pathFingerprint(newPath)
        claimedIds.add(derived)
        return derived
      }
      // The old scan path values must be captured before the swap: the per-path
      // scan snapshot rows (videos + state) are keyed by exactly those strings.
      const oldKey = scanPathKey(resolvedOld)
      const oldPrefixKey = oldKey.endsWith(path.sep) ? oldKey : oldKey + path.sep
      const oldScanPathRows = data.scanPaths.filter(scanPath => {
        const key = scanPathKey(scanPath)
        return key === oldKey || key.startsWith(oldPrefixKey)
      })
      job.state = 'migrating'
      withDbTransaction(() => {
        for (const entry of matched) {
          job.current = entry.name
          const newId = idFor(entry.newPath)
          migrateVideoData(data, entry.oldId, newId)
          delete snapshot[entry.oldId]
          snapshot[newId] = {
            path: entry.newPath,
            name: entry.name,
            size: fs.statSync(entry.newPath).size,
          }
          job.migratedCount++
        }
        // Scan path rows under the old prefix move with the tree, so the next
        // scan walks the new location and finds files whose ids already match.
        data.scanPaths = data.scanPaths.map(scanPath => {
          const key = scanPathKey(scanPath)
          if (key !== oldKey && !key.startsWith(oldPrefixKey)) return scanPath
          return resolvedNew + scanPath.slice(resolvedOld.length)
        })
        persistSetting('scanPaths')
        for (const oldRow of oldScanPathRows) purgeScanSnapshot(oldRow)
        saveLibrarySnapshot(snapshot)
      })
      syncDuplicatePaths(data.scanPaths)
      syncLibraryWatchers(data.scanPaths)
      // The old subtree must not keep serving cached entries.
      invalidateScanCache(resolvedOld)
      job.state = 'done'
    } catch (err) {
      // The transaction rolled back; reload so a later persist cannot write the
      // half-migrated in-memory shape back. Cache dirs already renamed under
      // new ids regenerate on demand — they are caches, not records.
      reloadData()
      job.state = 'failed'
      job.error = err instanceof Error ? err.message : 'Scan path remap failed'
    } finally {
      job.current = null
      job.finishedAt = Date.now()
    }
  })()
}

app.get('/api/scan-paths/remap/progress', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  pruneScanPathRemapJobs()
  const jobId = typeof req.query.jobId === 'string' ? req.query.jobId : ''
  const job = scanPathRemapJobs.get(jobId)
  if (!job) {
    res.status(404).json({ success: false, error: 'Unknown remap job id — it never started or its result expired' })
    return
  }
  res.json({ success: true, data: {
    state: job.state,
    total: job.total,
    migratedCount: job.migratedCount,
    current: job.current,
    unmatched: job.unmatched,
    error: job.error,
  } })
})

// Explicit refresh: re-syncs the folder watchers against the current scan
// paths and answers live (uncached) path health. The routes above change scan
// paths and sync inline, an app-data import / backup restore syncs after the
// swap; this endpoint covers everything else — including a manual "the
// library looks stale" click — without the read endpoints having to carry the
// side effects (and the synchronous stat/readdir cost) themselves.
app.post('/api/library/refresh', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Library refresh is only available to local clients' })
    return
  }
  const data = loadData()
  syncLibraryWatchers(data.scanPaths)
  // Live (uncached) freshness, but off the event loop: a dead network share
  // must not freeze this request — or anything else — on its SMB timeout.
  const health = await scanPathsHealthAsync(data.scanPaths)
  res.json({ success: true, data: { scanPaths: data.scanPaths, health: { complete: isScanComplete(health), paths: health } } })
})

