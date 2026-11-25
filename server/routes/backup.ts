import path from 'path'
import fs from 'fs'
import os from 'os'
import type { AppData, Profile } from '../core/types'
import { app } from '../app'
import { loadData, persistAllData, replaceState, backupDatabaseFile, DEFAULT_CACHE_LIMIT_BYTES, DEFAULT_SHOTS_CACHE_LIMIT_BYTES, listDatabaseBackupsDetailed, restoreDatabaseBackup, resolveDbBackupPath, readSupplementalExport, readEngineSettings, ENGINE_SETTING_KEYS, defaultMeta, setDbBackupDir, resolveDbBackupDir } from '../core/data'
import { ENCRYPTED_BACKUP_NAME_RE, ENCRYPTED_SUFFIX, decryptBackupFile, encryptBackupFile, encryptedOutputPath, isValidPassphrase, MIN_PASSPHRASE_LENGTH } from '../core/backup-crypto'
import { drillBackupFile } from '../core/backup-drill'
import type { SupplementalExport, DeletedVideoRecord } from '../core/data'
import { DEFAULT_COUNTRIES, DEFAULT_SCENES, DEFAULT_PERSONS, DATA_DIR } from '../core/paths'
import { isLocalControlRequest } from '../core/access'
import { syncLibraryWatchers } from '../core/scan'

// --- App data export / import (manual backup for disaster recovery) ---

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

