// Cache census (file counts and bytes per derived-asset directory), split out
// of data.ts. Importers keep resolving the exported names from './data'.
import fs from 'fs'
import path from 'path'
import { THUMB_DIR, METADATA_DIR, FACES_DIR, SHOTS_DIR, REMUX_DIR, HLS_DIR, SUBTITLE_DIR, MODELS_DIR } from './paths'

// Cheap directory census for the backup manifest and the settings-page cache
// panel: file counts and total bytes per derived-asset directory. The walk is
// one sync stat per cached file — milliseconds on an idle machine, seconds on
// a loaded one — and the settings panel polls this endpoint, so the result is
// memoized briefly. Backups read a census at most a few seconds stale, which
// is fine for an informational manifest.
const CACHE_STATS_TTL_MS = 5000
let cacheStatsMemo: { stats: Record<string, { files: number; bytes: number }>; at: number } | null = null

// The HLS tree is two levels deep now (master + one directory per ladder
// variant), so the census has to recurse; the other caches simply have no
// subdirectories and pay the same cost as before.
function countFilesRecursive(dir: string, stats: { files: number; bytes: number }): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      countFilesRecursive(full, stats)
      continue
    }
    try {
      const stat = fs.statSync(full)
      if (stat.isFile()) { stats.files++; stats.bytes += stat.size }
    } catch { /* vanished mid-walk */ }
  }
}

export function collectCacheStats(): Record<string, { files: number; bytes: number }> {
  if (cacheStatsMemo && Date.now() - cacheStatsMemo.at < CACHE_STATS_TTL_MS) return cacheStatsMemo.stats
  const stats: Record<string, { files: number; bytes: number }> = {}
  for (const [name, dir] of [
    ['thumbnails', THUMB_DIR], ['faces', FACES_DIR], ['remuxed', REMUX_DIR],
  ] as Array<[string, string]>) {
    stats[name] = { files: 0, bytes: 0 }
    try {
      for (const entry of fs.readdirSync(dir)) {
        try {
          const stat = fs.statSync(path.join(dir, entry))
          if (stat.isFile()) { stats[name].files++; stats[name].bytes += stat.size }
        } catch { /* vanished mid-walk */ }
      }
    } catch { /* no dir yet */ }
  }
  // Shots live one directory per video; HLS one directory per video (holding
  // the master plus one subdirectory per ladder variant); subtitles one
  // directory per video as well.
  for (const [name, dir] of [
    ['shots', SHOTS_DIR], ['hls', HLS_DIR], ['subtitles', SUBTITLE_DIR], ['metadata', METADATA_DIR],
  ] as Array<[string, string]>) {
    stats[name] = { files: 0, bytes: 0 }
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        countFilesRecursive(path.join(dir, entry.name), stats[name])
      }
    } catch { /* no dir yet */ }
  }
  // Models are not a rebuildable cache: they are the ~191 MB ONNX download an
  // offline machine cannot fetch again. They are counted here so the restore
  // manifest reports them missing instead of silently implying that a cache
  // rebuild is enough. The packs are nested one level deep.
  stats.models = { files: 0, bytes: 0 }
  const walkModels = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) { walkModels(target); continue }
      try {
        const stat = fs.statSync(target)
        if (stat.isFile()) { stats.models.files++; stats.models.bytes += stat.size }
      } catch { /* vanished mid-walk */ }
    }
  }
  try { walkModels(MODELS_DIR) } catch { /* no models dir (first run / never downloaded) */ }
  cacheStatsMemo = { stats, at: Date.now() }
  return stats
}

// The memoized census can be up to 5s stale — fine for an informational
// panel, wrong at the one moment cache state actually changes on purpose:
// right after a restore, the manifest diff must see the caches as they are
// NOW, not as the pre-restore poll remembered them.
export function collectCacheStatsFresh(): Record<string, { files: number; bytes: number }> {
  cacheStatsMemo = null
  return collectCacheStats()
}

// The last census as it stands, however old, without walking a single
// directory. /api/metrics reports it together with its timestamp: asking the
// census itself would rewalk every cache on each scrape once the 5s memo
// expired, and a large library turns that walk into seconds of blocked event
// loop. A settings page or the daily backup refreshes it; a scrape only reads.
export function peekCacheStats(): { stats: Record<string, { files: number; bytes: number }>; at: number } | null {
  return cacheStatsMemo
}


// Callers that just changed the derived caches (eviction, rebuilds) reset the
// memo so the next census reflects reality immediately.
export function resetCacheStatsMemo(): void { cacheStatsMemo = null }
