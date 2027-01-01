import fs from 'fs'
import path from 'path'
import type { AppData, VideoInfo } from '../../core/types'
import {
  loadData,
  stashDeletedVideo,
  readLibrarySnapshotRows,
  saveLibrarySnapshot,
  persistVideoMigration,
  defaultMeta,
  withDbTransaction,
  reloadData,
  watchKey,
  parseWatchKey,
  hasProfileRowsForVideo,
} from '../../core/data'
import { purgeVideoData, hlsHook, restoreScanSnapshots, generateVideoId, partialCopyPath } from '../../core/scan'
import type { RawVideoEntry } from '../../core/scan'
import { THUMB_DIR, SHOTS_DIR, HLS_DIR, getRemuxPath, getAllHlsDirs, getSubtitleDir } from '../../core/paths'
import { clearBatchDelete, clearBatchMove, readBatchDeleteJournals, readBatchMoveJournals, type BatchJournal, type BatchMoveItem } from '../batch-ops'
// Cross-module wiring (symbols moved with their owning state).
import { MigrationRejectionReport, VideoMigrationReport } from './library-query'


// --- Library snapshot: tracks the last scan so moves and renames can be detected ---

export interface LibrarySnapshotEntry {
  path: string
  name: string
  size: number
}

export type LibrarySnapshot = Record<string, LibrarySnapshotEntry>

// --- Interrupted batch operations ---
// See routes/batch-ops.ts for the three-layer design. Files-first leaves one
// interrupted shape per operation (files mutated, database not committed);
// ids are path-derived, so finishing the database side is deterministic. A
// committed purge/migration leaves no old-id records behind — re-running one
// would downgrade the trash record the commit kept — so only videos whose
// records are still documented are completed. Testing videoMeta alone was not
// enough: a journal whose videos only carried tags, watch progress, faces or
// collection membership looked "already purged", the entry was cleared and
// those rows became permanent orphans.
export function hasResidualVideoData(data: AppData, videoId: string): boolean {
  return data.videoMeta[videoId] !== undefined
    || data.videoTags[videoId] !== undefined
    || hasProfileRowsForVideo(data, videoId)
    || data.faceProcessed[videoId] !== undefined
    || Object.keys(data.faceSuppressed ?? {}).some(id => data.faceSuppressed[id]?.videoId === videoId)
    || Object.values(data.faces).some(face => face?.videoId === videoId)
    || (data.collections ?? []).some(collection => collection.items.some(item => item.videoId === videoId))
}

function fileSize(file: string): number {
  try { return fs.statSync(file).size } catch { return -1 }
}

// The file side of one interrupted batch move. Every item is in exactly one
// shape on disk, and the shape says what became of the move:
//
//   source, no destination     never got far, or its copy failed
//   source, partial file       interrupted while copying
//   source, destination        the verified copy was renamed into place and
//                              the source not removed yet
//   destination, no source     the move finished, the database did not
//
// A partial file goes whatever it holds: a copy that was not renamed into
// place was never published, and the next attempt simply copies again. The
// source is removed only once the destination is known to be this move's own
// copy — the item's phase says so, and only a renamed, byte-verified copy
// ever gets there — and to hold what the journal says it must.
function settleInterruptedMove(moveJournal: BatchJournal<BatchMoveItem>): { finished: BatchMoveItem[]; stuck: boolean } {
  const finished: BatchMoveItem[] = []
  let stuck = false
  for (const item of moveJournal.items) {
    // The partial file sits beside whichever end was being written: the
    // destination, or the source while a move was being taken back.
    for (const base of [item.to, item.from]) {
      const part = partialCopyPath(base, moveJournal.batchId)
      if (!fs.existsSync(part)) continue
      try {
        fs.rmSync(part, { force: true })
      } catch (err) {
        console.error(`[batch-ops] could not remove the interrupted copy of ${item.name} (${part}):`, err instanceof Error ? err.message : err)
        stuck = true
      }
    }
    const hasSource = fs.existsSync(item.from)
    const hasDestination = fs.existsSync(item.to)
    if (!hasDestination) continue
    if (!hasSource) {
      const destinationSize = fileSize(item.to)
      if (destinationSize !== item.size) {
        console.warn(`[batch-ops] the destination of an interrupted move of ${item.name} is ${destinationSize} bytes; the journal says ${item.size}`)
      }
      finished.push(item)
      continue
    }
    // Both present. An item whose move never began is left exactly as it is:
    // the batch either did not get to it, or refused it because a file of
    // that name was already in the target folder — that file is not ours.
    if (item.phase !== 'moving') continue
    if (fileSize(item.from) !== item.size || fileSize(item.to) !== item.size) {
      console.warn(`[batch-ops] left both files of an interrupted move of ${item.name} in place: their sizes do not match the journal`)
      continue
    }
    try {
      fs.rmSync(item.from)
    } catch (err) {
      console.error(`[batch-ops] could not remove the source of a finished copy of ${item.name} (${item.from}):`, err instanceof Error ? err.message : err)
      stuck = true
      continue
    }
    finished.push(item)
  }
  return { finished, stuck }
}

