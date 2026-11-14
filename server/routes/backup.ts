import fs from 'fs'
import path from 'path'
import express from 'express'
import type { AppData } from '../core/types'
import { app } from '../app'
import { loadData, persistAllData, replaceState, backupDatabaseFile, getState, DEFAULT_CACHE_LIMIT_BYTES, DEFAULT_SHOTS_CACHE_LIMIT_BYTES, listDatabaseBackupsDetailed, restoreDatabaseBackup, readSupplementalExport, defaultMeta } from '../core/data'
import type { SupplementalExport, DeletedVideoRecord } from '../core/data'
import { DEFAULT_COUNTRIES, DEFAULT_SCENES, DEFAULT_PERSONS } from '../core/paths'
import { isLocalControlRequest } from '../core/access'
import { syncLibraryWatchers } from '../core/scan'

// --- App data export / import (manual backup for disaster recovery) ---

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(entry => typeof entry === 'string')

// The supplemental datasets are optional: payloads written before they existed
// import as before, and those tables are then left untouched rather than
// cleared. Rows that fail shape checks are dropped, never fatal — losing one
// hash row must not reject an otherwise valid restore.
function normalizeSupplement(raw: unknown): { supplement?: Partial<SupplementalExport> } | { error: string } {
  if (raw === undefined) return {}
  if (!isRecord(raw)) return { error: 'datasets must be an object when present' }
  const supplement: Partial<SupplementalExport> = {}
  if (Array.isArray(raw.playEvents)) {
    supplement.playEvents = raw.playEvents.flatMap(entry => {
      if (!isRecord(entry) || typeof entry.videoId !== 'string') return []
      if (!isFiniteNumber(entry.startedAt) || !isFiniteNumber(entry.lastActiveAt)
        || !isFiniteNumber(entry.lastPosition) || !isFiniteNumber(entry.secondsWatched)) return []
      return [{
        videoId: entry.videoId, startedAt: entry.startedAt, lastActiveAt: entry.lastActiveAt,
        lastPosition: entry.lastPosition, secondsWatched: entry.secondsWatched,
      }]
    })
  }
  if (Array.isArray(raw.faceMergeHistory)) {
    supplement.faceMergeHistory = raw.faceMergeHistory.flatMap(entry => {
      if (!isRecord(entry) || typeof entry.id !== 'string' || !isFiniteNumber(entry.createdAt)) return []
      // `data` is the stored JSON blob; an export may carry it parsed or raw.
      const blob = typeof entry.data === 'string' ? entry.data
        : isRecord(entry.data) || Array.isArray(entry.data) ? JSON.stringify(entry.data) : null
      if (!blob) return []
      return [{
        id: entry.id,
        createdAt: entry.createdAt,
        undoneAt: isFiniteNumber(entry.undoneAt) ? entry.undoneAt : null,
        data: blob,
      }]
    })
  }
  if (Array.isArray(raw.recentlyDeleted)) {
    supplement.recentlyDeleted = raw.recentlyDeleted.flatMap(entry => {
      if (!isRecord(entry) || typeof entry.videoId !== 'string' || typeof entry.path !== 'string'
        || typeof entry.name !== 'string' || !isFiniteNumber(entry.size) || !isFiniteNumber(entry.deletedAt)) return []
      const record: DeletedVideoRecord = {
        videoId: entry.videoId,
        path: entry.path,
        name: entry.name,
        size: entry.size,
        deletedAt: entry.deletedAt,
        meta: isRecord(entry.meta) ? (entry.meta as unknown as DeletedVideoRecord['meta']) : null,
        tagIds: isStringArray(entry.tagIds) ? entry.tagIds : [],
        watch: isRecord(entry.watch) ? (entry.watch as unknown as DeletedVideoRecord['watch']) : null,
        collectionIds: isStringArray(entry.collectionIds) ? entry.collectionIds : [],
      }
      return [record]
    })
  }
  if (Array.isArray(raw.librarySnapshot)) {
    supplement.librarySnapshot = raw.librarySnapshot.flatMap(entry => {
      if (!isRecord(entry) || typeof entry.videoId !== 'string' || typeof entry.path !== 'string'
        || typeof entry.name !== 'string' || !isFiniteNumber(entry.size)) return []
      return [{ videoId: entry.videoId, path: entry.path, name: entry.name, size: entry.size }]
    })
  }
  if (Array.isArray(raw.duplicateHashes)) {
    supplement.duplicateHashes = raw.duplicateHashes.flatMap(entry => {
      if (!isRecord(entry) || typeof entry.statKey !== 'string' || !isFiniteNumber(entry.updatedAt)) return []
      return [{
        statKey: entry.statKey,
        sample: typeof entry.sample === 'string' ? entry.sample : null,
        full: typeof entry.full === 'string' ? entry.full : null,
        updatedAt: entry.updatedAt,
      }]
    })
  }
  return { supplement }
}