// Only keys this build actually reads may be written by an import; anything else
// in the payload is ignored instead of landing as an arbitrary settings row.
function readImportedEngineSettings(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const settings: Record<string, unknown> = {}
  for (const key of ENGINE_SETTING_KEYS) {
    if (raw[key] !== undefined) settings[key] = raw[key]
  }
  return Object.keys(settings).length > 0 ? settings : undefined
}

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
      // Per-profile watch stashes are arrays of rows with a profileId; the
      // legacy single WatchState object still imports (it lands in the
      // default profile at restore time).
      const watches = Array.isArray(entry.watches)
        ? entry.watches.filter((row: unknown): row is DeletedVideoRecord['watches'][number] =>
          isRecord(row) && typeof row.profileId === 'string' && isFiniteNumber(row.position)
          && isFiniteNumber(row.duration) && typeof row.watched === 'boolean' && isFiniteNumber(row.lastPlayedAt))
        : []
      const record: DeletedVideoRecord = {
        videoId: entry.videoId,
        path: entry.path,
        name: entry.name,
        size: entry.size,
        deletedAt: entry.deletedAt,
        meta: isRecord(entry.meta) ? (entry.meta as unknown as DeletedVideoRecord['meta']) : null,
        tagIds: isStringArray(entry.tagIds) ? entry.tagIds : [],
        watch: isRecord(entry.watch) ? (entry.watch as unknown as DeletedVideoRecord['watch']) : null,
        watches,
        profileMetas: Array.isArray(entry.profileMetas)
          ? entry.profileMetas.filter((row: unknown): row is DeletedVideoRecord['profileMetas'][number] =>
            isRecord(row) && typeof row.profileId === 'string')
          : [],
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
  if (Array.isArray(raw.savedFilters)) {
    supplement.savedFilters = raw.savedFilters.flatMap(entry => {
      if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string'
        || typeof entry.criteria !== 'string' || !isFiniteNumber(entry.createdAt)) return []
      return [{ id: entry.id, name: entry.name.slice(0, 60), criteria: entry.criteria, createdAt: entry.createdAt, position: isFiniteNumber(entry.position) ? entry.position : 0 }]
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
// entries are rejected row by row and reported back to the caller — never
// coerced to zero/empty without telling anyone.

interface DroppedRow { section: string; key: string; reason: string }
interface ImportDropReport { total: number; bySection: Record<string, number>; details: DroppedRow[] }

const DROPPED_DETAIL_LIMIT = 100

class DroppedRows {
  private total = 0
  private bySection: Record<string, number> = {}
  private details: DroppedRow[] = []

  add(section: string, key: string, reason: string): void {
    this.total++
    this.bySection[section] = (this.bySection[section] ?? 0) + 1
    // The response is a report, not a dump: keep it bounded for a fully
    // corrupted file while the counts above stay exact.
    if (this.details.length < DROPPED_DETAIL_LIMIT) this.details.push({ section, key, reason })
  }

  report(): ImportDropReport {
    return { total: this.total, bySection: { ...this.bySection }, details: this.details }
  }
}

const isNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(entry => isFiniteNumber(entry))

function normalizeImportedMeta(raw: unknown, key: string, dropped: DroppedRows): AppData['videoMeta'][string] | null {
  if (!isRecord(raw)) {
    dropped.add('videoMeta', key, 'entry is not an object')
    return null
  }
  // Present values must keep their type; a malformed rating/country is a
  // rejected row, not a silent 0/'' that looks like a real classification.
  if (raw.rating !== undefined && !isFiniteNumber(raw.rating)) {
    dropped.add('videoMeta', key, 'rating is not a finite number')
    return null
  }
  for (const field of ['country', 'scene', 'person', 'studio', 'label', 'series'] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== 'string') {
      dropped.add('videoMeta', key, `${field} is not a string`)
      return null
    }
  }
  // Missing optional fields keep the same defaults an unclassified video has.
  return { ...defaultMeta, ...(raw as unknown as AppData['videoMeta'][string]) }
}

function normalizeImportedFaces(raw: Record<string, unknown>, dropped: DroppedRows): AppData['faces'] {
  const faces: AppData['faces'] = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.videoId !== 'string'
      || typeof entry.clusterId !== 'string' || !isNumberArray(entry.descriptor)
      || !isFiniteNumber(entry.createdAt)) {
      dropped.add('faces', key, 'missing id/videoId/clusterId/descriptor/createdAt')
      continue
    }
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

function normalizeImportedClusters(raw: Record<string, unknown>, dropped: DroppedRows): AppData['faceClusters'] {
  const clusters: AppData['faceClusters'] = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string'
      || !isNumberArray(entry.centroid) || !Array.isArray(entry.faceIds)
      || !entry.faceIds.every(id => typeof id === 'string') || !isFiniteNumber(entry.createdAt)) {
      dropped.add('faceClusters', key, 'missing id/name/centroid/faceIds/createdAt')
      continue
    }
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

function normalizeImportedSuppressed(raw: Record<string, unknown>, dropped: DroppedRows): AppData['faceSuppressed'] {
  const suppressed: AppData['faceSuppressed'] = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.videoId !== 'string'
      || !isNumberArray(entry.descriptor) || !isFiniteNumber(entry.createdAt)) {
      dropped.add('faceSuppressed', key, 'missing id/videoId/descriptor/createdAt')
      continue
    }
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

// Household profiles: the list must exist (the default row is injected when
// missing) and every id must keep the composite-key format safe — no ':' in a
// profile id. PIN hashes never travel in exports; imported profiles start
// PIN-less, which is a fact of the export format, not data loss.
function normalizeImportedProfiles(raw: unknown, dropped: DroppedRows): Profile[] {
  const profiles: Profile[] = []
  // A payload without a profiles section predates the feature entirely: the
  // default member must still exist or every per-profile row would drop.
  if (!Array.isArray(raw)) {
    return [{ id: 'default', name: '默认', pinHash: null, position: 0, createdAt: Date.now() }]
  }
  let position = 0
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') {
      dropped.add('profiles', `#${index}`, 'missing id/name')
      continue
    }
    if (entry.id.includes(':') || entry.id.length > 64) {
      dropped.add('profiles', entry.id, 'id contains ":" or is too long')
      continue
    }
    profiles.push({
      id: entry.id,
      name: entry.name.slice(0, 40),
      pinHash: null,
      position: isFiniteNumber(entry.position) ? entry.position : position,
      createdAt: isFiniteNumber(entry.createdAt) ? entry.createdAt : Date.now(),
    })
    position++
  }
  if (!profiles.some(profile => profile.id === 'default')) {
    profiles.unshift({ id: 'default', name: '默认', pinHash: null, position: 0, createdAt: Date.now() })
  }
  return profiles
}

