import fs from 'fs'
import path from 'path'
import { app } from '../../app'
import { loadData, reloadData, withDbTransaction, persistVideoTags, persistProfileMeta, persistWatch,
  stashDeletedVideo, saveLibrarySnapshot, readLibrarySnapshotRows, watchKey, parseWatchKey } from '../../core/data'
import { purgeVideoData, invalidateScanCache } from '../../core/scan'
import { isLocalControlRequest } from '../../core/access'
import { deleteToRecycleBin, logRecycleTiming, snapshotRecycleBin, verifyRecycleBinRecords, type RecycleBinProof } from '../../core/recycle'
import { resolveVideosForFileOps } from '../library'
import { restoreFromRecycleBin } from '../trash'
import type { VideoInfo } from '../../core/types'
import type { DuplicateRun } from '../duplicates'

// The resolve route needs read access to the detector's current run without
// owning any of its state; duplicates.ts hands it a getter at registration
// time, which also avoids a runtime import cycle between the two modules.
export function registerDuplicateResolveRoute(getCurrentRun: () => DuplicateRun | null): void {
  // --- Resolution: keep one copy, merge its data, recycle the rest ---
  // The resolver closes the loop the detector opens: pick a keeper inside a
  // confirmed group, optionally pull the donors' tags / per-profile ratings /
  // favorites / watch progress into it, and send the donors to the recycle bin
  // through the same stash+purge pipeline as a batch delete (restorable).
  // Host-only like every other file-mutating endpoint.

  interface ResolveMigrate {
    tags?: boolean
    rating?: boolean
    favorite?: boolean
    watch?: boolean
  }

  function mergeDuplicateData(data: ReturnType<typeof loadData>, keeperId: string, donorId: string, migrate: ResolveMigrate): void {
    if (migrate.tags) {
      const donorTags = data.videoTags[donorId] ?? []
      if (donorTags.length > 0) {
        data.videoTags[keeperId] = [...new Set([...(data.videoTags[keeperId] ?? []), ...donorTags])]
        persistVideoTags(keeperId)
      }
    }
    // Rating / favorite / watch rows exist per profile. A keeper row the member
    // already has always wins (their own choice beats the donor copy); an
    // absent one is filled from the donor. Watch progress keeps whichever copy
    // sits further into the video.
    for (const [key, override] of Object.entries(data.profileVideoMeta)) {
      const parsed = parseWatchKey(key)
      if (!parsed || parsed.videoId !== donorId) continue
      if (migrate.rating && override.rating !== undefined) {
        const keeperKey = watchKey(parsed.profileId, keeperId)
        if (data.profileVideoMeta[keeperKey]?.rating === undefined) {
          data.profileVideoMeta[keeperKey] = { ...data.profileVideoMeta[keeperKey], rating: override.rating }
          persistProfileMeta(parsed.profileId, keeperId)
        }
      }
      if (migrate.favorite && override.favorite !== undefined) {
        const keeperKey = watchKey(parsed.profileId, keeperId)
        const current = data.profileVideoMeta[keeperKey] ?? {}
        if (current.favorite === undefined) {
          data.profileVideoMeta[keeperKey] = { ...current, favorite: override.favorite }
          persistProfileMeta(parsed.profileId, keeperId)
        }
      }
    }
    if (migrate.watch) {
      for (const [key, donorWatch] of Object.entries(data.watchState)) {
        const parsed = parseWatchKey(key)
        if (!parsed || parsed.videoId !== donorId) continue
        const keeperKey = watchKey(parsed.profileId, keeperId)
        const keeperWatch = data.watchState[keeperKey]
        if (!keeperWatch || donorWatch.position > keeperWatch.position) {
          data.watchState[keeperKey] = donorWatch
          persistWatch(parsed.profileId, keeperId)
        }
      }
    }
  }

  app.post('/api/video-duplicates/resolve', async (req, res) => {
    if (!isLocalControlRequest(req)) {
      res.status(403).json({ success: false, error: 'Resolving duplicates is only available to local clients' })
      return
    }
    if (!req.is('application/json')) {
      res.status(415).json({ success: false, error: 'A JSON request is required' })
      return
    }
    const body = req.body ?? {}
    const { keepVideoId, deleteVideoIds } = body as { keepVideoId?: unknown; deleteVideoIds?: unknown }
    const validId = (value: unknown): value is string => typeof value === 'string' && /^v_[a-z0-9]{1,16}$/.test(value)
    if (!validId(keepVideoId)) {
      res.status(400).json({ success: false, error: 'A valid keepVideoId is required' })
      return
    }
    if (!Array.isArray(deleteVideoIds) || deleteVideoIds.length === 0 || deleteVideoIds.length > 100 || !deleteVideoIds.every(validId)) {
      res.status(400).json({ success: false, error: 'deleteVideoIds must list 1-100 valid video ids' })
      return
    }
    if (deleteVideoIds.includes(keepVideoId)) {
      res.status(400).json({ success: false, error: 'The keeper cannot also be a deletion target' })
      return
    }
    // Every id must belong to one confirmed duplicate group: the resolver is a
    // duplicates-review action, not a generic delete. The validated groups are
    // the detector's own confirmed output (size + full-hash equality).
    const run = getCurrentRun()
    const groups = run?.validatedGroups ?? []
    const group = groups.find(candidate => candidate.includes(keepVideoId))
    if (!group) {
      res.status(409).json({ success: false, error: 'The keeper is not part of a confirmed duplicate group — refresh the scan and try again' })
      return
    }
    const outside = deleteVideoIds.filter(id => !group.includes(id))
    if (outside.length > 0) {
      res.status(409).json({ success: false, error: `These ids are not confirmed duplicates of the keeper: ${outside.join(', ')}` })
      return
    }
    const migrate: ResolveMigrate = {
      tags: (body as { migrate?: ResolveMigrate }).migrate?.tags === true,
      rating: (body as { migrate?: ResolveMigrate }).migrate?.rating === true,
      favorite: (body as { migrate?: ResolveMigrate }).migrate?.favorite === true,
      watch: (body as { migrate?: ResolveMigrate }).migrate?.watch === true,
    }

    const videos: VideoInfo[] | null = resolveVideosForFileOps(res, [keepVideoId, ...deleteVideoIds as string[]])
    if (!videos) return
    const keeper = videos.find(video => video.id === keepVideoId)!
    const donors = videos.filter(video => video.id !== keepVideoId)

    // Merge first: the donors' contributions must already sit on the keeper
    // when the purge wipes the donor rows.
    const data = loadData()
    for (const donor of donors) mergeDuplicateData(data, keeper.id, donor.id, migrate)

    const recycleItems = donors.map(donor => ({ name: donor.name, size: donor.size, path: path.resolve(donor.path) }))
    const startedAt = Date.now()
    let stageStartedAt = startedAt
    const stages: Array<[string, number]> = []
    const lap = (stage: string): void => {
      const now = Date.now()
      stages.push([stage, now - stageStartedAt])
      stageStartedAt = now
    }
    // The bin's record names before the delete, so the verification reads
    // only what this batch added.
    const binSnapshot = snapshotRecycleBin(recycleItems.map(item => item.path))
    try {
      await deleteToRecycleBin(recycleItems.map(item => item.path))
    } catch (err) {
      lap('delete')
      logRecycleTiming(`duplicate resolve failed (${donors.length} file(s))`, startedAt, stages)
      reloadData()
      res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle bin deletion failed' })
      return
    }
    lap('delete')

    const deleted: string[] = []
    const kept: Array<{ id: string; error: string }> = []
    const snapshot = readLibrarySnapshotRows()
    let snapshotChanged = false
    // Same presence proof as the batch-delete route: a donor that Windows really
    // deleted (full-bin dialog answered with Yes) must not get a restorable
    // record. A donor is redundant by definition, so an unverified one is simply
    // purged without a trash entry.
    let proofs: Array<RecycleBinProof | null>
    try {
      proofs = await verifyRecycleBinRecords(recycleItems, { snapshot: binSnapshot })
    } catch {
      proofs = donors.map(() => null)
    }
    lap('verify')
    try {
      withDbTransaction(() => {
        for (const [index, donor] of donors.entries()) {
          if (fs.existsSync(donor.path)) {
            kept.push({ id: donor.id, error: 'file still exists (locked or cancelled)' })
            continue
          }
          deleted.push(donor.id)
          const proof = proofs[index]
          if (proof) stashDeletedVideo(data, donor, proof.recycleRecord)
          purgeVideoData(data, donor.id)
          if (snapshot[donor.id]) { delete snapshot[donor.id]; snapshotChanged = true }
        }
        if (snapshotChanged) saveLibrarySnapshot(snapshot)
      })
    } catch (err) {
      reloadData()
      const restored = await Promise.all(donors.map((donor, index) =>
        restoreFromRecycleBin(donor.name, donor.size, path.resolve(donor.path), { recycleRecord: proofs[index]?.recycleRecord })
          .catch(() => false)))
      logRecycleTiming(`duplicate resolve rolled back (${donors.length} file(s))`, startedAt, stages)
      res.status(500).json({
        success: false,
        error: err instanceof Error ? err.message : 'Resolving duplicates failed',
        data: { restoredFiles: restored.filter(Boolean).length },
      })
      return
    }
    invalidateScanCache()
    logRecycleTiming(`duplicate resolve of ${donors.length} file(s)`, startedAt, stages)
    res.json({ success: true, data: { kept: keeper.id, deleted, keptFiles: kept } })
  })
}
