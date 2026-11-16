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

// Permanently destroys a recycled file: locates the $I/$R metadata pair that
// Windows stores for the original path and removes both, freeing the space and
// making the file unrecoverable. Returns how many bin entries were purged
// (0 when the user already emptied the recycle bin).
function purgeFromRecycleBin(originalPath: string): Promise<number> {
  const target = originalPath.replace(/'/g, "''")
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$target = '${target}'`,
    `$binRoot = Join-Path ($target.Substring(0,2)) '$Recycle.Bin'`,
    '$purged = 0',
    `Get-ChildItem -LiteralPath $binRoot -Force -Recurse -Filter '$I*' | ForEach-Object {`,
    '  $iPath = $_.FullName',
    '  $bytes = [System.IO.File]::ReadAllBytes($iPath)',
    '  if (-not $bytes -or $bytes.Length -lt 32) { return }',
    '  $version = [BitConverter]::ToInt64($bytes, 0)',
    '  if ($version -ge 2) {',
    '    $nameLen = [BitConverter]::ToInt32($bytes, 24)',
    '    if ($bytes.Length -lt 28 + $nameLen * 2) { return }',
    '    $orig = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $nameLen * 2).TrimEnd([char]0)',
    '  } else {',
    '    $orig = ([System.Text.Encoding]::ASCII.GetString($bytes, 24, $bytes.Length - 24)).TrimEnd([char]0)',
    '  }',
    '  if ($orig -ieq $target) {',
    "    Remove-Item -LiteralPath $iPath.Replace('$I', '$R') -Force",
    '    Remove-Item -LiteralPath $iPath -Force',
    '    $script:purged++',
    '  }',
    '}',
    "Write-Output ('PURGED ' + $purged)",
  ].join('\r\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin purge timed out'))
    }, 120000)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('close', () => {
      clearTimeout(timer)
      if (stderr.trim()) console.error('[purge]', stderr.trim())
      const match = stdout.match(/PURGED (\d+)/)
      resolve(match ? Number(match[1]) : 0)
    })
    child.on('error', (err: Error) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}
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

// Restore a recycled file by working directly with the recycle bin's
// on-disk format: every deletion is a `$I<id>` metadata record (original name,
// size, time) next to a `$R<id>` content file on the same volume. Matching by
// name + size and moving the content file back is deterministic, synchronous
// and language-neutral — no Shell COM dialogs involved.
// Exported for the batch-delete compensation: an interrupted or rolled-back
// batch leaves recycled files whose database side must be undone by moving
// them back out of the recycle bin, exactly like a manual trash restore.
export async function restoreFromRecycleBin(name: string, size: number, targetPath: string): Promise<boolean> {
  const esc = (value: string) => value.replace(/'/g, "''")
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$name = '" + esc(name) + "'",
    "$size = [long]" + size,
    "$target = '" + esc(targetPath) + "'",
    "foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {",
    "  if (-not $drive.IsReady) { continue }",
    "  $binRoot = Join-Path $drive.RootDirectory.FullName '$Recycle.Bin'",
    "  if (-not (Test-Path -LiteralPath $binRoot)) { continue }",
    "  foreach ($sid in Get-ChildItem -Force -LiteralPath $binRoot -Directory -ErrorAction SilentlyContinue) {",
    "    foreach ($metaFile in Get-ChildItem -Force -LiteralPath $sid.FullName -Filter '$I*' -File -ErrorAction SilentlyContinue) {",
    "      try {",
    "        $bytes = [System.IO.File]::ReadAllBytes($metaFile.FullName)",
    "        if ($bytes.Length -lt 28) { continue }",
    "        $nameLen = [BitConverter]::ToInt32($bytes, 24)",
    "        if ($nameLen -le 0 -or $nameLen -gt 4096) { continue }",
    "        if ($bytes.Length -lt 28 + $nameLen * 2) { continue }",
    "        $origName = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $nameLen * 2).TrimEnd([char]0)",
    "        $origSize = [BitConverter]::ToInt64($bytes, 8)",
    "        if ($origSize -ne $size) { continue }",
    "        # v1 records carry the bare name, v2 records the full original path.",
    "        if ($origName.Contains('')) { if ($origName -ine $target) { continue } } elseif ($origName -cne $name) { continue }",
    "        $rPath = $metaFile.FullName.Replace('$I', '$R')",
    "        if (-not (Test-Path -LiteralPath $rPath)) { continue }",
    "        $targetDir = Split-Path -Parent $target",
    "        if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }",
    "        if (Test-Path -LiteralPath $target) { exit 4 }",
    "        Move-Item -Force -LiteralPath $rPath -Destination $target",
    "        Remove-Item -Force -LiteralPath $metaFile.FullName",
    "        exit 0",
    "      } catch { continue }",
    "    }",
    "  }",
    "}",
    "exit 3",
  ].join('\r\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin restore timed out'))
    }, 30000)
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(true)
      else reject(new Error(code === 3 ? 'No matching file found in the recycle bin (matched by name and size — it may have been emptied or permanently deleted)'
        : code === 4 ? 'A file with the same name already exists at the original location. Resolve the conflict or restore manually from the recycle bin.'
        : `recycle-bin restore failed (${code}): ${stderr.trim().slice(0, 200)}`))
    })
  })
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

app.get('/api/trash', (_req, res) => {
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
  try {
    if (!fs.existsSync(record.path)) {
      await restoreFromRecycleBin(record.name, record.size, record.path)
      const back = await waitForFile(record.path)
      if (!back) {
        res.status(409).json({ success: false, error: 'Restore did not finish: the file never reappeared at its original location (the folder may be gone, or there is a name conflict). Restore it manually from the recycle bin.' })
        return
      }
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle-bin restore failed' })
    return
  }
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

// Opens the folder that held a recycled file in Windows Explorer — the file
// itself lives in the recycle bin, so the parent folder is what remains to
// inspect. Host-only by design.
app.post('/api/trash/:videoId/reveal', (req, res) => {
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
  if (process.platform !== 'win32') {
    res.status(501).json({ success: false, error: 'Reveal is only supported on Windows' })
    return
  }
  const folder = path.dirname(path.resolve(record.path))
  if (!fs.existsSync(folder)) {
    res.status(404).json({ success: false, error: 'The folder no longer exists' })
    return
  }
  const child = spawn('C:\\Windows\\explorer.exe', [folder], { shell: false, stdio: 'ignore', detached: true })
  child.once('error', () => {
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Windows Explorer could not be started' })
  })
  child.once('spawn', () => {
    child.unref()
    res.json({ success: true, data: null })
  })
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
  try {
    const purged = await purgeFromRecycleBin(record.path)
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
    res.status(500).json({ success: false, error: `Purge failed: ${(err as Error).message}` })
  }
})