function normalizeImportedProfileMeta(raw: unknown, profileIds: Set<string>, dropped: DroppedRows): AppData['profileVideoMeta'] {
  const profileMeta: AppData['profileVideoMeta'] = {}
  if (!isRecord(raw)) return profileMeta
  for (const [key, entry] of Object.entries(raw)) {
    const sep = key.indexOf(':')
    const profileId = sep > 0 ? key.slice(0, sep) : ''
    const videoId = sep > 0 ? key.slice(sep + 1) : ''
    if (!profileId || !videoId || !profileIds.has(profileId)) {
      dropped.add('profileVideoMeta', key, 'unknown profile or malformed key')
      continue
    }
    if (!isRecord(entry)
      || (entry.rating !== undefined && (!isFiniteNumber(entry.rating) || entry.rating < 0 || entry.rating > 5))
      || (entry.favorite !== undefined && typeof entry.favorite !== 'boolean')) {
      dropped.add('profileVideoMeta', key, 'rating must be 0-5 and favorite a boolean')
      continue
    }
    const override: AppData['profileVideoMeta'][string] = {}
    if (entry.rating !== undefined) override.rating = entry.rating
    if (entry.favorite !== undefined) override.favorite = entry.favorite
    if (Object.keys(override).length > 0) profileMeta[key] = override
  }
  return profileMeta
}

function normalizeImportedWatchState(raw: Record<string, unknown>, profileIds: Set<string>, dropped: DroppedRows): AppData['watchState'] {
  const watchState: AppData['watchState'] = {}
  for (const [key, entry] of Object.entries(raw)) {
    // New exports key rows as `${profileId}:${videoId}`; a bare video id is a
    // legacy row and lands in the default profile. Anything else is dropped.
    let profileId = 'default'
    let videoId = key
    const sep = key.indexOf(':')
    if (sep > 0) {
      profileId = key.slice(0, sep)
      videoId = key.slice(sep + 1)
    }
    if (!profileIds.has(profileId) || !videoId) {
      dropped.add('watchState', key, 'unknown profile or malformed key')
      continue
    }
    if (!isRecord(entry) || !isFiniteNumber(entry.position) || entry.position < 0
      || !isFiniteNumber(entry.duration) || entry.duration < 0
      || typeof entry.watched !== 'boolean' || !isFiniteNumber(entry.lastPlayedAt)) {
      dropped.add('watchState', key, 'position/duration/lastPlayedAt must be non-negative numbers and watched a boolean')
      continue
    }
    watchState[`${profileId}:${videoId}`] = {
      position: entry.position,
      duration: entry.duration,
      watched: entry.watched,
      lastPlayedAt: entry.lastPlayedAt,
    }
  }
  return watchState
}