// Structural gate for imports: a file missing core keys is rejected instead of
// silently replacing live data with defaults. Optional sections are normalized.
// Entry-level validation is just as important as the top-level shape: the
// persist path binds every field straight into SQLite, so a single malformed
// face/watch row used to surface as a raw "better-sqlite3: values were not
// provided" error after the live data had already been cleared. Malformed
// entries are dropped row by row instead.

const isNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(entry => isFiniteNumber(entry))

function normalizeImportedMeta(raw: unknown): AppData['videoMeta'][string] | null {
  if (!isRecord(raw)) return null
  const meta = { ...defaultMeta, ...(raw as unknown as AppData['videoMeta'][string]) }
  // The required columns are what the rest of the server assumes; coerce them
  // here so an import can never leave undefined in a persisted row.
  meta.rating = isFiniteNumber(meta.rating) ? meta.rating : 0
  meta.country = typeof meta.country === 'string' ? meta.country : ''
  meta.scene = typeof meta.scene === 'string' ? meta.scene : ''
  meta.person = typeof meta.person === 'string' ? meta.person : ''
  return meta
}

function normalizeImportedFaces(raw: Record<string, unknown>): AppData['faces'] {
  const faces: AppData['faces'] = {}
  for (const entry of Object.values(raw)) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.videoId !== 'string'
      || typeof entry.clusterId !== 'string' || !isNumberArray(entry.descriptor)
      || !isFiniteNumber(entry.createdAt)) continue
    faces[entry.id] = {
      id: entry.id,
      videoId: entry.videoId,
      clusterId: entry.clusterId,
      descriptor: entry.descriptor,
      createdAt: entry.createdAt,
      engine: typeof entry.engine === 'string' ? entry.engine : undefined,
    }
  }
  return faces
}

function normalizeImportedClusters(raw: Record<string, unknown>): AppData['faceClusters'] {
  const clusters: AppData['faceClusters'] = {}
  for (const entry of Object.values(raw)) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string'
      || !isNumberArray(entry.centroid) || !Array.isArray(entry.faceIds)
      || !entry.faceIds.every(id => typeof id === 'string') || !isFiniteNumber(entry.createdAt)) continue
    clusters[entry.id] = {
      id: entry.id,
      name: entry.name,
      centroid: entry.centroid,
      faceIds: entry.faceIds,
      createdAt: entry.createdAt,
      engine: typeof entry.engine === 'string' ? entry.engine : undefined,
      anchored: entry.anchored === true ? true : undefined,
    }
  }
  return clusters
}

function normalizeImportedSuppressed(raw: Record<string, unknown>): AppData['faceSuppressed'] {
  const suppressed: AppData['faceSuppressed'] = {}
  for (const entry of Object.values(raw)) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.videoId !== 'string'
      || !isNumberArray(entry.descriptor) || !isFiniteNumber(entry.createdAt)) continue
    suppressed[entry.id] = {
      id: entry.id,
      videoId: entry.videoId,
      descriptor: entry.descriptor,
      createdAt: entry.createdAt,
      engine: typeof entry.engine === 'string' ? entry.engine : undefined,
    }
  }
  return suppressed
}