export function completeInterruptedBatchOps(): void {
  for (const deleteJournal of readBatchDeleteJournals()) {
    if (!deleteJournal?.items?.length) {
      if (deleteJournal?.batchId) clearBatchDelete(deleteJournal.batchId)
      continue
    }
    const missing = deleteJournal.items.filter(item => !fs.existsSync(item.path))
    if (missing.length > 0) {
      const snapshot = loadLibrarySnapshot()
      let snapshotChanged = false
      const data = loadData()
      try {
        withDbTransaction(() => {
          for (const item of missing) {
            if (!hasResidualVideoData(data, item.videoId) && !snapshot[item.videoId]) continue
            stashDeletedVideo(data, { id: item.videoId, path: item.path, name: item.name, size: item.size } as VideoInfo)
            purgeVideoData(data, item.videoId)
            if (snapshot[item.videoId]) { delete snapshot[item.videoId]; snapshotChanged = true }
          }
          if (snapshotChanged) saveLibrarySnapshot(snapshot)
        })
      } catch (err) {
        // Keep the journal so the next start retries, and put memory back in
        // line with the rolled-back database before anything else reads it.
        reloadData()
        console.error('[batch-ops] interrupted batch delete recovery failed:', err instanceof Error ? err.message : err)
        continue
      }
      console.log(`[batch-ops] finished the interrupted batch delete: ${missing.length} video(s)`)
    }
    clearBatchDelete(deleteJournal.batchId)
  }
  for (const moveJournal of readBatchMoveJournals()) {
    if (!moveJournal?.items?.length) {
      if (moveJournal?.batchId) clearBatchMove(moveJournal.batchId)
      continue
    }
    const { finished: moved, stuck } = settleInterruptedMove(moveJournal)
    if (moved.length > 0) {
      const snapshot = loadLibrarySnapshot()
      let snapshotChanged = false
      const data = loadData()
      try {
        withDbTransaction(() => {
          for (const item of moved) {
            if (!hasResidualVideoData(data, item.videoId) && !snapshot[item.videoId]) continue
            const newId = generateVideoId(item.to)
            migrateVideoData(data, item.videoId, newId)
            if (snapshot[item.videoId]) {
              delete snapshot[item.videoId]
              snapshot[newId] = { path: item.to, name: item.name, size: fs.statSync(item.to).size }
              snapshotChanged = true
            }
          }
          if (snapshotChanged) saveLibrarySnapshot(snapshot)
        })
      } catch (err) {
        reloadData()
        console.error('[batch-ops] interrupted batch move recovery failed:', err instanceof Error ? err.message : err)
        continue
      }
      console.log(`[batch-ops] finished the interrupted batch move: ${moved.length} video(s)`)
    }
    // A file that would not go leaves the journal for the next start, which
    // runs the same pass again — every step above is safe to repeat.
    if (stuck) continue
    clearBatchMove(moveJournal.batchId)
  }
}

