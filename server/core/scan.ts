import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import chokidar, { type FSWatcher } from 'chokidar'
import type { AppData, ScanPathDefault, VideoInfo, VideoMeta, WatchState } from './types'
import { VIDEO_EXTENSIONS, SHOTS_DIR, THUMB_DIR, getFaceThumbPath, getMetadataDir, getRemuxPath, getAllHlsDirs, getSubtitleDir } from './paths'
import { defaultMeta, loadData, persistVideoPurge, persistScanSnapshot, loadScanSnapshot, persistVideoMetas, purgeVideoProfileRows } from './data'
import { getMetaVersion, getCollectionsVersion } from './library-version'

// --- Helpers ---

function generateVideoId(filePath: string): string {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

// FNV-1a over the full path; used only to break an id collision, never as the
// primary id (changing the scheme would orphan every stored record).
function pathFingerprint(filePath: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < filePath.length; i++) {
    hash ^= filePath.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

// The path hash is 32 bits: at ten thousand files a collision is ~1% likely,
// and the library indexes rows by id, so the second file used to vanish without
// any trace (and overwrite the first one's row). Collisions are rare but
// silent, so detect them and give the non-canonical file a stable derived id —
// its records may start empty, but it stays visible.
function disambiguateIds(entries: RawVideoEntry[]): RawVideoEntry[] {
  const groups = new Map<string, RawVideoEntry[]>()
  for (const entry of entries) {
    const list = groups.get(entry.id)
    if (list) list.push(entry)
    else groups.set(entry.id, [entry])
  }
  let collisions = 0
  const result: RawVideoEntry[] = []
  for (const [id, list] of groups) {
    if (list.length < 2) { result.push(list[0]); continue }
    // Deterministic owner: the lexicographically first path keeps the plain id,
    // so repeated scans of an unchanged tree always agree.
    const sorted = [...list].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    for (let index = 0; index < sorted.length; index++) {
      const entry = sorted[index]
      if (index === 0) { result.push(entry); continue }
      collisions++
      const derived = id + pathFingerprint(entry.path)
      console.warn('[scan] video id collision — keeping both files:', id, sorted[0].path, entry.path, '→', derived)
      result.push({ ...entry, id: derived })
    }
  }
  if (collisions > 0) console.warn('[scan]', collisions, 'video id collision(s) resolved while indexing')
  return result
}

// Mirrors of the frontend classifiers, used when the server fills in
// resolution / orientation / duration itself (device probing, face frames).
function classifyResolution(width: number, height: number): string {
  const longer = Math.max(width, height)
  if (longer >= 3840) return '4K'
  if (longer >= 2560) return '2K'
  if (longer >= 1920) return '1080p'
  if (longer >= 1280) return '720p'
  if (longer >= 640) return '480p'
  return 'other'
}

function classifyOrientation(width: number, height: number): string {
  if (width > height) return 'landscape'
  if (height > width) return 'portrait'
  return 'square'
}

function classifyDuration(seconds: number): string {
  const minutes = seconds / 60
  if (minutes < 1) return '<1min'
  if (minutes < 5) return '1-5min'
  if (minutes < 10) return '5-10min'
  if (minutes < 30) return '10-30min'
  if (minutes < 60) return '30-60min'
  return '>60min'
}
// --- Scan-path metadata defaults ---
// A standalone 19xx/20xx in a filename is almost always a release year. The
// last occurrence wins (matching the frontend parser in meta-suggest.ts), and
// the digits must not be part of a longer number, so "1080p" never qualifies.
function inferVideoYear(fileName: string): number | null {
  const matches = [...fileName.matchAll(/(?:^|[^\d])(19\d{2}|20\d{2})(?![\d])/g)]
  if (matches.length === 0) return null
  return Number(matches[matches.length - 1][1])
}

// Fills blank fields of `meta` from the folder template and the filename year.
// The filename year outranks the template year: it is evidence about this one
// file, not a folder-wide guess. Returns true when anything changed.
function fillMetaDefaults(meta: VideoMeta, fileName: string, defaults?: ScanPathDefault): boolean {
  let changed = false
  const year = inferVideoYear(fileName) ?? defaults?.year
  if (year !== undefined && year !== null && (meta.year === undefined || meta.year === null)) {
    meta.year = year
    changed = true
  }
  if (defaults) {
    if (defaults.country && !meta.country) { meta.country = defaults.country; changed = true }
    if (defaults.scene && !meta.scene) { meta.scene = defaults.scene; changed = true }
    // rating 0 means "unrated", so a template rating only ever fills that
    // blank — a video someone actually rated keeps its stars. The source mark
    // keeps folder defaults distinguishable from hand-set ratings.
    if (defaults.rating && defaults.rating > 0 && meta.rating === 0) {
      meta.rating = defaults.rating
      meta.ratingSource = 'folder'
      changed = true
    }
  }
  return changed
}

// Videos without a stored metadata row have never been edited, probed or
// filled: the folder template plus a filename year is strictly better than the
// bare default they would otherwise project. Runs from the videos list request
// so a freshly dropped file picks its folder's baseline up on first sight.
// Videos that already have a row are deliberately untouched — their values are
// user-curated or probe-written, and applyScanPathDefaults owns backfilling.
function seedScanPathDefaults(data: AppData, scanPath: string): number {
  const defaults = data.scanPathDefaults?.[scanPath]
  const touched: string[] = []
  for (const entry of scanDirectoryRaw(scanPath)) {
    if (data.videoMeta[entry.id]) continue
    const meta = { ...defaultMeta }
    if (fillMetaDefaults(meta, entry.name, defaults)) {
      data.videoMeta[entry.id] = meta
      touched.push(entry.id)
    }
  }
  if (touched.length) persistVideoMetas(touched)
  return touched.length
}

// Explicit user action for one scan path: walk every video, fill blank fields
// from the template and filename years, and never overwrite a set value. With
// no template configured this degenerates to a pure filename-year backfill.
function applyScanPathDefaults(data: AppData, scanPath: string): { updated: number; fields: { country: number; scene: number; year: number; rating: number } } {
  const defaults = data.scanPathDefaults?.[scanPath]
  const fields = { country: 0, scene: 0, year: 0, rating: 0 }
  const touched: string[] = []
  for (const entry of scanDirectoryRaw(scanPath)) {
    const existing = data.videoMeta[entry.id]
    if (existing) {
      const before = { country: existing.country, scene: existing.scene, year: existing.year ?? null, rating: existing.rating }
      const meta = { ...existing }
      if (!fillMetaDefaults(meta, entry.name, defaults)) continue
      data.videoMeta[entry.id] = meta
      touched.push(entry.id)
      if (meta.country !== before.country) fields.country++
      if (meta.scene !== before.scene) fields.scene++
      if ((meta.year ?? null) !== before.year) fields.year++
      if (meta.rating !== before.rating) fields.rating++
    } else {
      const meta = { ...defaultMeta }
      if (!fillMetaDefaults(meta, entry.name, defaults)) continue
      data.videoMeta[entry.id] = meta
      touched.push(entry.id)
      if (meta.country) fields.country++
      if (meta.scene) fields.scene++
      if (meta.year !== null && meta.year !== undefined) fields.year++
      if (meta.rating > 0) fields.rating++
    }
  }
  if (touched.length) persistVideoMetas(touched)
  return { updated: touched.length, fields }
}

// --- Library scan cache ---
// A recursive scan stats every file below a scan path. Repeating it on every
// request blocked the event loop for seconds on larger libraries, and the video
// endpoint re-scanned on every range request issued while seeking. Cache the raw
// file entries (no tags / meta / watch state) per scan path and decorate them on
// each call, so metadata updates never invalidate the cache.
export interface RawVideoEntry {
  id: string
  name: string
  path: string
  size: number
  extension: string
  lastModified: number
}

export interface ScanCacheEntry {
  entries: RawVideoEntry[]
  rootSignature: string
}

const scanCache = new Map<string, ScanCacheEntry>()

let scanCacheGeneration = 0
const scanCacheInvalidatedPaths = new Set<string>()
// Directories the last walk of each scan path could not enumerate. Root-level
// failures already surface as 'failed'/'offline', but a subtree that becomes
// unreadable (permissions, a dropped mount, a file vanished mid-walk) would
// otherwise look like an empty folder and make "the videos are gone" actions
// (orphan cleanup, snapshot rebuilds) proceed on partial data.
const scanUnreadableDirs = new Map<string, Set<string>>()
// Global invalidation disables cold-start snapshots for the rest of this process.
let scanSnapshotsAllowed = true

// Signature of the whole tree below a scan path: one readdir per directory plus
// a stat per entry. Directory mtimes catch adds/deletes/renames; file size and
// mtime catch in-place replacement or re-encoding under the same name (the old
// name-only signature never noticed, leaving a stale cached entry and a stale
// snapshot size that broke move pairing). Kept a plain string: only compared,
// never digested.
function computeRootSignature(dirPath: string): string | null {
  let signature = ''
  // Real paths of directory links already descended into. Folder symlinks and
  // Windows junctions are followed, and this set is what stops a link cycle.
  const visitedLinks = new Set<string>()
  try { visitedLinks.add(fs.realpathSync(dirPath)) } catch { /* readdir reports it below */ }
  // Only the root being unreadable means "no trustworthy signature" (the
  // caller then treats the path as offline). A subtree that cannot be
  // enumerated contributes a stable marker and the walk continues: returning
  // null for any nested failure made every revalidation drop the cache and
  // bump structureVersion, so one unreadable subfolder caused a full rescan
  // every two seconds and clients reloading the list the whole time.
  const visit = (dir: string, prefix: string, isRoot: boolean): boolean => {
    let items: fs.Dirent[]
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      if (isRoot) return false
      signature += `${prefix}!unreadable|u|0\n`
      return true
    }
    for (const item of items) {
      const full = path.join(dir, item.name)
      let stat: fs.Stats | null = null
      try {
        stat = fs.statSync(full)
      } catch { /* unreadable or vanished: the name still distinguishes it */ }
      const size = stat?.size ?? 0
      const mtimeMs = stat?.mtimeMs ?? 0
      if (item.isDirectory()) {
        signature += `${prefix}${item.name}|d|${mtimeMs}\n`
        visit(full, `${prefix}${item.name}/`, false)
      } else if (item.isSymbolicLink()) {
        if (stat?.isDirectory()) {
          // A linked folder is content, not a leaf: recurse like a real folder.
          // A real path already seen means a loop (or the same target twice),
          // so record the link but do not descend — finite walk, stable output.
          signature += `${prefix}${item.name}|l|${mtimeMs}\n`
          let real: string | null = null
          try { real = fs.realpathSync(full) } catch { /* unreadable target */ }
          if (real !== null && !visitedLinks.has(real)) {
            visitedLinks.add(real)
            visit(full, `${prefix}${item.name}/`, false)
          }
        } else {
          signature += `${prefix}${item.name}|o|${size}|${mtimeMs}\n`
        }
      } else {
        signature += `${prefix}${item.name}|${item.isFile() ? 'f' : 'o'}|${size}|${mtimeMs}\n`
      }
    }
    return true
  }
  return visit(dirPath, '', true) ? signature : null
}

// Async twin of computeRootSignature — byte-identical output for an unchanged
// tree, so signatures computed on the cold (synchronous) path stay comparable
// with the ones the background revalidation produces. Running off the request
// thread is the whole point: the sync version blocks the event loop for as
// long as the tree has entries.
async function computeRootSignatureAsync(dirPath: string): Promise<string | null> {
  let signature = ''
  // Byte-identical to computeRootSignature, including the unreadable-subtree
  // marker and the linked-folder rules — cold and background signatures must
  // stay comparable.
  const visitedLinks = new Set<string>()
  try { visitedLinks.add(await fsp.realpath(dirPath)) } catch { /* readdir reports it below */ }
  const visit = async (dir: string, prefix: string, isRoot: boolean): Promise<boolean> => {
    let items: fs.Dirent[]
    try {
      items = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      if (isRoot) return false
      signature += `${prefix}!unreadable|u|0\n`
      return true
    }
    for (const item of items) {
      const full = path.join(dir, item.name)
      let stat: fs.Stats | null = null
      try {
        stat = await fsp.stat(full)
      } catch { /* unreadable or vanished: the name still distinguishes it */ }
      const size = stat?.size ?? 0
      const mtimeMs = stat?.mtimeMs ?? 0
      if (item.isDirectory()) {
        signature += `${prefix}${item.name}|d|${mtimeMs}\n`
        await visit(full, `${prefix}${item.name}/`, false)
      } else if (item.isSymbolicLink()) {
        if (stat?.isDirectory()) {
          signature += `${prefix}${item.name}|l|${mtimeMs}\n`
          let real: string | null = null
          try { real = await fsp.realpath(full) } catch { /* unreadable target */ }
          if (real !== null && !visitedLinks.has(real)) {
            visitedLinks.add(real)
            await visit(full, `${prefix}${item.name}/`, false)
          }
        } else {
          signature += `${prefix}${item.name}|o|${size}|${mtimeMs}\n`
        }
      } else {
        signature += `${prefix}${item.name}|${item.isFile() ? 'f' : 'o'}|${size}|${mtimeMs}\n`
      }
    }
    return true
  }
  return await visit(dirPath, '', true) ? signature : null
}

// --- Scan progress ---
// The first walk of a large folder used to show nothing but a spinner: the
// synchronous cold path blocked the request and the background revalidation
// was invisible. An explicit scan job walks asynchronously, reports
// scanned/total directories (the total comes from a cheap readdir-only
// pre-count), and can be cancelled — cancellation never writes the cache or
// bumps the structure version, so the library keeps whatever it had before.

export interface ScanJobState {
  scanPath: string
  state: 'scanning' | 'done' | 'cancelled' | 'failed'
  dirsDone: number
  dirsTotal: number | null
  filesFound: number
  currentPath: string | null
  startedAt: number
  updatedAt: number
  finishedAt: number | null
  error: string | null
}

class ScanCancelledError extends Error {
  constructor() { super('scan cancelled'); this.name = 'ScanCancelledError' }
}

interface ScanWalkOptions {
  onProgress?: (progress: { dirsDone: number; dirsTotal: number | null; filesFound: number; currentPath: string }) => void
  isCancelled?: () => boolean
}

const scanJobs = new Map<string, ScanJobState>()
const scanJobCancelled = new Set<string>()
const SCAN_JOB_TTL_MS = 5 * 60 * 1000

function pruneScanJobs(now = Date.now()): void {
  for (const [key, job] of scanJobs) {
    if (job.finishedAt !== null && now - job.finishedAt > SCAN_JOB_TTL_MS) scanJobs.delete(key)
  }
}

// readdir-only count (no per-entry stat): cheap enough to run before the real
// walk and accurate enough for a progress bar. Mirrors the link-cycle rules.
async function countDirectoriesAsync(dirPath: string): Promise<number> {
  const visitedLinks = new Set<string>()
  try { visitedLinks.add(await fsp.realpath(dirPath)) } catch { /* readdir reports it below */ }
  let count = 0
  const visit = async (dir: string): Promise<void> => {
    let items: fs.Dirent[]
    try {
      items = await fsp.readdir(dir, { withFileTypes: true })
    } catch { return }
    count++
    for (const item of items) {
      const full = path.join(dir, item.name)
      if (item.isDirectory()) { await visit(full); continue }
      if (!item.isSymbolicLink()) continue
      let stat: fs.Stats
      try { stat = await fsp.stat(full) } catch { continue }
      if (!stat.isDirectory()) continue
      let real: string | null = null
      try { real = await fsp.realpath(full) } catch { real = null }
      if (real === null || visitedLinks.has(real)) continue
      visitedLinks.add(real)
      await visit(full)
    }
  }
  await visit(dirPath)
  return count
}

async function scanDirectoryRawAsync(dirPath: string, options: ScanWalkOptions = {}): Promise<RawVideoEntry[]> {
  const { onProgress, isCancelled } = options
  const checkCancelled = () => { if (isCancelled?.()) throw new ScanCancelledError() }
  checkCancelled()
  const entries: RawVideoEntry[] = []
  const unreadable = new Set<string>()
  let dirsDone = 0
  const dirsTotal = onProgress ? await countDirectoriesAsync(dirPath) : null
  // Mirrors the signature walk: linked folders are followed until a real path
  // repeats, which is what keeps a link cycle from recursing forever.
  const visitedLinks = new Set<string>()
  try { visitedLinks.add(await fsp.realpath(dirPath)) } catch { /* readdir reports it below */ }
  async function walk(dir: string): Promise<void> {
    checkCancelled()
    let items: fs.Dirent[]
    try {
      items = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      unreadable.add(dir)
      dirsDone++
      onProgress?.({ dirsDone, dirsTotal, filesFound: entries.length, currentPath: dir })
      return // skip directories we can't read, exactly like the sync walk
    }
    dirsDone++
    onProgress?.({ dirsDone, dirsTotal, filesFound: entries.length, currentPath: dir })
    for (const entry of items) {
      checkCancelled()
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (entry.isSymbolicLink()) {
        // Symlinks report neither isFile nor isDirectory; stat follows the link.
        let stat: fs.Stats
        try {
          stat = await fsp.stat(fullPath)
        } catch { continue /* vanished mid-walk or a broken link */ }
        if (stat.isDirectory()) {
          let real: string | null = null
          try { real = await fsp.realpath(fullPath) } catch { real = null }
          if (real === null || visitedLinks.has(real)) continue
          visitedLinks.add(real)
          await walk(fullPath)
          continue
        }
        if (!stat.isFile()) continue
        const ext = path.extname(entry.name).toLowerCase()
        if (!VIDEO_EXTENSIONS.has(ext)) continue
        entries.push({
          id: generateVideoId(fullPath),
          name: entry.name,
          path: fullPath,
          size: stat.size,
          extension: ext.slice(1),
          lastModified: stat.mtimeMs,
        })
        continue
      }
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!VIDEO_EXTENSIONS.has(ext)) continue
      try {
        const stat = await fsp.stat(fullPath)
        entries.push({
          id: generateVideoId(fullPath),
          name: entry.name,
          path: fullPath,
          size: stat.size,
          extension: ext.slice(1),
          lastModified: stat.mtimeMs,
        })
      } catch { /* vanished mid-walk; the next revalidation drops it */ }
    }
  }
  await walk(dirPath)
  scanUnreadableDirs.set(dirPath, unreadable)
  return disambiguateIds(entries)
}

