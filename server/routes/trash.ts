import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import type { AppData, ProfileVideoMeta } from '../core/types'
import { app } from '../app'
import type { DeletedVideoRecord } from '../core/data'
import { loadData, getRecentlyDeleted, setRecentlyDeleted, deleteDeletedRow, queueBackupScrub, persistCollections, persistVideoMeta, persistVideoTags, persistWatch, reloadData, withDbTransaction, watchKey, DEFAULT_PROFILE_ID } from '../core/data'
import { purgeVideoData, invalidateScanCache } from '../core/scan'
import { previewToken, verifyPreviewToken } from '../core/preview-token'
import { isLocalControlRequest } from '../core/access'
import { logRecycleTiming, purgeFromRecycleBin, restoreFromRecycleBin } from '../core/recycle'

// Routes and the batch-delete compensation keep importing the restore helper
// from this module; the platform dispatch lives in core/recycle.
export { restoreFromRecycleBin }

// Re-apply stashed metadata for a restored video (same path → same id). The
// watch stash is per profile: every member's progress comes back, and a
// profile deleted while the video sat in the trash is simply skipped (its
// rows died with the profile).
function reinstateDeletedVideo(data: AppData, record: DeletedVideoRecord): void {
  if (record.meta) data.videoMeta[record.videoId] = record.meta
  if (record.tagIds.length > 0) data.videoTags[record.videoId] = record.tagIds
  const stashed = [
    ...record.watches,
    // Legacy single-profile stash rows predate the split; they belong to the
    // default member.
    ...(record.watch && record.watches.length === 0
      ? [{ profileId: DEFAULT_PROFILE_ID, ...record.watch }]
      : []),
  ]
  for (const stashedWatch of stashed) {
    if (!data.profiles.some(profile => profile.id === stashedWatch.profileId)) continue
    data.watchState[watchKey(stashedWatch.profileId, record.videoId)] = {
      position: stashedWatch.position,
      duration: stashedWatch.duration,
      watched: stashedWatch.watched,
      lastPlayedAt: stashedWatch.lastPlayedAt,
    }
    persistWatch(stashedWatch.profileId, record.videoId)
  }
  // Rating/favorite overrides come back for the members that still exist; the
  // rows of a profile deleted while the video sat in the trash are skipped.
  for (const stashedMeta of record.profileMetas ?? []) {
    if (!data.profiles.some(profile => profile.id === stashedMeta.profileId)) continue
    const override: ProfileVideoMeta = {}
    if (stashedMeta.rating !== undefined) override.rating = stashedMeta.rating
    if (stashedMeta.favorite !== undefined) override.favorite = stashedMeta.favorite
    if (Object.keys(override).length === 0) continue
    data.profileVideoMeta[watchKey(stashedMeta.profileId, record.videoId)] = override
  }
  for (const collectionId of record.collectionIds) {
    const collection = data.collections?.find(entry => entry.id === collectionId)
    if (collection && !collection.items.some(item => item.videoId === record.videoId)) {
      collection.items.push({ videoId: record.videoId, addedAt: Date.now() })
    }
  }
  persistVideoMeta(record.videoId)
  persistVideoTags(record.videoId)
  persistCollections()
}

function waitForFile(filePath: string, timeoutMs = 10000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  return new Promise(resolve => {
    const tick = () => {
      if (fs.existsSync(filePath)) { resolve(true); return }
      if (Date.now() >= deadline) { resolve(false); return }
      setTimeout(tick, 400)
    }
    tick()
  })
}

// Host-only like every other trash route: the list names the original absolute
// path of each deleted file, and a viewer or a password-less LAN client has no
// business enumerating what the host deleted.
app.get('/api/trash', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'The trash list is only available to local clients' })
    return
  }
  res.json({ success: true, data: {
    items: getRecentlyDeleted().map(record => ({
      videoId: record.videoId, path: record.path, name: record.name,
      size: record.size, deletedAt: record.deletedAt,
    })),
  } })
})

app.post('/api/trash/:videoId/restore', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Restore is only available to local clients' })
    return
  }
  const { videoId } = req.params
  const record = getRecentlyDeleted().find(entry => entry.videoId === videoId)
  if (!record) { res.status(404).json({ success: false, error: 'Trash record not found' }); return }
  const startedAt = Date.now()
  try {
    if (!fs.existsSync(record.path)) {
      await restoreFromRecycleBin(record.name, record.size, record.path, { recycleRecord: record.recycleRecord })
      const back = await waitForFile(record.path)
      if (!back) {
        logRecycleTiming(`restore left ${record.name} missing`, startedAt, [])
        res.status(409).json({ success: false, error: 'Restore did not finish: the file never reappeared at its original location (the folder may be gone, or there is a name conflict). Restore it manually from the recycle bin.' })
        return
      }
    }
  } catch (err) {
    logRecycleTiming(`restore failed (${record.name})`, startedAt, [])
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle-bin restore failed' })
    return
  }
  logRecycleTiming(`restore of ${record.name}`, startedAt, [])
  const data = loadData()
  // The metadata restore and the trash-record removal must land together: the
  // file is already back at its original path, so a half-applied write would
  // leave a video the scan sees but whose labels/rating/watch state are stuck
  // in a trash row nobody will look at again.
  try {
    withDbTransaction(() => {
      reinstateDeletedVideo(data, record)
      setRecentlyDeleted(getRecentlyDeleted().filter(entry => entry.videoId !== videoId))
      deleteDeletedRow(videoId)
    })
  } catch (err) {
    // Put memory back in line with the rolled-back database. The trash record
    // and the file both remain, so running the restore again completes it.
    reloadData()
    res.status(500).json({
      success: false,
      error: `Restore could not be saved (${err instanceof Error ? err.message : 'unknown error'}). The file is back at its original location and the trash record is kept — retry the restore.`,
    })
    return
  }
  invalidateScanCache()
  res.json({ success: true, data: { videoId, path: record.path, name: record.name } })
})

