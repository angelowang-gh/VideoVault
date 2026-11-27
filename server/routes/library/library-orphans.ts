import fs from 'fs'
import express from 'express'
import { app } from '../../app'
import {
  loadData,
  deleteSnapshotRow,
  queueBackupScrub,
  getRecentlyDeleted,
  readLibrarySnapshotRows,
  withDbTransaction,
  reloadData,
  parseWatchKey,
} from '../../core/data'
import { noteLibraryStructureChanged, scanDirectoryRaw, purgeVideoData, scanPathsHealthCached, isScanComplete } from '../../core/scan'
import { THUMB_DIR, METADATA_DIR, REMUX_DIR, SHOTS_DIR, HLS_DIR } from '../../core/paths'
import { previewToken, verifyPreviewToken } from '../../core/preview-token'
import { isLocalControlRequest } from '../../core/access'


// Remove every trace of deleted videos: metadata, tags, watch history, face
// records and caches, and the library snapshot entry so a future same-size
// file never adopts the deleted video's identity.
// --- Orphaned data: records and caches whose video no longer exists on disk ---

export function listOnDiskVideoIds(): Set<string> {
  const onDisk = new Set<string>()
  const data = loadData(true)
  for (const scanPath of data.scanPaths) {
    if (fs.existsSync(scanPath)) {
      for (const entry of scanDirectoryRaw(scanPath)) onDisk.add(entry.id)
    }
  }
  return onDisk
}

export function listOrphanEntries(): Array<{ id: string; name: string; path: string | null; size: number | null; kinds: string[] }> {
  const onDisk = listOnDiskVideoIds()
  const data = loadData()
  // Trash records are intentional: their files live in the recycle bin.
  const recycled = new Set(getRecentlyDeleted().map(entry => entry.videoId))
  const labels = readLibrarySnapshotRows()
  const kindsOf = new Map<string, Set<string>>()
  const add = (id: string, kind: string) => {
    if (onDisk.has(id) || recycled.has(id)) return
    const kinds = kindsOf.get(id)
    if (kinds) kinds.add(kind)
    else kindsOf.set(id, new Set([kind]))
  }
  for (const id of Object.keys(data.videoMeta)) add(id, 'meta')
  for (const id of Object.keys(data.videoTags)) add(id, 'tags')
  // Watch rows are keyed per profile — one video may appear once per member,
  // so parse the composite key instead of treating it as a video id.
  for (const key of Object.keys(data.watchState)) {
    const parsed = parseWatchKey(key)
    if (parsed) add(parsed.videoId, 'watch')
  }
  for (const key of Object.keys(data.profileVideoMeta)) {
    const parsed = parseWatchKey(key)
    if (parsed) add(parsed.videoId, 'meta')
  }
  for (const id of Object.keys(data.faceProcessed)) add(id, 'faces')
  for (const face of Object.values(data.faces)) if (face) add(face.videoId, 'faces')
  try {
    for (const file of fs.readdirSync(THUMB_DIR)) {
      const id = file.replace(/\.cover\.jpg$/, '').replace(/\.jpg$/, '')
      if (id !== file) add(id, file.endsWith('.cover.jpg') ? 'cover' : 'thumbnail')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const file of fs.readdirSync(REMUX_DIR)) {
      if (file.endsWith('.mp4')) add(file.replace(/\.mp4$/, ''), 'remux')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const dir of fs.readdirSync(SHOTS_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'shots')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const dir of fs.readdirSync(METADATA_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'poster')
    }
  } catch { /* no poster cache yet */ }
  try {
    for (const dir of fs.readdirSync(HLS_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'hls')
    }
  } catch { /* no cache dir yet */ }
  return [...kindsOf.entries()]
    .map(([id, kinds]) => ({
      id,
      name: labels[id]?.name ?? id,
      path: labels[id]?.path ?? null,
      size: labels[id]?.size ?? null,
      kinds: [...kinds].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}


// --- Orphaned data report + cleanup ---

app.get('/api/library/orphans', (_req, res) => {
  // Cached verdict, refreshed off the event loop: the orphan report used to
  // pay a live statSync per root, freezing on a dead network share.
  const scanHealth = scanPathsHealthCached(loadData().scanPaths)
  // Every readable client may list orphans, so the entries carry no absolute
  // filesystem paths — those stay behind the host-only preview, which is the
  // step that leads to a destructive action.
  const entries = listOrphanEntries().map(({ path: _path, ...entry }) => entry)
  res.json({
    success: true,
    data: {
      entries,
      scanHealth: { complete: isScanComplete(scanHealth), paths: scanHealth },
    },
  })
})

// Per-folder reachability for the settings page: which loaded folders are
// currently online, offline (not present) or failed (present but unreadable).
app.get('/api/library/scan-health', (_req, res) => {
  const scanHealth = scanPathsHealthCached(loadData().scanPaths)
  res.json({ success: true, data: { complete: isScanComplete(scanHealth), paths: scanHealth } })
})

// Cleanup cannot be undone and it also scrubs the daily backups, so a bare
// "ids" write was too much power for one request: the preview reports exactly
// which ids are really orphaned right now (a live id is never a target) and
// returns the token the write requires. If a file reappears between preview
// and confirm, the scope changes and the stale token is refused.
export const ORPHAN_CLEANUP_SCOPE = 'orphan-cleanup'

export function normalizeCleanupIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  if (value.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]{1,16}$/.test(id))) return null
  return value as string[]
}