// Starts (or returns the already running) explicit scan for one configured
// folder. Unlike the background revalidation this one is observable through
// getScanJobs() and cancellable; a cancelled run leaves the cache, the
// snapshot and the structure version exactly as they were.
export function startScanJob(scanPath: string): ScanJobState | null {
  const target = path.resolve(scanPath)
  const existing = scanJobs.get(target)
  if (existing?.state === 'scanning') return existing
  const configured = loadData().scanPaths.some(entry => path.resolve(entry) === target)
  if (!configured) return null
  pruneScanJobs()
  const now = Date.now()
  const job: ScanJobState = {
    scanPath: target,
    state: 'scanning',
    dirsDone: 0,
    dirsTotal: null,
    filesFound: 0,
    currentPath: target,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    error: null,
  }
  scanJobs.set(target, job)
  scanJobCancelled.delete(target)
  void (async () => {
    try {
      const entries = await scanDirectoryRawAsync(target, {
        onProgress: progress => {
          if (scanJobs.get(target) !== job) return
          job.dirsDone = progress.dirsDone
          job.dirsTotal = progress.dirsTotal
          job.filesFound = progress.filesFound
          job.currentPath = progress.currentPath
          job.updatedAt = Date.now()
        },
        isCancelled: () => scanJobs.get(target) === job && scanJobCancelled.has(target),
      })
      if (scanJobs.get(target) !== job || scanJobCancelled.has(target)) {
        job.state = 'cancelled'
        job.finishedAt = Date.now()
        job.updatedAt = job.finishedAt
        return
      }
      const signature = await computeRootSignatureAsync(target)
      if (scanJobs.get(target) !== job || scanJobCancelled.has(target)) {
        job.state = 'cancelled'
        job.finishedAt = Date.now()
        job.updatedAt = job.finishedAt
        return
      }
      if (signature !== null) {
        scanCache.set(target, { entries, rootSignature: signature })
        scanCacheGeneration++
        videoRawIndex = null
        try { persistScanSnapshot(target, entries) } catch { /* the next scan persists again */ }
        // Only a committed scan notifies clients; a cancelled one must not.
        structureVersion++
      }
      job.state = 'done'
      job.finishedAt = Date.now()
      job.updatedAt = job.finishedAt
      job.currentPath = null
      job.filesFound = entries.length
      job.dirsDone = job.dirsTotal ?? job.dirsDone
    } catch (err) {
      job.state = err instanceof ScanCancelledError ? 'cancelled' : 'failed'
      job.error = err instanceof ScanCancelledError ? null : (err instanceof Error ? err.message : 'scan failed')
      job.finishedAt = Date.now()
      job.updatedAt = job.finishedAt
    } finally {
      scanJobCancelled.delete(target)
    }
  })()
  return job
}

