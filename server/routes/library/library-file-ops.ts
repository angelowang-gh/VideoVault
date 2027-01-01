import fs from 'fs'
import path from 'path'
import type { VideoInfo } from '../../core/types'
import express from 'express'
import { app } from '../../app'
import { loadData, stashDeletedVideo, saveLibrarySnapshot, withDbTransaction, reloadData } from '../../core/data'
import { invalidateScanCache, purgeVideoData, moveVideoFile, partialCopyPath, findVideo, generateVideoId, SourceLeftBehindError } from '../../core/scan'
import { isLocalControlRequest } from '../../core/access'
import { journalBatchDelete, clearBatchDelete, journalBatchMove, clearBatchMove, setBatchMovePhase } from '../batch-ops'
import { restoreFromRecycleBin } from '../trash'
import { deleteToRecycleBin, getRecycleBinQuotas, logRecycleTiming, snapshotRecycleBin, verifyRecycleBinRecords, type RecycleBinProof, type RecycleBinQuota } from '../../core/recycle'
import { isInsideVideoRoot } from '../duplicates'
// Cross-module wiring (symbols moved with their owning state).
import { loadLibrarySnapshot, migrateVideoData } from './library-reconcile'


// --- Batch file management (delete to recycle bin, move between folders) ---

// Shared validation for the file-mutating batch endpoints: every id must
// resolve to a real file inside the loaded folders.
export function resolveVideosForFileOps(res: express.Response, videoIds: unknown): VideoInfo[] | null {
  const validId = (id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id)
  if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > 5000 || !videoIds.every(validId)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return null
  }
  const data = loadData(true)
  const videos: VideoInfo[] = []
  for (const videoId of new Set<string>(videoIds as string[])) {
    const video = findVideo(data, videoId)
    const root = video && data.scanPaths
      .map(scanPath => path.resolve(scanPath))
      .find(scanPath => isInsideVideoRoot(path.resolve(video.path), scanPath))
    if (!video || !root || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: `Video ${videoId} is missing or outside loaded folders` })
      return null
    }
    videos.push(video)
  }
  return videos
}




// Batch file operations accept an optional Idempotency-Key. Without one, a
// retried delete/move is indistinguishable from a real failure ("file still
// exists", "a file with this name is already there"), which is exactly the
// report the user sees after a flaky network replay. With one, the first
// successful answer is stored briefly and handed back verbatim.
export const IDEMPOTENT_BATCH_TTL_MS = 10 * 60 * 1000
export const idempotentBatchResults = new Map<string, { at: number; status: number; body: unknown }>()

export function idempotencyKeyOf(req: express.Request): string | null {
  const key = req.get('Idempotency-Key')
  return key && /^[A-Za-z0-9_-]{1,80}$/.test(key) ? key : null
}

export function replayIdempotentBatch(req: express.Request, res: express.Response): boolean {
  const key = idempotencyKeyOf(req)
  if (!key) return false
  const record = idempotentBatchResults.get(key)
  if (!record) return false
  if (Date.now() - record.at > IDEMPOTENT_BATCH_TTL_MS) {
    idempotentBatchResults.delete(key)
    return false
  }
  res.status(record.status).json(record.body)
  return true
}

export function rememberIdempotentBatch(req: express.Request, status: number, body: unknown): void {
  const key = idempotencyKeyOf(req)
  if (!key || status >= 400) return
  const now = Date.now()
  for (const [existing, record] of idempotentBatchResults) {
    if (now - record.at > IDEMPOTENT_BATCH_TTL_MS) idempotentBatchResults.delete(existing)
  }
  idempotentBatchResults.set(key, { at: now, status, body })
}

