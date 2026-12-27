import path from 'path'
import type { Stats } from 'node:fs'
import chokidar, { type FSWatcher } from 'chokidar'
import type { VideoInfo, VideoMeta, WatchState } from '../types'
import { defaultMeta, loadData } from '../data'
import { VIDEO_EXTENSIONS } from '../paths'
// Cross-module wiring (symbols moved with their owning state).
import { forceScanRevalidate, invalidateScanCache, scanCacheInvalidatedPaths, scanDirectoryRaw, scanRevalidateStartedAt, scheduleScanRevalidate } from '../scan'


// --- Library watching ---
// The scan signature already catches tree changes lazily, but clients only
// refetch when told to. Structure bumps (add/delete/move) restart the client's
// paged library load; meta bumps live in core/library-version.ts and merge in
// place through /api/videos/meta-delta.
export let structureVersion = 0
export let libraryWatchedKey = ''
export let libraryWatcher: FSWatcher | null = null
export let libraryChangeTimer: NodeJS.Timeout | null = null

// Bursts (a move, a batch delete, a download finishing) settle before the
// version bumps, so one change window costs a single client refresh.
// Events are attributed to the scan path that contains them and only that path
// is refreshed: the old unconditional global invalidation made the first list
// request after a single download walk every scan path synchronously, stalling
// playback and thumbnails on network drives or ten-thousand-file libraries.
export const pendingScanRefreshes = new Set<string>()
export let pendingGlobalRefresh = false

// Longest matching root wins, so nested scan paths stay independent.
// Both sides are resolved and case-folded first: the watcher reports paths in
// whatever casing the filesystem event carried, while the configured root may
// be a differently-cased/relative string. On a NAS that mismatch fell back to
// a global cold scan; the prefix table also keeps this off the hot path.
export function normaliseScanPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export let scanPathPrefixMemo: { key: string; prefixes: Array<{ root: string; scanPath: string }> } | null = null
export function scanPathPrefixes(): Array<{ root: string; scanPath: string }> {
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

export function scanPathForChange(changedPath: string): string | null {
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
export function refreshScanPathInBackground(dirPath: string): void {
  scanCacheInvalidatedPaths.delete(dirPath)
  scanRevalidateStartedAt.delete(dirPath)
  scheduleScanRevalidate(dirPath)
}

export function noteLibraryStructureChanged(changedPath?: string): void {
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
export let productionListening = false

// Browser and download-client partial files grow for as long as the download
// runs; every write would bump the library version and make every open client
// restart its paged library load. The watcher never tracks them — the rename
// to the final extension still arrives as a normal add.
export const DOWNLOAD_TEMP_EXTENSIONS = ['.opdownload', '.crdownload', '.part', '.!ut', '.tmp']
export function isDownloadTempPath(p: string): boolean {
  const lower = p.toLowerCase()
  return DOWNLOAD_TEMP_EXTENSIONS.some(ext => lower.endsWith(ext))
}

// The library only lists VIDEO_EXTENSIONS, yet camera folders routinely hold
// tens of thousands of sidecar .jpg/.png/.thm files. chokidar 5 opened a
// native fs.watch for every non-ignored file at startup, so passing them
// through kept the event loop busy for minutes — a folder with ~25k .jpg
// files stalled HTTP indefinitely (v0.3.3 ships that). chokidar 6 watches
// directories instead, but still stats every non-ignored entry and reports
// each one that arrives later, so this filter is what keeps the photos out on
// both versions.
// Directories always pass (stats omitted on the first stat-less probe also
// passes so a dotted folder name is never mistaken for a file extension).
// Sidecar subtitles are unaffected: scanSidecars() readdirSync's live.
export function isIgnoredLibraryWatchPath(p: string, stats?: Stats): boolean {
  if (isDownloadTempPath(p)) return true
  if (!stats || !stats.isFile()) return false
  return !VIDEO_EXTENSIONS.has(path.extname(p).toLowerCase())
}

export function syncLibraryWatchers(scanPaths: string[]): void {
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
    // Chokidar's default, kept on purpose. In chokidar 6 non-persistent only
    // unrefs the handles and timers; in 5 it also gave up same-path handle
    // sharing and the error listener. Neither is what stops the startup
    // storm — the filter above is — but there is no reason to opt out. Tests
    // never get here: productionListening is only set in the real server,
    // and shutdown calls closeLibraryWatchers().
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    ignored: isIgnoredLibraryWatchPath,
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
export function closeLibraryWatchers(): void {
  const closing = libraryWatcher
  libraryWatcher = null
  libraryWatchedKey = ''
  if (libraryChangeTimer) { clearTimeout(libraryChangeTimer); libraryChangeTimer = null }
  void closing?.close().catch(() => {})
}
// Watch rows are per profile, so callers pass a resolver for the slice they
// need instead of a raw map (whose keys stopped being bare video ids when
// household profiles arrived).
export function scanDirectory(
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

export function markProductionListening(): void { productionListening = true }
// True once the real HTTP listener is up. Background workers (the face
// pipeline) gate on this so the VM test harness — which stubs app.listen and
// would otherwise see every tick scan folders, fork ffmpeg or start network
// downloads — stays completely idle.
export function isProductionListening(): boolean { return productionListening }


// The scan core commits tree changes through this bump; the counter lives here
// with the watcher that also increments it on filesystem events.
export function bumpStructureVersion(): void { structureVersion++ }