export function loadLibrarySnapshot(): LibrarySnapshot {
  return readLibrarySnapshotRows()
}

// Similarity of two already-normalized names. `cutoff` lets the caller stop
// early: pairs that provably score below it return a value < cutoff without
// finishing the DP (the exact number is never needed for a rejected pair).
// The default keeps the exact legacy score.
export function nameSimilarity(a: string, b: string, cutoff = 0): number {
  if (a === b) return 1
  if (!a.length || !b.length) return 0
  const maxLen = Math.max(a.length, b.length)
  // The edit distance is at least the length difference, so a large enough
  // gap already proves similarity < cutoff — no DP needed.
  if (Math.abs(a.length - b.length) > (1 - cutoff) * maxLen) return cutoff - 1
  // Largest distance that can still reach the cutoff: similarity >= cutoff
  // requires dist <= (1 - cutoff) * maxLen.
  const allow = Math.floor((1 - cutoff) * maxLen)
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (curr[j] < rowMin) rowMin = curr[j]
    }
    // An optimal edit path passes through every row and its cost never
    // decreases, so a row whose minimum is already beyond `allow` cannot
    // finish at or below it.
    if (rowMin > allow) return cutoff - 1
    prev = curr
  }
  return 1 - prev[b.length] / maxLen
}

export function migrateVideoData(data: AppData, oldId: string, newId: string) {
  const meta = data.videoMeta[oldId]
  if (meta) data.videoMeta[newId] = { ...(data.videoMeta[newId] || { ...defaultMeta }), ...meta }
  delete data.videoMeta[oldId]
  const oldTags = data.videoTags[oldId]
  if (oldTags) data.videoTags[newId] = [...new Set([...(data.videoTags[newId] || []), ...oldTags])]
  delete data.videoTags[oldId]
  // Every member's progress and rating/favorite overrides follow the video.
  for (const key of Object.keys(data.watchState)) {
    const parsed = parseWatchKey(key)
    if (parsed?.videoId !== oldId) continue
    data.watchState[watchKey(parsed.profileId, newId)] = data.watchState[key]
    delete data.watchState[key]
  }
  for (const key of Object.keys(data.profileVideoMeta)) {
    const parsed = parseWatchKey(key)
    if (parsed?.videoId !== oldId) continue
    data.profileVideoMeta[watchKey(parsed.profileId, newId)] = data.profileVideoMeta[key]
    delete data.profileVideoMeta[key]
  }
  if (data.faceProcessed[oldId]) data.faceProcessed[newId] = true
  delete data.faceProcessed[oldId]
  // Collection items keep their position; only the video identity moves.
  for (const collection of data.collections ?? []) {
    for (const item of collection.items) {
      if (item.videoId === oldId) item.videoId = newId
    }
  }
  for (const face of Object.values(data.faces)) {
    if (face.videoId === oldId) face.videoId = newId
  }
  // Thumbnail and screenshot caches are keyed by the path-derived id; move them
  // so covers keep working without regeneration.
  for (const suffix of ['.jpg', '.cover.jpg']) {
    const from = path.join(THUMB_DIR, `${oldId}${suffix}`)
    const to = path.join(THUMB_DIR, `${newId}${suffix}`)
    if (fs.existsSync(from) && !fs.existsSync(to)) {
      try { fs.renameSync(from, to) } catch { /* keep the cache under the old id */ }
    }
  }
  const fromDir = path.join(SHOTS_DIR, oldId)
  const toDir = path.join(SHOTS_DIR, newId)
  if (fs.existsSync(fromDir) && !fs.existsSync(toDir)) {
    try { fs.renameSync(fromDir, toDir) } catch { /* keep the cache under the old id */ }
  }
  const fromSubs = getSubtitleDir(oldId)
  const toSubs = getSubtitleDir(newId)
  if (fs.existsSync(fromSubs) && !fs.existsSync(toSubs)) {
    try { fs.renameSync(fromSubs, toSubs) } catch { /* keep the cache under the old id */ }
  }
  const fromRemux = getRemuxPath(oldId)
  const toRemux = getRemuxPath(newId)
  if (fs.existsSync(fromRemux) && !fs.existsSync(toRemux)) {
    try { fs.renameSync(fromRemux, toRemux) } catch { /* keep the cache under the old id */ }
  }
  // A live transcode writes into the directory that is about to move, so it is
  // abandoned rather than renamed; finished VOD caches just follow the id.
  hlsHook.abandon(oldId, 'The video moved — live transcoding restarts on the next play')
  const fromHlsDirs = getAllHlsDirs(oldId)
  for (const fromDir of fromHlsDirs) {
    // Pair by the tier suffix (`-p720`, `-a1`...) instead of list position:
    // alternate-audio tiers are discovered on disk and the two lists can differ
    // in length.
    const suffix = path.basename(fromDir).slice(oldId.length)
    const toDir = path.join(HLS_DIR, `${newId}${suffix}`)
    if (fs.existsSync(fromDir) && !fs.existsSync(toDir)) {
      try { fs.renameSync(fromDir, toDir) } catch { /* keep the cache under the old id */ }
    }
  }
  persistVideoMigration(oldId, newId)
}