// Requests cancellation. The running walk stops at the next directory or
// entry boundary, so a multi-hour network walk still costs one directory.
export function cancelScanJob(scanPath?: string): string[] {
  const targets = scanPath ? [path.resolve(scanPath)] : [...scanJobs.keys()]
  const cancelled: string[] = []
  for (const target of targets) {
    const job = scanJobs.get(target)
    if (!job || job.state !== 'scanning') continue
    scanJobCancelled.add(target)
    cancelled.push(target)
  }
  return cancelled
}

export function getScanJobs(scanPaths: string[]): ScanJobState[] {
  pruneScanJobs()
  const want = new Set(scanPaths.map(entry => path.resolve(entry)))
  return [...scanJobs.values()]
    .filter(job => want.has(job.scanPath))
    .sort((a, b) => (a.scanPath < b.scanPath ? -1 : a.scanPath > b.scanPath ? 1 : 0))
}

// Revalidation bookkeeping: at most one background refresh per scan path, and
// at most one start per interval, so a burst of requests costs one walk.
const scanRevalidateInFlight = new Map<string, Promise<void>>()
const scanRevalidateStartedAt = new Map<string, number>()
// A watcher `change` is an in-place edit (overwrite, re-encode) that can leave
// directory mtimes untouched; consume this flag to force one rewalk even if
// the signature happens to compare equal (coarse mtime resolution).
const forceScanRevalidate = new Set<string>()
const SCAN_REVALIDATE_MIN_INTERVAL_MS = 2000