app.delete('/api/trash/:videoId', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Trash changes are only available to local clients' })
    return
  }
  const { videoId } = req.params
  const before = getRecentlyDeleted().length
  setRecentlyDeleted(getRecentlyDeleted().filter(entry => entry.videoId !== videoId))
  if (getRecentlyDeleted().length === before) {
    res.status(404).json({ success: false, error: 'Trash record not found' })
    return
  }
  deleteDeletedRow(videoId)
  res.json({ success: true })
})

// Opens the folder that held a recycled file in the platform's file manager —
// the file itself lives in the trash, so the parent folder is what remains to
// inspect. Host-only by design.
function spawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: 'ignore', detached: true })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

app.post('/api/trash/:videoId/reveal', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Reveal is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  const record = getRecentlyDeleted().find(entry => entry.videoId === videoId)
  if (!record) {
    res.status(404).json({ success: false, error: 'Trash record not found' })
    return
  }
  const folder = path.dirname(path.resolve(record.path))
  if (!fs.existsSync(folder)) {
    res.status(404).json({ success: false, error: 'The folder no longer exists' })
    return
  }
  const command = process.platform === 'darwin' ? 'open'
    : process.platform === 'linux' ? 'xdg-open'
    : 'C:\\Windows\\explorer.exe'
  try {
    await spawnDetached(command, [folder])
    res.json({ success: true, data: null })
  } catch {
    res.status(500).json({ success: false, error: `Could not open the folder (${command})` })
  }
})

// The purge is the only operation that destroys the file at the filesystem
// level and also scrubs the daily backups, so no recovery path remains. Like
// the other irreversible writes it reports its scope up front and refuses to
// run without the matching token.
const TRASH_PURGE_SCOPE = 'trash-purge'

function trashPurgeScope(record: DeletedVideoRecord) {
  return { videoId: record.videoId, path: record.path }
}

app.get('/api/trash/:videoId/purge-impact', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Purging is only available to local clients' })
    return
  }
  const { videoId } = req.params
  const record = getRecentlyDeleted().find(entry => entry.videoId === videoId)
  if (!record) {
    res.status(404).json({ success: false, error: 'Trash record not found' })
    return
  }
  res.json({
    success: true,
    data: {
      videoId: record.videoId,
      name: record.name,
      path: record.path,
      size: record.size,
      deletedAt: record.deletedAt,
      previewToken: previewToken(TRASH_PURGE_SCOPE, trashPurgeScope(record)),
    },
  })
})

// Destroys the recycled file permanently: the recycle bin entry is purged from
// disk (unrecoverable) and the restore record is removed. Host-only by design.
app.post('/api/trash/:videoId/purge', async (req, res) => {  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Purging is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  const record = getRecentlyDeleted().find(entry => entry.videoId === videoId)
  if (!record) {
    res.status(404).json({ success: false, error: 'Trash record not found' })
    return
  }
  if (!verifyPreviewToken(TRASH_PURGE_SCOPE, trashPurgeScope(record), req.body?.previewToken)) {
    res.status(409).json({
      success: false,
      error: `Purging "${record.name}" destroys the file and scrubs it from the daily backups. Open the trash list again and confirm the purge.`,
    })
    return
  }
  const startedAt = Date.now()
  try {
    const purged = await purgeFromRecycleBin(record.path, { recycleRecord: record.recycleRecord })
    logRecycleTiming(`purge of ${record.name}`, startedAt, [])
    // The metadata and caches must not survive either — this is the point of
    // the purge. The daily backups get scrubbed as well, so "archaeology" in
    // videovault.db.bak-* finds nothing.
    purgeVideoData(loadData(), videoId)
    // The backup scrub is serialized in the background; the response reports
    // how many backup files were queued, not a synchronous rewrite of them.
    const backupsScrubbed = queueBackupScrub([videoId])
    setRecentlyDeleted(getRecentlyDeleted().filter(entry => entry.videoId !== videoId))
    deleteDeletedRow(videoId)
    res.json({ success: true, data: { purged, backupsScrubbed, scrubQueued: true } })
  } catch (err) {
    logRecycleTiming(`purge failed (${record.name})`, startedAt, [])
    res.status(500).json({ success: false, error: `Purge failed: ${(err as Error).message}` })
  }
})