app.post('/api/videos/batch-delete', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Deleting videos is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  if (replayIdempotentBatch(req, res)) return
  const body = req.body ?? {}
  const videos = resolveVideosForFileOps(res, body.videoIds)
  if (!videos) return
  const permanent = body.permanent === true
  const recycleItems = videos.map(video => ({ name: video.name, size: video.size, path: path.resolve(video.path) }))
  // Every stage of a recycle is timed; a delete that takes 20 seconds must be
  // attributable to the quota check, the shell call or the verification from
  // the server log alone.
  const startedAt = Date.now()
  let stageStartedAt = startedAt
  const stages: Array<[string, number]> = []
  const lap = (stage: string): void => {
    const now = Date.now()
    stages.push([stage, now - stageStartedAt])
    stageStartedAt = now
  }
  // Recycle-bin quota precheck: a bin over its capacity makes Windows pop its
  // own "permanently delete?" dialog — up to two minutes of nothing on the
  // server, and a Yes answer really deletes the file while the caller would
  // still record it as restorable. Refuse up front (per drive, in batch order)
  // so the client can ask for an explicit confirmation instead; volumes whose
  // capacity Windows does not expose are skipped (the post-delete verification
  // still catches the outcome).
  if (!permanent) {
    const overflows = await findRecycleBinQuotaOverflows(videos)
    lap('quota')
    if (overflows.length > 0) {
      logRecycleTiming(`batch delete refused, bin full (${videos.length} file(s))`, startedAt, stages)
      res.status(409).json({
        success: false,
        error: `The recycle bin on ${overflows[0].drive} cannot hold this deletion (${overflows.length} file(s) exceed the remaining capacity). Confirm a permanent delete instead.`,
        code: 'recycle-bin-full',
        data: { needsPermanent: true, over: overflows },
      })
      return
    }
  }
  if (permanent) {
    // Explicitly confirmed: gone means gone. No trash record is created for a
    // file that no longer exists anywhere, and no recycle journal either —
    // the startup recovery's compensation path assumes recycled (restorable)
    // files and would fabricate records for these.
    const data = loadData()
    const deleted: string[] = []
    const kept: Array<{ id: string; error: string }> = []
    const snapshot = loadLibrarySnapshot()
    let snapshotChanged = false
    try {
      withDbTransaction(() => {
        for (const video of videos) {
          try {
            fs.rmSync(path.resolve(video.path), { force: true })
          } catch (err) {
            kept.push({ id: video.id, error: err instanceof Error ? err.message : 'could not delete the file' })
            continue
          }
          deleted.push(video.id)
          purgeVideoData(data, video.id)
          if (snapshot[video.id]) { delete snapshot[video.id]; snapshotChanged = true }
        }
        if (snapshotChanged) saveLibrarySnapshot(snapshot)
      })
    } catch (err) {
      reloadData()
      res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Permanent delete failed' })
      return
    }
    invalidateScanCache()
    const responseBody = { success: true, data: { deleted, kept, permanent: true } }
    rememberIdempotentBatch(req, 200, responseBody)
    res.json(responseBody)
    return
  }
  // Journal the intent before the first file moves: files-first leaves one
  // dangerous window (recycled, database not committed) and the startup
  // recovery in routes/batch-ops.ts finishes exactly that state.
  const batchId = journalBatchDelete(videos.map(video => ({
    videoId: video.id, path: path.resolve(video.path), name: video.name, size: video.size,
  })))
  // The bin's record names as they are before the delete: the verification
  // afterwards then reads only the records this batch added, not all of them.
  const binSnapshot = snapshotRecycleBin(recycleItems.map(item => item.path))
  try {
    await deleteToRecycleBin(recycleItems.map(item => item.path))
  } catch (err) {
    lap('delete')
    logRecycleTiming(`batch delete failed (${videos.length} file(s))`, startedAt, stages)
    clearBatchDelete(batchId) // nothing was recycled
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle bin deletion failed' })
    return
  }
  lap('delete')
  // Presence proof: only files a $I/$R pair puts IN the bin get a restorable
  // record. A Windows "permanently delete?" Yes answer (bin full) or a bin
  // auto-eviction really deletes the file — the old code still claimed those
  // were recoverable, and every later restore attempt failed for good.
  let proofs: Array<RecycleBinProof | null>
  try {
    proofs = await verifyRecycleBinRecords(recycleItems, { snapshot: binSnapshot })
  } catch {
    // Verification unavailable: fail closed. The file is gone either way; the
    // difference is only whether a record claims recoverability it cannot
    // prove, so nothing is stashed and nothing pretends.
    proofs = videos.map(() => null)
  }
  lap('verify')
  const data = loadData()
  const deleted: string[] = []
  const permanentDeleted: Array<{ id: string; name: string }> = []
  const kept: Array<{ id: string; error: string }> = []
  const snapshot = loadLibrarySnapshot()
  let snapshotChanged = false
  // One transaction for the whole batch: the per-video purge writes land as
  // savepoints, so a failure part-way rolls every video back instead of
  // leaving the database half-purged.
  try {
    withDbTransaction(() => {
      for (const [index, video] of videos.entries()) {
        if (fs.existsSync(video.path)) {
          kept.push({ id: video.id, error: 'file still exists (locked or cancelled)' })
          continue
        }
        const proof = proofs[index]
        if (!proof) {
          // Genuinely gone, provably not in the bin: purge the records with it
          // and report it as permanent so the client can say so.
          deleted.push(video.id)
          permanentDeleted.push({ id: video.id, name: video.name })
          purgeVideoData(data, video.id)
          if (snapshot[video.id]) { delete snapshot[video.id]; snapshotChanged = true }
          continue
        }
        deleted.push(video.id)
        stashDeletedVideo(data, video, proof.recycleRecord)
        purgeVideoData(data, video.id)
        if (snapshot[video.id]) { delete snapshot[video.id]; snapshotChanged = true }
      }
      if (snapshotChanged) {
        saveLibrarySnapshot(snapshot)
      }
    })
  } catch (err) {
    // The transaction rolled back, so the database still knows every video —
    // but the in-memory state does not: stash/purge already ran inside the
    // transaction and only the database was undone. Reload before answering,
    // otherwise a later persistAllData (backup import, seed) writes this
    // half-purged state back and the loss becomes permanent.
    reloadData()
    // The files are already in the recycle bin. Put them back so both sides
    // agree the deletion did not happen; whatever cannot be restored stays
    // journaled for the startup recovery, which finishes the database side for
    // exactly those files.
    const restored = await Promise.all(videos.map((video, index) =>
      restoreFromRecycleBin(video.name, video.size, path.resolve(video.path), { recycleRecord: proofs[index]?.recycleRecord })
        .catch(() => false)))
    if (restored.every(ok => ok)) clearBatchDelete(batchId)
    logRecycleTiming(`batch delete rolled back (${videos.length} file(s))`, startedAt, stages)
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Batch delete failed' })
    return
  }
  clearBatchDelete(batchId)
  invalidateScanCache()
  logRecycleTiming(`batch delete of ${videos.length} file(s)`, startedAt, stages)
  const responseBody = { success: true, data: { deleted, kept, permanentDeleted } }
  rememberIdempotentBatch(req, 200, responseBody)
  res.json(responseBody)
})