function scheduleScanRevalidate(dirPath: string): void {
  // An explicit scan job owns this path while it runs; the watcher will
  // revalidate again after it commits.
  if (scanJobs.get(dirPath)?.state === 'scanning') return
  const cached = scanCache.get(dirPath)
  // A cold path has no cache entry yet; it still needs the walk below. The
  // previous early return meant a watcher event on an uncached path (e.g. right
  // after removing and re-adding a scan root) never refreshed anything.
  if (scanRevalidateInFlight.has(dirPath)) return
  const now = Date.now()
  if (now - (scanRevalidateStartedAt.get(dirPath) ?? 0) < SCAN_REVALIDATE_MIN_INTERVAL_MS) return
  scanRevalidateStartedAt.set(dirPath, now)
  const force = forceScanRevalidate.delete(dirPath)
  const work = (async () => {
    const signature = await computeRootSignatureAsync(dirPath)
    if (scanCache.get(dirPath) !== cached) return
    if (signature === null) {
      invalidateScanCache(dirPath)
      structureVersion++
      return
    }
    if (!force && cached && cached.rootSignature === signature) return
    const entries = await scanDirectoryRawAsync(dirPath)
    const afterSignature = await computeRootSignatureAsync(dirPath)
    // Never overwrite a newer scan or accept a tree that changed mid-walk.
    if (scanCache.get(dirPath) !== cached || afterSignature !== signature) return
    scanCache.set(dirPath, { entries, rootSignature: signature })
    scanCacheGeneration++
    videoRawIndex = null
    try { persistScanSnapshot(dirPath, entries) } catch { /* the next scan persists again */ }
    // Notify without invalidating the fresh cache and forcing a second scan.
    structureVersion++
  })()
  const tracked = work.catch(() => { /* best effort; the next request revalidates again */ })
    .finally(() => { scanRevalidateInFlight.delete(dirPath) })
  scanRevalidateInFlight.set(dirPath, tracked)
}