function normalizeImportedWatchState(raw: Record<string, unknown>): AppData['watchState'] {
  const watchState: AppData['watchState'] = {}
  for (const [videoId, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || !isFiniteNumber(entry.position) || entry.position < 0
      || !isFiniteNumber(entry.duration) || entry.duration < 0
      || typeof entry.watched !== 'boolean' || !isFiniteNumber(entry.lastPlayedAt)) continue
    watchState[videoId] = {
      position: entry.position,
      duration: entry.duration,
      watched: entry.watched,
      lastPlayedAt: entry.lastPlayedAt,
    }
  }
  return watchState
}

function validateImportedAppData(raw: unknown): { data: AppData; supplement?: Partial<SupplementalExport> } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'The import must be a JSON object' }
  }
  const value = raw as Record<string, unknown>
  if (!Array.isArray(value.tags)) return { error: 'Missing tags array' }
  if (value.tags.some(t => !isRecord(t) || typeof t.id !== 'string' || typeof t.name !== 'string')) {
    return { error: 'tags entries need string id and name' }
  }
  if (!isRecord(value.videoTags)) return { error: 'Missing videoTags object' }
  if (!isRecord(value.videoMeta)) return { error: 'Missing videoMeta object' }
  if (!Array.isArray(value.scanPaths) || value.scanPaths.some(p => typeof p !== 'string')) {
    return { error: 'scanPaths must be an array of strings' }
  }
  const videoTags: AppData['videoTags'] = {}
  for (const [videoId, tagIds] of Object.entries(value.videoTags as Record<string, unknown>)) {
    if (!Array.isArray(tagIds)) continue
    const cleaned = tagIds.filter(tagId => typeof tagId === 'string')
    if (cleaned.length > 0) videoTags[videoId] = cleaned
  }
  const videoMeta: AppData['videoMeta'] = {}
  for (const [videoId, meta] of Object.entries(value.videoMeta as Record<string, unknown>)) {
    const normalized = normalizeImportedMeta(meta)
    if (normalized) videoMeta[videoId] = normalized
  }
  const faceProcessed: AppData['faceProcessed'] = {}
  if (isRecord(value.faceProcessed)) {
    for (const [videoId, processed] of Object.entries(value.faceProcessed)) {
      if (processed === true) faceProcessed[videoId] = true
    }
  }
  const data: AppData = {
    tags: (value.tags as Array<{ id: string; name: string; color?: string }>).map(t => ({
      id: t.id,
      name: t.name,
      color: typeof t.color === 'string' ? t.color : 'blue',
    })),
    // Malformed rows are dropped, never fatal: one bad entry must not abort a
    // restore that is otherwise valid.
    videoTags,
    videoMeta,
    countries: Array.isArray(value.countries) ? (value.countries as string[]) : DEFAULT_COUNTRIES,
    scenes: Array.isArray(value.scenes) ? (value.scenes as string[]) : DEFAULT_SCENES,
    persons: Array.isArray(value.persons) ? (value.persons as string[]) : DEFAULT_PERSONS,
    scanPaths: value.scanPaths as string[],
    // Folder metadata templates: optional like every settings section; older
    // payloads predate the feature and import with no templates.
    scanPathDefaults: isRecord(value.scanPathDefaults) ? (value.scanPathDefaults as AppData['scanPathDefaults']) : {},
    // Convert settings ride along with exports; older payloads get defaults.
    convertEncoder: typeof value.convertEncoder === 'string' ? value.convertEncoder : 'auto',
    convertQuality: Number.isInteger(value.convertQuality) ? (value.convertQuality as number) : 19,
    cacheLimitBytes: Number.isInteger(value.cacheLimitBytes) ? (value.cacheLimitBytes as number) : DEFAULT_CACHE_LIMIT_BYTES,
    shotsCacheLimitBytes: Number.isInteger(value.shotsCacheLimitBytes)
      ? (value.shotsCacheLimitBytes as number)
      : DEFAULT_SHOTS_CACHE_LIMIT_BYTES,
    dlnaEnabled: typeof value.dlnaEnabled === 'boolean' ? value.dlnaEnabled : true,
    faceProcessed,
    faces: isRecord(value.faces) ? normalizeImportedFaces(value.faces) : {},
    faceClusters: isRecord(value.faceClusters) ? normalizeImportedClusters(value.faceClusters) : {},
    // Suppressed false-positive faces are optional like the rest of the face
    // sections; older backups predate them.
    faceSuppressed: isRecord(value.faceSuppressed) ? normalizeImportedSuppressed(value.faceSuppressed) : {},
    watchState: isRecord(value.watchState) ? normalizeImportedWatchState(value.watchState) : {},
    // Collections are optional on import; malformed entries are dropped, not fatal.
    collections: Array.isArray(value.collections)
      ? (value.collections as unknown[]).flatMap(entry => {
          if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string'
            || !Array.isArray(entry.items)) return []
          const items: AppData['collections'][number]['items'] = []
          const seen = new Set<string>()
          for (const item of entry.items) {
            if (!isRecord(item) || typeof item.videoId !== 'string' || seen.has(item.videoId)) continue
            seen.add(item.videoId)
            items.push({ videoId: item.videoId, addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now() })
          }
          return [{
            id: entry.id,
            name: entry.name,
            createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
            items,
          }]
        })
      : [],
  }
  const normalized = normalizeSupplement(value.datasets)
  if ('error' in normalized) return normalized
  return { data, supplement: normalized.supplement }
}