// Groups the batch per volume and refuses the deletions a recycle bin cannot
// hold. Volumes without a readable capacity (or a failed quota probe) pass —
// the post-delete verification is the safety net for those.
export async function findRecycleBinQuotaOverflows(videos: VideoInfo[]): Promise<Array<{ id: string; name: string; drive: string }>> {
  let quotas: RecycleBinQuota[]
  try {
    quotas = await getRecycleBinQuotas({}, videos.map(video => video.path))
  } catch {
    return []
  }
  const remaining = new Map<string, number>()
  for (const quota of quotas) {
    if (quota.maxBytes === null) continue
    remaining.set(quota.drive.toLowerCase(), Math.max(0, quota.maxBytes - quota.usedBytes))
  }
  if (remaining.size === 0) return []
  const overflows: Array<{ id: string; name: string; drive: string }> = []
  const spent = new Map<string, number>()
  for (const video of videos) {
    const drive = path.parse(path.resolve(video.path)).root.toLowerCase()
    const free = remaining.get(drive)
    if (free === undefined) continue
    const usedSoFar = spent.get(drive) ?? 0
    if (video.size + usedSoFar > free) {
      overflows.push({ id: video.id, name: video.name, drive })
      continue
    }
    spent.set(drive, usedSoFar + video.size)
  }
  return overflows
}