// Match re-appeared files against vanished ones (moves and renames) and carry
// their labels, ratings, covers, watch state and face records over. Only unique,
// confident matches migrate: equal size is required and the file name must agree,
// because duplicate files of the same size exist legitimately.
// `offlinePaths` marks a scan that could not see whole folders (drive offline,
// directory unreadable): snapshot entries under those paths are excluded from
// pairing — the whole offline folder would pose as "disappeared" and a
// same-size newcomer could steal its identity — and are carried forward so
// detection still works once the folder returns. Readable folders keep full
// move detection while others are missing.
export function reconcileLibrary(data: AppData, current: RawVideoEntry[], offlinePaths?: string[]): { migrations: VideoMigrationReport[]; rejections: MigrationRejectionReport[] } {
  const snapshot = loadLibrarySnapshot()
  const currentIds = new Set(current.map(v => v.id))
  // A partial scan is partial only under the paths it could not read: their
  // snapshot entries must not pair with newcomers (a same-size file elsewhere
  // could steal an identity that is merely unreadable right now), but the rest
  // of the library is as trustworthy as ever. Gating the whole pass on
  // `offlinePaths.length` let one locked subdirectory disable rename/move
  // detection for every folder until it became readable again.
  const offlinePrefixes = (offlinePaths ?? []).map(p => (p.endsWith(path.sep) ? p : p + path.sep))
  const isOffline = (filePath: string) => offlinePrefixes.some(prefix => filePath.startsWith(prefix))
  const disappeared = Object.keys(snapshot).filter(id => !currentIds.has(id) && !isOffline(snapshot[id].path))
  const added = current.filter(v => !snapshot[v.id] && !isOffline(v.path))
  const migrations: VideoMigrationReport[] = []
  // Refusals are capped: a mirror-shaped library can contain thousands of
  // same-size pairs, and this array travels in every refresh response.
  const REJECTION_REPORT_MAX = 100
  const rejections: MigrationRejectionReport[] = []

  if (disappeared.length && added.length) {
    const norm = (s: string) => s.trim().toLowerCase()
    const directoryOf = (filePath: string) => {
      const dir = path.dirname(filePath)
      return process.platform === 'win32' ? dir.toLowerCase() : dir
    }
    // Folders the snapshot already knew about. Same-folder renames always pair;
    // a cross-folder pair is only considered when its destination folder is new
    // (a move that created/renamed a folder), never when the file merely appeared
    // in a folder that already existed. That second case is exactly the NAS
    // two-end sync trap: a vanished file's labels, rating and resume position
    // would silently land on an unrelated same-size file in another library
    // folder. The id-based move detection still covers explicit moves.
    const snapshotDirs = new Set(Object.values(snapshot).map(entry => directoryOf(entry.path)))
    const candidates = new Map<string, Array<{ oldId: string; score: number; sameName: boolean; sameFolder: boolean }>>()
    // Added video id → best refused cross-folder candidate. Reported after
    // matching so only files that ended up without any pairing are listed.
    const refusedCrossFolder = new Map<string, { oldPath: string }>()
    // Equal size is a hard requirement, so bucket both sides by size first:
    // pairing only runs inside buckets, which turns a 10k-file refresh from
    // an added × disappeared full cross product into O(n) map inserts plus
    // small per-size loops.
    const bySize = new Map<number, { added: RawVideoEntry[]; gone: string[] }>()
    for (const addedVideo of added) {
      const bucket = bySize.get(addedVideo.size) ?? { added: [], gone: [] }
      bucket.added.push(addedVideo)
      bySize.set(addedVideo.size, bucket)
    }
    for (const oldId of disappeared) {
      const size = snapshot[oldId].size
      const bucket = bySize.get(size) ?? { added: [], gone: [] }
      bucket.gone.push(oldId)
      bySize.set(size, bucket)
    }
    for (const { added: addedBucket, gone: goneBucket } of bySize.values()) {
      for (const addedVideo of addedBucket) {
        const addedDir = directoryOf(addedVideo.path)
        const crossFolderAllowed = !snapshotDirs.has(addedDir)
        for (const oldId of goneBucket) {
          const entry = snapshot[oldId]
          const sameFolder = directoryOf(entry.path) === addedDir
          if (!sameFolder && !crossFolderAllowed) {
            // Same-size file in a folder that already existed: refuse, but keep
            // it for the refresh report so the user can recover by hand.
            const previous = refusedCrossFolder.get(addedVideo.id)
            if (!previous || norm(entry.name) === norm(addedVideo.name)) {
              refusedCrossFolder.set(addedVideo.id, { oldPath: entry.path })
            }
            continue
          }
          const nameA = norm(entry.name)
          const nameB = norm(addedVideo.name)
          const sameName = nameA === nameB
          // Equal names are exact matches with no DP at all; anything else
          // can bail out inside nameSimilarity once the 0.5 gate is hopeless.
          const similarity = sameName ? 1 : nameSimilarity(nameA, nameB, 0.5)
          if (!sameName && similarity < 0.5) continue
          let score = sameName ? 2 : similarity
          const oldDuration = data.videoMeta[oldId]?.duration
          const newDuration = data.videoMeta[addedVideo.id]?.duration
          if (oldDuration && newDuration && Math.abs(oldDuration - newDuration) < 2) score += 1
          const list = candidates.get(addedVideo.id) ?? []
          list.push({ oldId, score, sameName, sameFolder })
          candidates.set(addedVideo.id, list)
        }
      }
    }
    // A rename can land beyond any name similarity (clip01.mp4 → 最终版.mp4):
    // the loop above then finds no candidate and every label, rating, progress
    // and face record is lost. When a folder lost exactly one file and gained
    // exactly one of the same size and extension, that pairing is unique — pair
    // them. Two same-size renames in one folder stay ambiguous and are left for
    // manual recovery, exactly like the name-based ties above.
    const matchedOldIds = new Set<string>()
    for (const list of candidates.values()) for (const candidate of list) matchedOldIds.add(candidate.oldId)
    const folderKey = (filePath: string, size: number, name: string) => `${process.platform === 'win32' ? path.dirname(filePath).toLowerCase() : path.dirname(filePath)}|${size}|${path.extname(name).toLowerCase()}`
    const addedGroups = new Map<string, RawVideoEntry[]>()
    for (const addedVideo of added) {
      if (candidates.has(addedVideo.id)) continue
      const key = folderKey(addedVideo.path, addedVideo.size, addedVideo.name)
      addedGroups.set(key, [...(addedGroups.get(key) ?? []), addedVideo])
    }
    const vanishedGroups = new Map<string, string[]>()
    for (const oldId of disappeared) {
      if (matchedOldIds.has(oldId)) continue
      const entry = snapshot[oldId]
      const key = folderKey(entry.path, entry.size, entry.name)
      vanishedGroups.set(key, [...(vanishedGroups.get(key) ?? []), oldId])
    }
    for (const [key, group] of addedGroups) {
      const oldIds = vanishedGroups.get(key)
      if (group.length !== 1 || oldIds?.length !== 1) continue
      candidates.set(group[0].id, [{ oldId: oldIds[0], score: 0.9, sameName: false, sameFolder: true }])
    }
    const claimed = new Set<string>()
    const migratedNewIds = new Set<string>()
    for (const [newId, list] of candidates) {
      // Same-folder matches win outright: an identical name in the same folder
      // is a rename, while a cross-folder match can only ever be a guess.
      list.sort((a, b) => (Number(b.sameFolder) - Number(a.sameFolder)) || b.score - a.score)
      const best = list[0]
      // A tie means two vanished files could equally be this one; stay hands-off.
      if (list.length > 1 && list[1].sameFolder === best.sameFolder && list[1].score === best.score) continue
      if (claimed.has(best.oldId)) continue
      claimed.add(best.oldId)
      migrateVideoData(data, best.oldId, newId)
      migratedNewIds.add(newId)
      migrations.push({ videoId: newId, oldId: best.oldId, name: current.find(v => v.id === newId)?.name ?? '' })
    }
    // Files that gained no identity at all, but had a refused cross-folder
    // candidate: surface them so the refresh report can say "data kept on the
    // old path; recover manually".
    for (const [newId, refused] of refusedCrossFolder) {
      if (migratedNewIds.has(newId) || rejections.length >= REJECTION_REPORT_MAX) continue
      const row = current.find(v => v.id === newId)
      rejections.push({ path: row?.path ?? '', name: row?.name ?? '', oldPath: refused.oldPath })
    }
  }

  // Rebuild from the fresh scan; ids, paths and sizes may all have changed.
  // mtimes are intentionally excluded so touching files never rewrites the snapshot.
  const nextSnapshot: LibrarySnapshot = {}
  for (const video of current) {
    nextSnapshot[video.id] = { path: video.path, name: video.name, size: video.size }
  }
  if (offlinePrefixes.length) {
    for (const [id, entry] of Object.entries(snapshot)) {
      if (nextSnapshot[id]) continue
      if (offlinePrefixes.some(prefix => entry.path.startsWith(prefix))) nextSnapshot[id] = entry
    }
  }
  if (JSON.stringify(nextSnapshot) !== JSON.stringify(snapshot)) {
    saveLibrarySnapshot(nextSnapshot)
  }
  // A rebuild that saw every folder readable pays off the global invalidation
  // a batch op triggered before this scan: cold-start snapshots are allowed
  // again. A partial scan (offline roots) keeps them off until a complete one.
  if (offlinePrefixes.length === 0) restoreScanSnapshots()
  return { migrations, rejections }
}

export function pruneLibrarySnapshot(scanPath: string) {
  const snapshot = loadLibrarySnapshot()
  const prefix = scanPath.endsWith(path.sep) ? scanPath : scanPath + path.sep
  const pruned = Object.fromEntries(
    Object.entries(snapshot).filter(([, entry]) => !entry.path.startsWith(prefix)),
  )
  if (Object.keys(pruned).length !== Object.keys(snapshot).length) {
    saveLibrarySnapshot(pruned)
  }
}