function validateImportedAppData(raw: unknown): { data: AppData; supplement?: Partial<SupplementalExport>; engineSettings?: Record<string, unknown>; dropped: ImportDropReport } | { error: string } {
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
  const dropped = new DroppedRows()
  const videoTags: AppData['videoTags'] = {}
  for (const [videoId, tagIds] of Object.entries(value.videoTags as Record<string, unknown>)) {
    if (!Array.isArray(tagIds)) {
      dropped.add('videoTags', videoId, 'tag list is not an array')
      continue
    }
    const cleaned = tagIds.filter(tagId => typeof tagId === 'string')
    if (cleaned.length !== tagIds.length) {
      dropped.add('videoTags', videoId, 'non-string tag ids were removed')
    }
    if (cleaned.length > 0) videoTags[videoId] = cleaned
  }
  const videoMeta: AppData['videoMeta'] = {}
  for (const [videoId, meta] of Object.entries(value.videoMeta as Record<string, unknown>)) {
    const normalized = normalizeImportedMeta(meta, videoId, dropped)
    if (normalized) videoMeta[videoId] = normalized
  }
  const faceProcessed: AppData['faceProcessed'] = {}
  if (isRecord(value.faceProcessed)) {
    for (const [videoId, processed] of Object.entries(value.faceProcessed)) {
      if (processed === true) faceProcessed[videoId] = true
      else if (processed !== false) dropped.add('faceProcessed', videoId, 'value is not a boolean')
    }
  }
  const faces = isRecord(value.faces) ? normalizeImportedFaces(value.faces, dropped) : {}
  const faceClusters = isRecord(value.faceClusters) ? normalizeImportedClusters(value.faceClusters, dropped) : {}
  // Cross-references must stay coherent: a face whose cluster vanished would
  // crash a later merge/recluster, and a cluster id pointing at a dropped face
  // is the dangling reference the old import left behind.
  for (const face of Object.values(faces)) {
    if (!faceClusters[face.clusterId]) {
      delete faces[face.id]
      dropped.add('faces', face.id, `unknown clusterId ${face.clusterId}`)
    }
  }
  for (const cluster of Object.values(faceClusters)) {
    const kept = cluster.faceIds.filter(id => faces[id])
    if (kept.length !== cluster.faceIds.length) {
      dropped.add('faceClusters', cluster.id, `${cluster.faceIds.length - kept.length} dangling face references removed`)
      cluster.faceIds = kept
    }
  }
  // Profiles come first: every per-profile section validates its rows against
  // the imported member list.
  const profiles = normalizeImportedProfiles(value.profiles, dropped)
  const profileIds = new Set(profiles.map(profile => profile.id))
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
    convertSoftwareRungs: Number.isInteger(value.convertSoftwareRungs) ? (value.convertSoftwareRungs as number) : 1,
    cacheLimitBytes: Number.isInteger(value.cacheLimitBytes) ? (value.cacheLimitBytes as number) : DEFAULT_CACHE_LIMIT_BYTES,
    shotsCacheLimitBytes: Number.isInteger(value.shotsCacheLimitBytes)
      ? (value.shotsCacheLimitBytes as number)
      : DEFAULT_SHOTS_CACHE_LIMIT_BYTES,
    dlnaEnabled: typeof value.dlnaEnabled === 'boolean' ? value.dlnaEnabled : false,
    faceProcessed,
    faces,
    faceClusters,
    // Suppressed false-positive faces are optional like the rest of the face
    // sections; older backups predate them.
    faceSuppressed: isRecord(value.faceSuppressed) ? normalizeImportedSuppressed(value.faceSuppressed, dropped) : {},
    profiles,
    profileVideoMeta: normalizeImportedProfileMeta(value.profileVideoMeta, profileIds, dropped),
    watchState: isRecord(value.watchState) ? normalizeImportedWatchState(value.watchState, profileIds, dropped) : {},
    // Collections are optional on import; malformed entries are dropped, not fatal.
    collections: Array.isArray(value.collections)
      ? (value.collections as unknown[]).flatMap((entry, index) => {
          if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string'
            || !Array.isArray(entry.items)) {
            dropped.add('collections', `#${index}`, 'missing id/name/items')
            return []
          }
          const items: AppData['collections'][number]['items'] = []
          const seen = new Set<string>()
          let discardedItems = 0
          for (const item of entry.items) {
            if (!isRecord(item) || typeof item.videoId !== 'string' || seen.has(item.videoId)) {
              discardedItems++
              continue
            }
            seen.add(item.videoId)
            items.push({ videoId: item.videoId, addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now() })
          }
          if (discardedItems > 0) dropped.add('collections', entry.id, `${discardedItems} malformed items removed`)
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
  return {
    data,
    supplement: normalized.supplement,
    engineSettings: readImportedEngineSettings(value.engineSettings),
    dropped: dropped.report(),
  }
}

app.get('/api/app-data/export', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data export is only available to local clients' })
    return
  }
  const data = loadData(true)
  // formatVersion 3 adds engineSettings: engine/queue state that lives in the
  // settings table but not in the AppData shape. formatVersion 4 adds the
  // profile sections. Older exports still import and leave the local engine
  // configuration untouched.
  // PIN hashes are a local convenience lock, not library data: they never
  // leave the machine, so an export carries profile names only. Imported
  // profiles start PIN-less.
  const profiles = (data.profiles ?? []).map(({ pinHash: _pinHash, ...profile }) => profile)
  const payload = { formatVersion: 4, ...data, profiles, datasets: readSupplementalExport(), engineSettings: readEngineSettings() }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="app-data-${stamp}.json"`)
  // A file download, not an API response: the body is the importable document
  // itself, so it deliberately has no { success, data } envelope. Import accepts
  // exactly this shape back.
  res.send(JSON.stringify(payload, null, 2))
})

app.post('/api/app-data/import', (req, res) => {
  // A full replacement of every table; same host-only bar as export/restore.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data import is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON file is required' })
    return
  }
  const result = validateImportedAppData(req.body)
  if ('error' in result) {
    res.status(400).json({ success: false, error: result.error })
    return
  }
  // The pre-import backup means a bad import is always recoverable, and its
  // name is echoed in both success and failure responses.
  const backupPath = backupDatabaseFile()
  const backupName = backupPath ? path.basename(backupPath) : null
  try {
    persistAllData(result.data, result.supplement, undefined, result.engineSettings)
    replaceState(result.data)
  } catch (err) {
    console.error('[import] failed:', err)
    res.status(500).json({
      success: false,
      error: `Import failed: ${(err as Error).message}. The database before the import is saved as ${backupName ?? 'no backup'}.`,
      data: { backup: backupName },
    })
    return
  }
  const imported = result.data
  // The import may carry a different folder list: re-sync the watchers here so
  // the read endpoints stay read-shaped (POST /api/library/refresh is the
  // manual fallback). The database is already committed at this point: a
  // watcher failure must not turn a successful restore into a 500.
  let warning: string | null = null
  try {
    syncLibraryWatchers(imported.scanPaths ?? [])
  } catch (err) {
    console.error('[import] watcher resync failed:', err)
    warning = `Data was imported, but folder watching could not be restarted: ${(err as Error).message}`
  }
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
      backup: backupName,
      // Entry-level rejections are part of the result: silently dropping rows
      // from a full replacement is indistinguishable from data loss.
      dropped: result.dropped,
      warning,
    },
  })
})

// --- Database backup list + restore (disaster recovery "claims") ---
// Automatic daily backups have existed for a long time; these endpoints are
// the payout path: list them, restore one against the live database, and see
// which derived caches the backup remembers that no longer survive.

// Encrypted copies live beside the snapshots but are not restorable without a
// passphrase, so they are listed separately instead of being mixed into the
// one-click restore list.
function backupStampFromName(name: string): number {
  const match = /^videovault\.db\.bak-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?/.exec(name)
  if (!match) return 0
  const [, year, month, day, hour, minute, second, millisecond] = match
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second),
    millisecond ? Number(millisecond) : 0)
}

export interface EncryptedBackupEntry {
  name: string
  createdAtMs: number
  sizeBytes: number
}

function listEncryptedBackups(): EncryptedBackupEntry[] {
  const configured = resolveDbBackupDir()
  const dirs = configured === DATA_DIR ? [DATA_DIR] : [configured, DATA_DIR]
  const byName = new Map<string, EncryptedBackupEntry>()
  for (const dir of dirs) {
    let entries: string[] = []
    try { entries = fs.readdirSync(dir) } catch { continue }
    for (const name of entries) {
      if (!ENCRYPTED_BACKUP_NAME_RE.test(name) || byName.has(name)) continue
      let sizeBytes = 0
      try { sizeBytes = fs.statSync(path.join(dir, name)).size } catch { /* vanished mid-listing */ }
      byName.set(name, { name, createdAtMs: backupStampFromName(name), sizeBytes })
    }
  }
  return [...byName.values()].sort((left, right) => left.createdAtMs - right.createdAtMs)
}

app.get('/api/library/db-backups', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backup management is only available to local clients' })
    return
  }
  res.json({
    success: true,
    data: {
      backups: listDatabaseBackupsDetailed(),
      encryptedBackups: listEncryptedBackups(),
      backupDir: resolveDbBackupDir(),
    },
  })
})

// The backup output directory. Snapshots written next to the library's own
// data/ die with that disk; pointing the writer at another drive (or a UNC
// share) is what turns the daily snapshots into real disaster-recovery copies.
// `dir: null` reverts to the default location.
app.put('/api/library/db-backup-dir', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backup management is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  if (body.dir !== null && typeof body.dir !== 'string') {
    res.status(400).json({ success: false, error: 'dir must be a directory path or null' })
    return
  }
  let resolved: string | null = null
  if (typeof body.dir === 'string') {
    const trimmed = body.dir.trim()
    if (!trimmed) {
      res.status(400).json({ success: false, error: 'A directory path is required (send null to reset)' })
      return
    }
    resolved = path.resolve(trimmed)
    if (resolved === path.resolve(DATA_DIR)) {
      res.status(400).json({ success: false, error: 'Use null to reset the output directory to the default data/ location' })
      return
    }
    try {
      fs.mkdirSync(resolved, { recursive: true })
      const probe = path.join(resolved, `.videovault-backup-test-${process.pid}`)
      fs.writeFileSync(probe, 'ok')
      fs.rmSync(probe, { force: true })
    } catch (err) {
      res.status(400).json({ success: false, error: `Directory is not writable: ${err instanceof Error ? err.message : 'unknown error'}` })
      return
    }
  }
  const backupDir = setDbBackupDir(resolved)
  res.json({ success: true, data: { backupDir } })
})

// A snapshot on demand. The daily gate covers ordinary use; this is for the
// "I am about to do something risky" moment, and it gives the E2E suite a
// deterministic way to exercise the list/drill path.
app.post('/api/library/db-backups', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Creating a backup is only available to local clients' })
    return
  }
  const source = backupDatabaseFile()
  if (!source) {
    res.status(500).json({ success: false, error: 'Could not create a database snapshot' })
    return
  }
  res.json({ success: true, data: { name: path.basename(source), dir: path.dirname(source) } })
})

// An encrypted copy of the newest snapshot, for carrying off-site. The
// passphrase is used once and never written: the server keeps no key, so a
// stolen backup directory stays useless without the phrase the user remembers.
// The plaintext snapshot stays in place for unattended restore.
app.post('/api/library/db-backups/encrypted', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backup encryption is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const passphrase = (req.body ?? {}).passphrase
  if (!isValidPassphrase(passphrase)) {
    res.status(400).json({ success: false, error: `The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters` })
    return
  }
  const source = backupDatabaseFile()
  if (!source) {
    res.status(500).json({ success: false, error: 'Could not create a database snapshot to encrypt' })
    return
  }
  const output = encryptedOutputPath(source)
  try {
    const written = encryptBackupFile(source, output, passphrase)
    res.json({
      success: true,
      data: {
        source: path.basename(source),
        encrypted: path.basename(written.path),
        dir: path.dirname(written.path),
        sizeBytes: written.sizeBytes,
      },
    })
  } catch (err) {
    res.status(500).json({ success: false, error: `Encryption failed: ${(err as Error).message}` })
  }
})

// Prove a snapshot (or an encrypted one, with its passphrase) still opens and
// passes quick_check. Read-only and side-effect free: this is the quarterly
// drill, not a restore.
app.post('/api/library/db-backups/drill', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backup verification is only available to local clients' })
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

  const encrypted = typeof body.name === 'string' && body.name.endsWith(ENCRYPTED_SUFFIX)
  let target: string | null = null
  if (typeof body.name === 'string') {
    if (encrypted) {
      if (!ENCRYPTED_BACKUP_NAME_RE.test(body.name)) {
        res.status(400).json({ success: false, error: 'Not an encrypted backup file name' })
        return
      }
      const plain = resolveDbBackupPath(body.name.slice(0, -ENCRYPTED_SUFFIX.length))
      target = plain ? `${plain}${ENCRYPTED_SUFFIX}` : null
    } else {
      target = resolveDbBackupPath(body.name)
    }
  } else {
    const backups = listDatabaseBackupsDetailed()
    const newest = backups[backups.length - 1]
    target = newest ? resolveDbBackupPath(newest.name) : null
  }
  if (!target) {
    res.status(404).json({ success: false, error: 'No database backup found to verify' })
    return
  }

  let temporary: string | null = null
  try {
    let drillPath = target
    if (encrypted) {
      if (!isValidPassphrase(body.passphrase)) {
        res.status(400).json({ success: false, error: `The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters` })
        return
      }
      temporary = path.join(os.tmpdir(), `videovault-drill-${process.pid}-${Date.now().toString(36)}.db`)
      decryptBackupFile(target, temporary, body.passphrase)
      drillPath = temporary
    }
    const result = drillBackupFile(drillPath)
    const data = { ...result, file: path.basename(target), encrypted }
    if (!result.ok) {
      res.status(422).json({ success: false, error: `quick_check failed: ${result.quickCheck}`, data })
      return
    }
    res.json({ success: true, data })
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message })
  } finally {
    if (temporary) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* best effort */ }
    }
  }
})

app.post('/api/library/db-backups/restore', async (req, res) => {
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
    // Awaited: the restore stops the background writers and lets their
    // in-flight work settle before swapping the handle.
    const result = await restoreDatabaseBackup(body.name)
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

// Restoring an off-site copy: decrypt into the backup directory under a valid
// snapshot name (the restore path only trusts that shape), run the same
// quick_check the drill uses, then hand it to the normal restore. The
// plaintext temporary is removed even when the restore fails; the safety
// backup the restore itself makes is what protects the previous state.
app.post('/api/library/db-backups/restore-encrypted', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backup restore is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  if (typeof body.name !== 'string' || !ENCRYPTED_BACKUP_NAME_RE.test(body.name)) {
    res.status(400).json({ success: false, error: 'name must be an encrypted backup file name' })
    return
  }
  if (!isValidPassphrase(body.passphrase)) {
    res.status(400).json({ success: false, error: `The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters` })
    return
  }
  const basePath = resolveDbBackupPath(body.name.slice(0, -ENCRYPTED_SUFFIX.length))
  const encryptedPath = basePath ? `${basePath}${ENCRYPTED_SUFFIX}` : null
  if (!encryptedPath || !fs.existsSync(encryptedPath)) {
    res.status(404).json({ success: false, error: 'No encrypted backup found for that name' })
    return
  }

  const directory = path.dirname(encryptedPath)
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  let temporary: string | null = null
  for (let attempt = 0; attempt < 100 && !temporary; attempt += 1) {
    const millisecond = String((Date.now() + attempt) % 1000).padStart(3, '0')
    const candidate = path.join(directory, `videovault.db.bak-${stamp}-${millisecond}`)
    if (!fs.existsSync(candidate)) temporary = candidate
    else await new Promise(resolve => setTimeout(resolve, 2))
  }
  if (!temporary) {
    res.status(500).json({ success: false, error: 'Could not allocate a temporary backup name' })
    return
  }

  try {
    decryptBackupFile(encryptedPath, temporary, body.passphrase)
    const check = drillBackupFile(temporary)
    if (!check.ok) {
      res.status(422).json({
        success: false,
        error: `quick_check failed: ${check.quickCheck}`,
        data: { ...check, file: body.name, encrypted: true },
      })
      return
    }
    const result = await restoreDatabaseBackup(path.basename(temporary))
    syncLibraryWatchers(loadData().scanPaths)
    res.json({ success: true, data: { ...result, encryptedSource: body.name } })
  } catch (err) {
    const message = (err as Error).message
    // A wrong passphrase is user input, not a server fault.
    const status = /Wrong passphrase|not a VideoVault encrypted backup/.test(message) ? 400 : 500
    res.status(status).json({ success: false, error: message })
  } finally {
    try { fs.rmSync(temporary, { force: true }) } catch { /* best effort */ }
  }
})
