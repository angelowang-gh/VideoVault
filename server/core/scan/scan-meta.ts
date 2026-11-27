import type { AppData, ScanPathDefault, VideoMeta } from '../types'
import { defaultMeta, persistVideoMetas } from '../data'
// Cross-module wiring (symbols moved with their owning state).
import { scanDirectoryRaw } from '../scan'


// --- Scan-path metadata defaults ---
// A standalone 19xx/20xx in a filename is almost always a release year. The
// last occurrence wins (matching the frontend parser in meta-suggest.ts), and
// the digits must not be part of a longer number, so "1080p" never qualifies.
export function inferVideoYear(fileName: string): number | null {
  const matches = [...fileName.matchAll(/(?:^|[^\d])(19\d{2}|20\d{2})(?![\d])/g)]
  if (matches.length === 0) return null
  return Number(matches[matches.length - 1][1])
}

// Fills blank fields of `meta` from the folder template and the filename year.
// The filename year outranks the template year: it is evidence about this one
// file, not a folder-wide guess. Returns true when anything changed.
export function fillMetaDefaults(meta: VideoMeta, fileName: string, defaults?: ScanPathDefault): boolean {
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
export function seedScanPathDefaults(data: AppData, scanPath: string): number {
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
export function applyScanPathDefaults(data: AppData, scanPath: string): { updated: number; fields: { country: number; scene: number; year: number; rating: number } } {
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