function scanDirectoryRaw(dirPath: string): RawVideoEntry[] {
  const cached = scanCache.get(dirPath)
  // A running explicit scan serves whatever was cached before it; blocking the
  // request on a second synchronous walk would defeat the progress/cancel UI.
  if (scanJobs.get(dirPath)?.state === 'scanning') return cached?.entries ?? []
  if (cached && productionListening) {
    // Served without any tree walk: the signature used to readdir every
    // directory synchronously on every request, blocking the event loop on
    // larger libraries. Freshness now comes from the watcher-driven
    // invalidation plus the background revalidation.
    scheduleScanRevalidate(dirPath)
    return cached.entries
  }
  // Invalidated paths must not reload the same stale snapshot.
  if (!cached && scanSnapshotsAllowed && !scanCacheInvalidatedPaths.has(dirPath) && productionListening) {
    // Cold start with a populated database: serve the last persisted snapshot
    // and let the background revalidation prove it, instead of blocking the
    // first request on a full recursive walk. A stale snapshot only costs one
    // asynchronous rescan plus a version bump.
    const snapshot = loadScanSnapshot(dirPath)
    if (snapshot !== null) {
      scanCache.set(dirPath, { entries: snapshot, rootSignature: '' })
      scanCacheGeneration++
      scheduleScanRevalidate(dirPath)
      return snapshot
    }
  }
  scanCacheInvalidatedPaths.delete(dirPath)
  if (cached) {
    // No watcher is running (the test harness never marks production
    // listening), so this synchronous signature check is the only change
    // detector — and those callers need live freshness on the next request.
    const signature = computeRootSignature(dirPath)
    if (signature === null || signature !== cached.rootSignature) {
      scanCache.delete(dirPath)
      scanCacheGeneration++
    } else {
      return cached.entries
    }
  }

  const entries: RawVideoEntry[] = []
  const unreadable = new Set<string>()
  // Same linked-folder rule as the signature and async walks: follow the link
  // unless its real path already appeared, so a cycle costs a finite walk.
  const visitedLinks = new Set<string>()
  try { visitedLinks.add(fs.realpathSync(dirPath)) } catch { /* readdir reports it below */ }

  function walk(dir: string) {
    let items: fs.Dirent[]
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      unreadable.add(dir)
      return // skip directories we can't read
    }
    for (const entry of items) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
        continue
      }
      if (entry.isSymbolicLink()) {
        // Symlinks report neither isFile nor isDirectory; stat follows the link.
        let stat: fs.Stats
        try {
          stat = fs.statSync(fullPath)
        } catch {
          continue
        }
        if (stat.isDirectory()) {
          let real: string | null = null
          try { real = fs.realpathSync(fullPath) } catch { real = null }
          if (real === null || visitedLinks.has(real)) continue
          visitedLinks.add(real)
          walk(fullPath)
          continue
        }
        if (!stat.isFile()) continue
        const ext = path.extname(entry.name).toLowerCase()
        if (!VIDEO_EXTENSIONS.has(ext)) continue
        entries.push({
          id: generateVideoId(fullPath),
          name: entry.name,
          path: fullPath,
          size: stat.size,
          extension: ext.slice(1),
          lastModified: stat.mtimeMs,
        })
        continue
      }
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!VIDEO_EXTENSIONS.has(ext)) continue
      // One unreadable/locked/vanished file must not drop the rest of this
      // directory, so the stat gets its own guard (the directory readdir is
      // the only all-or-nothing step).
      let stat: fs.Stats
      try {
        stat = fs.statSync(fullPath)
      } catch {
        continue
      }
      entries.push({
        id: generateVideoId(fullPath),
        name: entry.name,
        path: fullPath,
        size: stat.size,
        extension: ext.slice(1),
        lastModified: stat.mtimeMs,
      })
    }
  }

  walk(dirPath)
  scanUnreadableDirs.set(dirPath, unreadable)
  const unique = disambiguateIds(entries)
  const signature = computeRootSignature(dirPath)
  // An unreadable root yields no stable signature and an empty walk; caching it
  // (the old `?? ''`) hid the library behind an unmatchable signature and made
  // every later request re-walk. Leave the cache empty instead — the path health
  // check reports it as offline/unreadable.
  if (signature !== null) {
    scanCache.set(dirPath, { entries: unique, rootSignature: signature })
    scanCacheGeneration++
    try { persistScanSnapshot(dirPath, unique) } catch { /* the next scan persists again */ }
  }
  return unique
}

// Drop cached entries for one scan path (or all of them when omitted).
function invalidateScanCache(dirPath?: string): void {
  if (dirPath) {
    scanCache.delete(dirPath)
    scanUnreadableDirs.delete(dirPath)
    scanCacheInvalidatedPaths.add(dirPath)
    // A removed folder must not pop back into the cache when its scan finishes.
    if (scanJobs.get(dirPath)?.state === 'scanning') scanJobCancelled.add(dirPath)
  } else {
    scanCache.clear()
    scanUnreadableDirs.clear()
    scanCacheInvalidatedPaths.clear()
    forceScanRevalidate.clear()
    scanSnapshotsAllowed = false
    for (const [key, job] of scanJobs) {
      if (job.state === 'scanning') scanJobCancelled.add(key)
    }
  }
  scanCacheGeneration++
  videoRawIndex = null
}

// A full scan over every loaded folder — with zero offline roots — has rebuilt
// the snapshot table from fresh walks, so cold-start snapshots are trustworthy
// again. Without this restore the global invalidation (batch ops, trash
// empties, imports) disabled cold snapshots for the rest of the process, and
// every later cold cache fell into a full synchronous tree walk.
function restoreScanSnapshots(): void {
  scanSnapshotsAllowed = true
}
// --- Library watching ---
// The scan signature already catches tree changes lazily, but clients only
// refetch when told to. Structure bumps (add/delete/move) restart the client's
// paged library load; meta bumps live in core/library-version.ts and merge in
// place through /api/videos/meta-delta.
let structureVersion = 0
let libraryWatchedKey = ''
let libraryWatcher: FSWatcher | null = null
let libraryChangeTimer: NodeJS.Timeout | null = null

// Bursts (a move, a batch delete, a download finishing) settle before the
// version bumps, so one change window costs a single client refresh.
// Events are attributed to the scan path that contains them and only that path
// is refreshed: the old unconditional global invalidation made the first list
// request after a single download walk every scan path synchronously, stalling
// playback and thumbnails on network drives or ten-thousand-file libraries.
const pendingScanRefreshes = new Set<string>()
let pendingGlobalRefresh = false

// Longest matching root wins, so nested scan paths stay independent.
// Both sides are resolved and case-folded first: the watcher reports paths in
// whatever casing the filesystem event carried, while the configured root may
// be a differently-cased/relative string. On a NAS that mismatch fell back to
// a global cold scan; the prefix table also keeps this off the hot path.
function normaliseScanPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

let scanPathPrefixMemo: { key: string; prefixes: Array<{ root: string; scanPath: string }> } | null = null
function scanPathPrefixes(): Array<{ root: string; scanPath: string }> {
  const scanPaths = loadData().scanPaths
  const key = JSON.stringify(scanPaths)
  if (scanPathPrefixMemo?.key === key) return scanPathPrefixMemo.prefixes
  const prefixes = scanPaths.map(scanPath => {
    const root = normaliseScanPath(scanPath)
    return { root: root.endsWith(path.sep) ? root : root + path.sep, scanPath }
  })
  scanPathPrefixMemo = { key, prefixes }
  return prefixes
}