export function cleanupScope(ids: string[]): { ids: string[]; targets: string[] } {
  const onDisk = listOnDiskVideoIds()
  return {
    ids: [...ids].sort(),
    targets: ids.filter(id => !onDisk.has(id)).sort(),
  }
}

// Both the preview and the destructive write must refuse an incomplete scan.
// A subfolder the walk could not enumerate is invisible to listOnDiskVideoIds,
// so its videos pose as orphans; isScanComplete checks the nested unreadable
// dirs as well as the root status. Returns true after sending a 409.
export function refuseIncompleteScan(res: express.Response): boolean {
  // Cached verdict (refreshed off the event loop): gating destructive actions
  // on the last known health fails closed the same way without blocking on a
  // dead share's connect timeout.
  const health = scanPathsHealthCached(loadData().scanPaths)
  if (isScanComplete(health)) return false
  const listing = health
    .filter(entry => entry.status !== 'online' || entry.unreadableDirs > 0)
    .map(entry => entry.status !== 'online'
      ? `${entry.path} (${entry.status})`
      : `${entry.path} (${entry.unreadableDirs} unreadable subfolder${entry.unreadableDirs === 1 ? '' : 's'})`)
    .join(', ')
  res.status(409).json({
    success: false,
    error: `Scan is incomplete — not fully readable right now: ${listing}. Their videos would be misreported as orphans. Reconnect the folders (or remove them from the library) before cleaning.`,
  })
  return true
}

app.post('/api/library/orphans/cleanup/preview', (req, res) => {
  // Cleanup erases organization data and scrubs it from the daily backups —
  // the same destructive class as trash purge, so the same host-only rule
  // applies (a same-origin LAN client or a no-Origin script must not reach it
  // even with no access password set).
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cleanup is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const ids = normalizeCleanupIds((req.body ?? {}).ids)
  if (!ids) {
    res.status(400).json({ success: false, error: 'A non-empty ids array of valid video ids is required' })
    return
  }
  if (refuseIncompleteScan(res)) return
  const scope = cleanupScope(ids)
  const entries = listOrphanEntries().filter(entry => scope.targets.includes(entry.id))
  res.json({
    success: true,
    data: {
      targets: scope.targets.length,
      live: scope.ids.length - scope.targets.length,
      entries,
      previewToken: previewToken(ORPHAN_CLEANUP_SCOPE, scope),
    },
  })
})

app.post('/api/library/orphans/cleanup', (req, res) => {
  // Host-only, same as the preview (see above) and the trash purge: this
  // scrubs the backups, so no recovery path remains.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cleanup is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const ids = normalizeCleanupIds((req.body ?? {}).ids)
  if (!ids) {
    res.status(400).json({ success: false, error: 'A non-empty ids array of valid video ids is required' })
    return
  }
  // Offline roots AND unreadable subfolders both make the on-disk listing
  // partial. Cleanup in that state would erase real organization data (and
  // scrub it from the backups); the shared gate uses isScanComplete for both.
  if (refuseIncompleteScan(res)) return
  const scope = cleanupScope(ids)
  if (!verifyPreviewToken(ORPHAN_CLEANUP_SCOPE, scope, (req.body ?? {}).previewToken)) {
    res.status(409).json({
      success: false,
      error: `Cleanup removes ${scope.targets.length} orphaned record(s) and scrubs them from the backups; it cannot be undone. Fetch /api/library/orphans/cleanup/preview and confirm with its previewToken.`,
    })
    return
  }
  const data = loadData(true)
  const onDisk = listOnDiskVideoIds()
  const cleaned: string[] = []
  // One transaction for the whole batch: a failure part-way rolls back every
  // purge so the database is never left half-cleaned.
  try {
    withDbTransaction(() => {
      for (const id of ids) {
        if (onDisk.has(id)) continue // a live video is never a cleanup target
        purgeVideoData(data, id)
        deleteSnapshotRow(id)
        cleaned.push(id)
      }
    })
  } catch (err) {
    // purgeVideoData already mutated the in-memory state before the rollback;
    // reload so a later persist cannot resurrect the half-purged state. Report
    // the attempted ids instead of leaving the caller in a half-done state.
    reloadData()
    res.status(500).json({
      success: false,
      error: `Cleanup failed and was rolled back (${cleaned.length} record(s) attempted): ${err instanceof Error ? err.message : String(err)}`,
      data: { cleaned, committed: false },
    })
    return
  }
  // Serialized in the background so a large backup history never stalls video
  // streaming; the count is how many backup files were queued for scrubbing.
  const backupsScrubbed = cleaned.length > 0 ? queueBackupScrub(cleaned) : 0
  if (cleaned.length > 0) noteLibraryStructureChanged()
  res.json({ success: true, data: { cleaned: cleaned.length, backupsScrubbed, scrubQueued: true } })
})

