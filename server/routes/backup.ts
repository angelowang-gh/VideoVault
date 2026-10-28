import fs from 'fs'
import path from 'path'
import express from 'express'
import type { AppData } from '../core/types'
import { app } from '../app'
import { loadData, persistAllData, replaceState, backupDatabaseFile, getState, DEFAULT_CACHE_LIMIT_BYTES, DEFAULT_SHOTS_CACHE_LIMIT_BYTES, listDatabaseBackupsDetailed, restoreDatabaseBackup } from '../core/data'
import { DEFAULT_COUNTRIES, DEFAULT_SCENES, DEFAULT_PERSONS } from '../core/paths'
import { isLocalControlRequest } from '../core/access'

// --- App data export / import (manual backup for disaster recovery) ---

// Structural gate for imports: a file missing core keys is rejected instead of
// silently replacing live data with defaults. Optional sections are normalized.
function validateImportedAppData(raw: unknown): { data: AppData } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'The import must be a JSON object' }
  }
  const value = raw as Record<string, unknown>
  const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  if (!Array.isArray(value.tags)) return { error: 'Missing tags array' }
  if (value.tags.some(t => !isRecord(t) || typeof t.id !== 'string' || typeof t.name !== 'string')) {
    return { error: 'tags entries need string id and name' }
  }
  if (!isRecord(value.videoTags)) return { error: 'Missing videoTags object' }
  if (!isRecord(value.videoMeta)) return { error: 'Missing videoMeta object' }
  if (!Array.isArray(value.scanPaths) || value.scanPaths.some(p => typeof p !== 'string')) {
    return { error: 'scanPaths must be an array of strings' }
  }
  const data: AppData = {
    tags: (value.tags as Array<{ id: string; name: string; color?: string }>).map(t => ({
      id: t.id,
      name: t.name,
      color: typeof t.color === 'string' ? t.color : 'blue',
    })),
    videoTags: value.videoTags as AppData['videoTags'],
    videoMeta: value.videoMeta as AppData['videoMeta'],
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
    faceProcessed: isRecord(value.faceProcessed) ? (value.faceProcessed as AppData['faceProcessed']) : {},
    faces: isRecord(value.faces) ? (value.faces as AppData['faces']) : {},
    faceClusters: isRecord(value.faceClusters) ? (value.faceClusters as AppData['faceClusters']) : {},
    // Suppressed false-positive faces are optional like the rest of the face
    // sections; older backups predate them.
    faceSuppressed: isRecord(value.faceSuppressed) ? (value.faceSuppressed as AppData['faceSuppressed']) : {},
    watchState: isRecord(value.watchState) ? (value.watchState as AppData['watchState']) : {},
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
  return { data }
}

app.get('/api/app-data/export', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data export is only available to local clients' })
    return
  }
  const data = loadData(true)
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="app-data-${stamp}.json"`)
  res.send(JSON.stringify(data, null, 2))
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
  persistAllData(result.data)
  replaceState(result.data)
  const imported = result.data
  res.json({
    success: true,
    data: {
      counts: {
        tags: imported.tags.length,
        videos: Object.keys(imported.videoMeta).length,
        faces: Object.keys(imported.faces).length,
        watchRecords: Object.keys(imported.watchState).length,
      },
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
    res.json({ success: true, data: result })
  } catch (err) {
    const message = (err as Error).message
    const status = message.startsWith('No database backup') ? 404
      : message.startsWith('Unknown backup') ? 404
      : 500
    res.status(status).json({ success: false, error: message })
  }
})