function scanPathForChange(changedPath: string): string | null {
  const target = normaliseScanPath(changedPath)
  let match: { root: string; scanPath: string } | null = null
  for (const entry of scanPathPrefixes()) {
    if (target !== entry.root.slice(0, -path.sep.length) && !target.startsWith(entry.root)) continue
    if (!match || entry.root.length > match.root.length) match = entry
  }
  return match?.scanPath ?? null
}

// Keep the current entries (requests stay non-blocking) and let the background
// revalidation replace them; a cold path loads its persisted snapshot and is
// revalidated in the same way.
function refreshScanPathInBackground(dirPath: string): void {
  scanCacheInvalidatedPaths.delete(dirPath)
  scanRevalidateStartedAt.delete(dirPath)
  scheduleScanRevalidate(dirPath)
}

function noteLibraryStructureChanged(changedPath?: string): void {
  if (changedPath) {
    const scanPath = scanPathForChange(changedPath)
    if (scanPath) pendingScanRefreshes.add(scanPath)
    else pendingGlobalRefresh = true
  } else {
    pendingGlobalRefresh = true
  }
  if (libraryChangeTimer) return
  const timer = setTimeout(() => {
    libraryChangeTimer = null
    const global = pendingGlobalRefresh
    const paths = [...pendingScanRefreshes]
    pendingGlobalRefresh = false
    pendingScanRefreshes.clear()
    if (global) {
      invalidateScanCache()
      // The cache is gone, so the next request rescans synchronously; bumping
      // here is the only notification needed.
      structureVersion++
    } else {
      // Targeted refresh: the bump must wait until the background walk has
      // actually replaced the cached entries. Bumping here made clients fetch
      // the pre-change list, then reload again seconds later.
      for (const dirPath of paths) refreshScanPathInBackground(dirPath)
    }
  }, 800)
  // The bump must never delay shutdown or test exit by itself.
  timer.unref?.()
  libraryChangeTimer = timer
}

// Watching starts only once the production listener is up. The VM-based tests
// stub app.listen, so the chokidar handles never exist in test runners (and
// with persistent handles they would otherwise keep those runners alive).
let productionListening = false

// Browser and download-client partial files grow for as long as the download
// runs; every write would bump the library version and make every open client
// restart its paged library load. The watcher never tracks them — the rename
// to the final extension still arrives as a normal add.
const DOWNLOAD_TEMP_EXTENSIONS = ['.opdownload', '.crdownload', '.part', '.!ut', '.tmp']
function isDownloadTempPath(p: string): boolean {
  const lower = p.toLowerCase()
  return DOWNLOAD_TEMP_EXTENSIONS.some(ext => lower.endsWith(ext))
}

function syncLibraryWatchers(scanPaths: string[]): void {
  if (!productionListening) return
  const key = JSON.stringify(scanPaths)
  if (key === libraryWatchedKey) return
  libraryWatchedKey = key
  const closing = libraryWatcher
  libraryWatcher = null
  void closing?.close().catch(() => {})
  if (!scanPaths.length) return
  const watcher = chokidar.watch(scanPaths, {
    ignoreInitial: true,
    depth: 16,
    // Express already holds the event loop, so the watcher does not need to
    // keep it alive; persistent handles would otherwise pin test runners.
    persistent: false,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    ignored: isDownloadTempPath,
  })
  const relevant = new Set(['add', 'change', 'unlink', 'addDir', 'unlinkDir'])
  watcher.on('all', (event: string, changedPath: string) => {
    if (!relevant.has(event)) return
    // An in-place change may keep both the name and the directory mtime; mark
    // its root so the revalidation rewalks instead of trusting the signature.
    if (event === 'change') {
      const root = scanPathForChange(changedPath)
      if (root) forceScanRevalidate.add(root)
    }
    noteLibraryStructureChanged(changedPath)
  })
  watcher.on('error', (err: unknown) => console.error('[watch]', err instanceof Error ? err.message : err))
  libraryWatcher = watcher
}

// Shutdown: release the chokidar handles and the debounced version bump, so
// nothing fires against a draining server. The next syncLibraryWatchers()
// rebuilds the watch from scratch (the key is reset below on purpose).
function closeLibraryWatchers(): void {
  const closing = libraryWatcher
  libraryWatcher = null
  libraryWatchedKey = ''
  if (libraryChangeTimer) { clearTimeout(libraryChangeTimer); libraryChangeTimer = null }
  void closing?.close().catch(() => {})
}
// Watch rows are per profile, so callers pass a resolver for the slice they
// need instead of a raw map (whose keys stopped being bare video ids when
// household profiles arrived).
function scanDirectory(
  dirPath: string,
  videoTags: Record<string, string[]>,
  videoMeta: Record<string, VideoMeta>,
  watchFor?: (videoId: string) => WatchState | null,
): VideoInfo[] {
  return scanDirectoryRaw(dirPath).map(entry => ({
    id: entry.id,
    name: entry.name,
    path: entry.path,
    size: entry.size,
    extension: entry.extension,
    lastModified: entry.lastModified,
    tagIds: videoTags[entry.id] || [],
    meta: videoMeta[entry.id] || { ...defaultMeta },
    watch: watchFor?.(entry.id) ?? null,
  }))
}

// --- Scan path health ---
// The scan itself cannot distinguish an unplugged external drive from an
// empty folder — both yield zero entries because readdir errors are swallowed
// per directory. Anything that concludes "the videos are gone" from a scan
// (orphan cleanup, move detection, snapshot rebuilds) must check this verdict
// first: 'offline' means the path is not there right now, 'failed' means it
// exists but cannot be enumerated.
export type ScanPathStatus = 'online' | 'offline' | 'failed'

export interface ScanPathHealth {
  path: string
  status: ScanPathStatus
  // Subdirectories the last completed walk could not enumerate. The root can
  // answer while a nested folder is unreadable, so this is the only signal
  // that the entry list is incomplete rather than the folder being empty.
  unreadableDirs: number
}

function scanPathStatus(scanPath: string): ScanPathStatus {
  let stat: fs.Stats
  try {
    stat = fs.statSync(scanPath)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'offline' : 'failed'
  }
  if (!stat.isDirectory()) return 'failed'
  try { fs.readdirSync(scanPath, { withFileTypes: true }) } catch { return 'failed' }
  return 'online'
}