// --- Batch move as a background job ---
// A cross-drive move of a multi-GB video is copy + byte-verify + unlink.
// Running that inside the request handler held the HTTP request open for the
// whole copy and stalled the client for minutes; the fs helpers are async now,
// but a batch of files still serializes into one long request. The route
// validates and journals up front, answers 202 with the batch id, and a
// background pump performs the file moves and the id migration exactly as the
// old inline path did; the client polls the progress endpoint for the outcome.
export interface BatchMoveJob {
  batchId: string
  videos: Array<{ id: string; path: string; name: string; size: number }>
  target: string
  state: 'moving' | 'migrating' | 'done' | 'failed'
  total: number
  movedCount: number
  current: string | null
  moved: Array<{ oldId: string; newId: string; name: string; path: string }>
  failed: Array<{ id: string; error: string }>
  error: string | null
  finishedAt: number | null
}
export const batchMoveJobs = new Map<string, BatchMoveJob>()
// Late pollers still deserve the final verdict, but finished jobs must not
// accumulate forever; each start or poll sweeps the expired ones.
export const BATCH_MOVE_JOB_TTL_MS = 5 * 60 * 1000
export function pruneBatchMoveJobs(): void {
  const now = Date.now()
  for (const [id, job] of batchMoveJobs) {
    if (job.finishedAt !== null && now - job.finishedAt > BATCH_MOVE_JOB_TTL_MS) batchMoveJobs.delete(id)
  }
}

export function pumpBatchMove(job: BatchMoveJob): void {
  void (async () => {
    const data = loadData()
    const movedFiles: Array<{ oldId: string; from: string; path: string; name: string }> = []
    try {
      for (const video of job.videos) {
        job.current = video.name
        const source = path.resolve(video.path)
        const destination = path.join(job.target, video.name)
        try {
          if (source === destination) throw new Error('already in the target folder')
          if (fs.existsSync(destination)) throw new Error('a file with the same name exists in the target folder')
          // From this line on, a file at the destination is this move's own.
          setBatchMovePhase(job.batchId, source, 'moving')
          await moveVideoFile(source, destination, partialCopyPath(destination, job.batchId))
        } catch (err) {
          // Unless the move failed anywhere short of its copy being in place:
          // a file that shows up at the destination afterwards is then not
          // this move's, and the recovery must not take it for the copy.
          if (!(err instanceof SourceLeftBehindError)) setBatchMovePhase(job.batchId, source, undefined)
          job.failed.push({ id: video.id, error: err instanceof Error ? err.message : 'move failed' })
          continue
        }
        movedFiles.push({ oldId: video.id, from: source, path: destination, name: video.name })
        job.movedCount = movedFiles.length
      }
      job.current = null
      job.state = 'migrating'
      const snapshot = loadLibrarySnapshot()
      let snapshotChanged = false
      // One transaction migrating exactly the files that moved: a failure
      // part-way rolls every id back instead of leaving half of them migrated.
      try {
        withDbTransaction(() => {
          for (const movedFile of movedFiles) {
            const newId = generateVideoId(movedFile.path)
            migrateVideoData(data, movedFile.oldId, newId)
            if (snapshot[movedFile.oldId]) {
              delete snapshot[movedFile.oldId]
              snapshot[newId] = { path: movedFile.path, name: movedFile.name, size: fs.statSync(movedFile.path).size }
              snapshotChanged = true
            }
            job.moved.push({ oldId: movedFile.oldId, newId, name: movedFile.name, path: movedFile.path })
          }
          if (snapshotChanged) {
            saveLibrarySnapshot(snapshot)
          }
        })
      } catch (err) {
        // The transaction rolled back to the old ids, but the in-memory state
        // was already migrated inside it — reload so a later persist cannot
        // write the migrated shape back under the old database ids.
        reloadData()
        // Move the files back so both sides agree the move did not happen.
        // Whatever cannot move back stays journaled for the startup recovery,
        // which re-runs the migration for exactly those files. The way back
        // is a cross-device move too, so it gets its own partial file beside
        // the source, where the recovery looks for it.
        let allRestored = true
        for (const movedFile of movedFiles) {
          try {
            await moveVideoFile(movedFile.path, movedFile.from, partialCopyPath(movedFile.from, job.batchId))
          } catch {
            allRestored = false
          }
        }
        if (allRestored) clearBatchMove(job.batchId)
        job.state = 'failed'
        job.error = err instanceof Error ? err.message : 'Batch move failed'
        return
      }
      clearBatchMove(job.batchId)
      invalidateScanCache()
      job.state = 'done'
    } catch (err) {
      job.state = 'failed'
      job.error = err instanceof Error ? err.message : 'Batch move failed'
    } finally {
      job.current = null
      job.finishedAt = Date.now()
    }
  })()
}