app.get('/api/app-data/export', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data export is only available to local clients' })
    return
  }
  const data = loadData(true)
  // formatVersion marks payloads that carry the supplemental tables; older
  // exports import fine and simply leave those tables untouched.
  const payload = { formatVersion: 2, ...data, datasets: readSupplementalExport() }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="app-data-${stamp}.json"`)
  // A file download, not an API response: the body is the importable document
  // itself, so it deliberately has no { success, data } envelope. Import accepts
  // exactly this shape back.
  res.send(JSON.stringify(payload, null, 2))
})

app.post('/api/app-data/import', (req, res) => {
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON file is required' })
    return
  }
  const result = validateImportedAppData(req.body)
  if ('error' in result) {
    res.status(400).json({ success: false, error: result.error })
    return
  }
  // The pre-import backup means a bad import is always recoverable.
  const backupPath = backupDatabaseFile()
  persistAllData(result.data, result.supplement)
  replaceState(result.data)
  const imported = result.data
  // The import may carry a different folder list: re-sync the watchers here so
  // the read endpoints stay read-shaped (POST /api/library/refresh is the
  // manual fallback).
  syncLibraryWatchers(imported.scanPaths ?? [])
  res.json({
    success: true,
    data: {
      counts: {
        tags: imported.tags.length,
        videos: Object.keys(imported.videoMeta).length,
        faces: Object.keys(imported.faces).length,
        watchRecords: Object.keys(imported.watchState).length,
      },
      // What the payload actually replaced, so the UI can tell a full
      // disaster-recovery restore from a metadata-only one.
      datasets: result.supplement ? Object.fromEntries(Object.entries(result.supplement).map(([key, rows]) => [key, rows.length])) : null,
      backup: backupPath ? path.basename(backupPath) : null,
    },
  })
})

// --- Database backup list + restore (disaster recovery "claims") ---
// Automatic daily backups have existed for a long time; these endpoints are
// the payout path: list them, restore one against the live database, and see
// which derived caches the backup remembers that no longer survive.

app.get('/api/library/db-backups', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backup management is only available to local clients' })
    return
  }
  res.json({ success: true, data: { backups: listDatabaseBackupsDetailed() } })
})

app.post('/api/library/db-backups/restore', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backup restore is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  if (body.name !== undefined && typeof body.name !== 'string') {
    res.status(400).json({ success: false, error: 'name must be a backup file name when present' })
    return
  }
  try {
    const result = restoreDatabaseBackup(body.name)
    // The restored database may carry a different folder list: re-sync the
    // watchers against what is now loaded.
    syncLibraryWatchers(loadData().scanPaths)
    res.json({ success: true, data: result })
  } catch (err) {
    const message = (err as Error).message
    const status = message.startsWith('No database backup') ? 404
      : message.startsWith('Unknown backup') ? 404
      : 500
    res.status(status).json({ success: false, error: message })
  }
})