// --- Async health verdicts ---
// A sync stat on a dead network share blocks the event loop for the whole SMB
// connect timeout — the async twin answers off the request thread with a hard
// timeout, so a hanging stat can never freeze playback and thumbnails. The
// underlying fs promise may outlive the timeout (nothing can cancel a hung
// SMB stat); the in-flight map keeps one job per path so the abandoned
// promises do not pile up, and each job still settles within the budget.
const SCAN_HEALTH_TIMEOUT_MS = 3000
const healthInFlight = new Map<string, Promise<ScanPathStatus>>()

function withHealthTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), SCAN_HEALTH_TIMEOUT_MS)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

async function scanPathStatusAsync(scanPath: string): Promise<ScanPathStatus> {
  const existing = healthInFlight.get(scanPath)
  if (existing) return existing
  const job = (async () => {
    try {
      const stat = await withHealthTimeout(fsp.stat(scanPath), `stat ${scanPath}`)
      if (!stat.isDirectory()) return 'failed'
      await withHealthTimeout(fsp.readdir(scanPath), `readdir ${scanPath}`)
      return 'online'
    } catch (err) {
      if (err instanceof Error && err.message.endsWith('timed out')) return 'failed'
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'offline' : 'failed'
    } finally {
      healthInFlight.delete(scanPath)
    }
  })()
  healthInFlight.set(scanPath, job)
  return job
}

async function scanPathsHealthAsync(scanPaths: string[]): Promise<ScanPathHealth[]> {
  return Promise.all(scanPaths.map(async scanPath => ({
    path: scanPath,
    status: await scanPathStatusAsync(scanPath),
    unreadableDirs: scanUnreadableDirs.get(scanPath)?.size ?? 0,
  })))
}

function scanPathsHealth(scanPaths: string[]): ScanPathHealth[] {
  return scanPaths.map(scanPath => ({
    path: scanPath,
    status: scanPathStatus(scanPath),
    unreadableDirs: scanUnreadableDirs.get(scanPath)?.size ?? 0,
  }))
}

// The directories under a scan root that the last walk could not enumerate.
// Anything that reads an absence as a deletion (snapshot pruning, move
// detection, orphan cleanup) must carry these subtrees forward instead.
export function scanUnreadableDirPaths(scanPath: string): string[] {
  return [...(scanUnreadableDirs.get(scanPath) ?? [])]
}

// The per-call verdict costs a stat + readdir on every scan root. Pointed at a
// slow or unplugged network drive, one call used to block the event loop for
// the whole connect timeout — and the video-list endpoint paid that on EVERY
// page request. In production the answer is therefore served from a short-TTL
// cache that is refreshed OFF the event loop: the cached (possibly stale)
// verdict answers instantly and the async twin re-probes in the background.
// Until the first verdict arrives the answer fails closed ('offline'), which
// only briefly gates destructive operations — never a wrong delete. The test
// harness never marks production listening, so it keeps the live per-call
// freshness its assertions rely on.
const SCAN_HEALTH_CACHE_TTL_MS = 2000
let scanHealthCache: { key: string; at: number; health: ScanPathHealth[] } | null = null
let scanHealthRefresh: Promise<void> | null = null
// `unknownVerdict` decides what a folder with no verdict yet answers:
// - 'offline' (default, fail-closed): destructive gates and status displays
//   prefer refusing over guessing.
// - 'online': the library row builder walks the folder anyway — the walk
//   itself records unreadable roots, so a dead share costs one slow walk and
//   the snapshot machinery carries its videos forward; answering 'offline'
//   here would blank the whole listing on the first request after boot.
function scanPathsHealthCached(scanPaths: string[], unknownVerdict: 'offline' | 'online' = 'offline'): ScanPathHealth[] {
  if (!productionListening) return scanPathsHealth(scanPaths)
  const key = JSON.stringify(scanPaths)
  const cached = scanHealthCache
  if (cached && cached.key === key && Date.now() - cached.at < SCAN_HEALTH_CACHE_TTL_MS) return cached.health
  if (!scanHealthRefresh) {
    scanHealthRefresh = scanPathsHealthAsync(scanPaths)
      .then(health => { scanHealthCache = { key, at: Date.now(), health } })
      .catch(() => { /* keep the previous verdict; the next TTL expiry retries */ })
      .finally(() => { scanHealthRefresh = null })
  }
  if (cached && cached.key === key) return cached.health
  // No verdict for this folder set yet: answer the provisional health instead
  // of blocking on a hanging SMB stat.
  return scanPaths.map(scanPath => ({ path: scanPath, status: unknownVerdict, unreadableDirs: 0 }))
}

// True only when every loaded folder was fully readable for this scan.
function isScanComplete(health: ScanPathHealth[]): boolean {
  return health.every(entry => entry.status === 'online' && entry.unreadableDirs === 0)
}