app.post('/api/videos/batch-move', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Moving videos is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  if (replayIdempotentBatch(req, res)) return
  const body = req.body ?? {}
  const videos = resolveVideosForFileOps(res, body.videoIds)
  if (!videos) return
  const { targetPath } = body
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    res.status(400).json({ success: false, error: 'A targetPath is required' })
    return
  }
  const target = path.resolve(targetPath.trim())
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    res.status(400).json({ success: false, error: 'Target folder does not exist' })
    return
  }
  const data = loadData()
  if (!data.scanPaths.some(scanPath => isInsideVideoRoot(target, path.resolve(scanPath)) || path.resolve(scanPath) === target)) {
    res.status(400).json({ success: false, error: 'Target folder is not inside the loaded folders' })
    return
  }
  pruneBatchMoveJobs()
  // Journal the intent before the first file moves, then move the files
  // OUTSIDE the database transaction: a cross-drive copy of a multi-GB file
  // must not hold the write lock for minutes, and the journal covers the
  // crash window (see routes/batch-ops.ts). Per-file failures land in
  // `failed` exactly as before.
  const batchId = journalBatchMove(videos.map(video => ({
    videoId: video.id, from: path.resolve(video.path), to: path.join(target, video.name),
    name: video.name, size: video.size,
  })))
  const job: BatchMoveJob = {
    batchId,
    videos: videos.map(video => ({ id: video.id, path: video.path, name: video.name, size: video.size })),
    target,
    state: 'moving',
    total: videos.length,
    movedCount: 0,
    current: null,
    moved: [],
    failed: [],
    error: null,
    finishedAt: null,
  }
  batchMoveJobs.set(batchId, job)
  pumpBatchMove(job)
  const response = { success: true, data: { started: true, batchId } }
  rememberIdempotentBatch(req, 202, response)
  res.status(202).json(response)
})

app.get('/api/videos/batch-move/progress', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Batch move progress is only available to local clients' })
    return
  }
  pruneBatchMoveJobs()
  const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : ''
  const job = batchMoveJobs.get(batchId)
  if (!job) {
    res.status(404).json({ success: false, error: 'Unknown batch id — the job never started or its result expired' })
    return
  }
  res.json({ success: true, data: {
    state: job.state,
    total: job.total,
    movedCount: job.movedCount,
    current: job.current,
    // The migrated id list is only meaningful once the transaction committed;
    // on failure the files were moved back, so the list is empty again.
    moved: job.state === 'done' ? job.moved : [],
    failed: job.failed,
    error: job.error,
  } })
})