function getActiveVideoIds(data: AppData): Set<string> {
  const ids = new Set<string>()
  for (const scanPath of data.scanPaths) {
    for (const video of scanDirectory(scanPath, data.videoTags, data.videoMeta)) {
      ids.add(video.id)
    }
  }
  return ids
}
function purgeVideoData(data: AppData, videoId: string) {
  delete data.videoMeta[videoId]
  delete data.videoTags[videoId]
  purgeVideoProfileRows(data, videoId)
  delete data.faceProcessed[videoId]
  for (const collection of data.collections ?? []) {
    collection.items = collection.items.filter(item => item.videoId !== videoId)
  }
  // Suppressed false positives of a purged video are meaningless without it.
  const removedSuppressedIds = Object.entries(data.faceSuppressed ?? {})
    .filter(([, entry]) => entry && entry.videoId === videoId)
    .map(([id]) => id)
  for (const id of removedSuppressedIds) delete data.faceSuppressed[id]
  const removedFaces = Object.entries(data.faces)
    .filter(([, face]) => face && face.videoId === videoId)
    .map(([faceId]) => faceId)
  const affectedClusters = new Set<string>()
  for (const faceId of removedFaces) {
    const face = data.faces[faceId]
    if (face) affectedClusters.add(face.clusterId)
    delete data.faces[faceId]
    try { fs.rmSync(getFaceThumbPath(faceId), { force: true }) } catch { /* best effort */ }
  }
  for (const cluster of Object.values(data.faceClusters)) {
    if (cluster) cluster.faceIds = cluster.faceIds.filter(id => !removedFaces.includes(id))
  }
  for (const suffix of ['.jpg', '.cover.jpg']) {
    try { fs.rmSync(path.join(THUMB_DIR, `${videoId}${suffix}`), { force: true }) } catch { /* best effort */ }
  }
  // Downloaded online posters belong to this video only.
  try { fs.rmSync(getMetadataDir(videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  try { fs.rmSync(path.join(SHOTS_DIR, videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  try { fs.rmSync(getSubtitleDir(videoId), { recursive: true, force: true }) } catch { /* best effort */ }
  try { fs.rmSync(getRemuxPath(videoId), { force: true }) } catch { /* best effort */ }
  for (const dir of getAllHlsDirs(videoId)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  hlsHook.forgetProgress(videoId)
  persistVideoPurge(videoId, [...affectedClusters], removedSuppressedIds)
}
// Cross-device renames fail, so a move falls back to copy + verify + unlink.
// The verify is a full chunk-by-chunk byte comparison: a size check alone once
// passed a truncated or mid-write copy (equal sizes, different bytes) and then
// deleted the only source copy the user had. Async because these calls used to
// run on the request thread: a 4 GB cross-drive copy held the whole event loop
// (every HLS stream, thumbnail and API call frozen) for the duration.
export async function verifyCopiedFile(from: string, to: string): Promise<void> {
  const [fromStat, toStat] = await Promise.all([fsp.stat(from), fsp.stat(to)])
  if (fromStat.size !== toStat.size) {
    throw new Error('cross-drive copy could not be verified')
  }
  const chunkSize = 1024 * 1024
  const sourceBuffer = Buffer.alloc(chunkSize)
  const targetBuffer = Buffer.alloc(chunkSize)
  const sourceFd = await fsp.open(from, 'r')
  const targetFd = await fsp.open(to, 'r')
  try {
    let position = 0
    for (;;) {
      const sourceBytes = (await sourceFd.read(sourceBuffer, 0, chunkSize, position)).bytesRead
      const targetBytes = (await targetFd.read(targetBuffer, 0, chunkSize, position)).bytesRead
      if (sourceBytes !== targetBytes
        || !sourceBuffer.subarray(0, sourceBytes).equals(targetBuffer.subarray(0, targetBytes))) {
        throw new Error('cross-drive copy could not be verified')
      }
      if (sourceBytes === 0) return
      position += sourceBytes
    }
  } finally {
    await Promise.allSettled([sourceFd.close(), targetFd.close()])
  }
}

export async function moveVideoFile(from: string, to: string): Promise<void> {
  try {
    await fsp.rename(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await fsp.copyFile(from, to)
    try {
      await verifyCopiedFile(from, to)
    } catch (err) {
      try { await fsp.rm(to, { force: true }) } catch { /* best effort */ }
      throw err
    }
    await fsp.rm(from, { force: true })
  }
}
// --- Raw video lookup index ---
// Shared by /video-stream (hit per range request) and findVideo (hit by
// thumbnails, shots, progress and every other per-video endpoint). Resolving
// an id through scanDirectory costs a decorated walk of every scan path —
// hundreds of milliseconds of synchronous event-loop blocking per call on
// large libraries, which stalled playback behind the background
// face-detection streams and thumbnail generation. An index hit whose file
// still stats is served immediately; any miss or vanished file falls back to
// exactly one fresh scan, keeping the freshness of a per-request scan for
// moves, renames, new files and removed scan paths.
let videoRawIndex: Map<string, RawVideoEntry> | null = null

function getVideoRawIndex(): Map<string, RawVideoEntry> {
  if (!videoRawIndex) {
    videoRawIndex = new Map()
    for (const scanPath of loadData(true).scanPaths) {
      if (fs.existsSync(scanPath)) {
        for (const entry of scanDirectoryRaw(scanPath)) videoRawIndex.set(entry.id, entry)
      }
    }
  }
  return videoRawIndex
}

// Index hit plus a live file answers immediately; anything else rebuilds once
// from a fresh scan before giving up.
function lookupVideoRaw(videoId: string): RawVideoEntry | null {
  const statEntry = (entry: RawVideoEntry | undefined): RawVideoEntry | null => {
    if (!entry) return null
    try {
      return fs.statSync(entry.path).isFile() ? entry : null
    } catch {
      return null
    }
  }
  const hit = statEntry(videoRawIndex?.get(videoId))
  if (hit) return hit
  videoRawIndex = null
  return statEntry(getVideoRawIndex().get(videoId))
}

// `profileId` scopes the projected watch row; callers that do not care about
// progress get the default member, which is the shared household slice.
function findVideo(data: AppData, videoId: string, profileId: string = 'default'): VideoInfo | null {
  const raw = lookupVideoRaw(videoId)
  if (!raw) return null
  return {
    id: raw.id,
    name: raw.name,
    path: raw.path,
    size: raw.size,
    extension: raw.extension,
    lastModified: raw.lastModified,
    tagIds: data.videoTags[raw.id] || [],
    meta: data.videoMeta[raw.id] || { ...defaultMeta },
    watch: data.watchState[`${profileId}:${raw.id}`] ?? null,
  }
}

// Registered by routes/stream.ts: lets cache migration and purge stop a
// running live transcode and drop its progress entry without a
// route-to-route import cycle.
export const hlsHook: {
  abandon: (videoId: string, reason: string) => void
  forgetProgress: (videoId: string) => void
} = { abandon: () => {}, forgetProgress: () => {} }

export function markProductionListening(): void { productionListening = true }
// True once the real HTTP listener is up. Background workers (the face
// pipeline) gate on this so the VM test harness — which stubs app.listen and
// would otherwise see every tick scan folders, fork ffmpeg or start network
// downloads — stays completely idle.
export function isProductionListening(): boolean { return productionListening }
export function getLibraryVersion(): { structureVersion: number; metaVersion: number; collectionsVersion: number } {
  return { structureVersion, metaVersion: getMetaVersion(), collectionsVersion: getCollectionsVersion() }
}

// Without a watcher, synchronous tree signatures remain the freshness authority.
export function getScanFreshnessStamp(scanPaths: string[]): string {
  if (productionListening) return `v${structureVersion}:g${scanCacheGeneration}`
  return JSON.stringify([scanCacheGeneration, scanPaths.map(computeRootSignature)])
}

export {
  generateVideoId, pathFingerprint, classifyDuration, classifyResolution, classifyOrientation, scanDirectoryRaw, invalidateScanCache, restoreScanSnapshots, scanDirectory,
  getActiveVideoIds, noteLibraryStructureChanged, syncLibraryWatchers, closeLibraryWatchers, purgeVideoData,
  lookupVideoRaw, findVideo, scanPathStatus, scanPathsHealth, scanPathsHealthAsync, scanPathsHealthCached, isScanComplete, scheduleScanRevalidate,
  inferVideoYear, seedScanPathDefaults, applyScanPathDefaults,
}