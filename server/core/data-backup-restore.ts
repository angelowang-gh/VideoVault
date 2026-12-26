// Restoring a database backup — the swap, its rollback, the background writers
// it suspends — and scrubbing deleted videos out of existing backups, split out
// of data.ts. Backup creation and listing live in data-backup.ts; importers
// keep resolving the exported names from './data'.
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import { DATA_DIR, DB_FILE } from './paths'
import { resetLibraryVersions } from './library-version'
import {
  verifyDatabaseFile, backupDatabaseFile, restoreJobJournalSidecar, listDbBackups, listDbBackupLocations,
  backupStampMs, resolveDbBackupPath,
} from './data-backup'
import { collectCacheStatsFresh } from './data-cache-stats'
import { closeDatabase, openAndLoadDatabase, data, db } from './data-core'
import { deleteVideoMergeHistory } from './data-library-rows'
import { scheduleSearchFtsSync } from './data-search'

// --- Backup list + user-facing restore (the "claims" path) ---
// Backups have been written automatically for a long time; this is the part
// that pays out: list them with their manifests, restore a chosen one against
// the live database, and report which derived caches the backup remembers
// that no longer exist (the rebuild endpoint covers what went missing).

export interface DatabaseBackupEntry {
  name: string
  createdAtMs: number
  sizeBytes: number
  manifest: { createdAt: number; caches: Record<string, { files: number; bytes: number }> } | null
}

export function listDatabaseBackupsDetailed(): DatabaseBackupEntry[] {
  return listDbBackupLocations().map(({ name, dir }) => {
    const entry: DatabaseBackupEntry = { name, createdAtMs: backupStampMs(name), sizeBytes: 0, manifest: null }
    try { entry.sizeBytes = fs.statSync(path.join(dir, name)).size } catch { /* vanished */ }
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, `${name}.manifest.json`), 'utf-8'))
      if (raw && typeof raw === 'object' && raw.caches && typeof raw.caches === 'object') {
        entry.manifest = {
          createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : entry.createdAtMs,
          caches: raw.caches,
        }
        // The manifest was written at backup time from the same clock the UI
        // renders in, so it wins over the (second-resolution) file name.
        if (typeof raw.createdAt === 'number') entry.createdAtMs = raw.createdAt
      }
    } catch { /* manifests are optional; the database copy is what matters */ }
    return entry
  })
}

export interface CacheTierDiff {
  filesAtBackup: number
  bytesAtBackup: number
  filesNow: number
  bytesNow: number
  missingFiles: number
  missingBytes: number
}

export interface DatabaseRestoreResult {
  restoredFrom: string
  safetyBackup: string | null
  counts: Record<string, number>
  // Per cache tier: what the backup's manifest recorded vs what survives now.
  cacheDiff: Record<string, CacheTierDiff>
  // Tiers that lost files since the backup — feed these to cache-rebuild.
  missingTiers: string[]
}

// True from the moment a restore suspends the background writers until the new
// handle is open again. Persist failures in that window must not resync the
// in-memory state from a database that is mid-swap.
export let databaseSwapInProgress = false

// Background writers (face pipeline, metadata backfill) run their own tickers
// and persist through ./data. A restore closes and reopens the handle
// under them: an analysis or probe landing mid-swap writes to a closed handle.
// data.ts cannot import those modules (they import it), so index.ts registers
// their stop/drain/resume pair here at startup. Null in a test harness that
// never starts them, which makes the restore fully synchronous.
export interface BackgroundWriters {
  suspend: () => Promise<void>
  resume: () => void
}
let backgroundWriters: BackgroundWriters | null = null
export function registerBackgroundWriters(writers: BackgroundWriters | null): void {
  backgroundWriters = writers
}

// Put the pre-restore database files back after a failed swap. Only live
// files whose suffix was actually archived are removed first: a file that
// stayed in place (e.g. the main DB when only -wal could be renamed) must
// never be deleted. The main file is then verified present and intact before
// reopening with seeding disabled — an absent/uninitialized file must surface
// as an error instead of a factory-fresh library that masks the real backups.
// Returns a human-readable outcome for the API response.
function rollbackDatabaseSwap(
  movedAside: Array<['' | '-wal' | '-shm', string]>,
  leftovers: string[] = [],
): string {
  try { closeDatabase() } catch { /* already closed */ }
  for (const leftover of leftovers) {
    try { fs.rmSync(leftover, { force: true }) } catch { /* absent */ }
  }
  // Delete ONLY files we successfully archived before renaming their snapshot
  // back. The old code deleted every suffix unconditionally, so a failed main
  // archive (EPERM/EBUSY from an antivirus) left the main DB deleted and the
  // server running on a freshly seeded empty library.
  for (const [suffix] of movedAside) {
    try { fs.rmSync(DB_FILE + suffix, { force: true }) } catch { /* absent */ }
  }
  const renameFailures: string[] = []
  for (const [suffix, archived] of movedAside) {
    try { fs.renameSync(archived, DB_FILE + suffix) } catch (err) {
      renameFailures.push(`${path.basename(archived)}: ${(err as Error).message}`)
    }
  }
  if (!fs.existsSync(DB_FILE)) {
    return renameFailures.length
      ? `could not put back: ${renameFailures.join(', ')}; snapshots left at .pre-restore`
      : 'the previous database file is missing; snapshots left at .pre-restore'
  }
  try {
    verifyDatabaseFile(DB_FILE, { discardSidecars: false })
    openAndLoadDatabase(false)
    return 'the previous database was put back'
  } catch (err) {
    return `the previous database could not be reopened: ${(err as Error).message}; snapshots left at .pre-restore`
  }
}

// Restores a database backup (newest when unnamed) into the live server:
// snapshots the current state first so a wrong choice stays recoverable,
// swaps the files, reloads the in-memory state, then compares the backup's
// manifest census against the surviving caches. Close/reopen mirrors the
// boot-time recovery; Windows refuses to rename open files, so the handle
// must go first.
export function restoreDatabaseBackupSync(name?: string): DatabaseRestoreResult {
  const backups = listDbBackups()
  const target = name ?? backups[backups.length - 1]
  if (!target) throw new Error('No database backup exists to restore from')
  if (!backups.includes(target)) throw new Error(`Unknown backup: ${target}`)
  const sourcePath = resolveDbBackupPath(target)
  if (!sourcePath) throw new Error(`Unknown backup: ${target}`)

  // Stage the target's bytes first: the safety backup below lands in the same
  // directory with the same-second timestamp as the target in the common
  // "restore the newest" case, and would silently overwrite it before the
  // copy happens. The staged copy is immune to that collision.
  const stagedPath = `${sourcePath}.staged-restore`
  fs.copyFileSync(sourcePath, stagedPath)

  // Read the manifest describing the caches at backup time before any file
  // moves, so the comparison is anchored to the restored snapshot.
  let manifestCaches: Record<string, { files: number; bytes: number }> | null = null
  let manifestAt = 0
  try {
    const raw = JSON.parse(fs.readFileSync(`${sourcePath}.manifest.json`, 'utf-8'))
    if (raw && typeof raw === 'object' && raw.caches && typeof raw.caches === 'object') {
      manifestCaches = raw.caches
      manifestAt = typeof raw.createdAt === 'number' ? raw.createdAt : 0
    }
  } catch { /* manifests are optional */ }

  // Safety first: the CURRENT database gets its own backup, so a wrong
  // restore choice is itself recoverable.
  const safetyBackup = backupDatabaseFile()

  closeDatabase()
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const movedAside: Array<['' | '-wal' | '-shm', string]> = []
  let archiveError: string | null = null
  for (const suffix of ['', '-wal', '-shm'] as const) {
    const live = DB_FILE + suffix
    if (!fs.existsSync(live)) continue // genuinely absent, nothing to archive
    const archived = `${live}.pre-restore-${stamp}`
    try {
      fs.renameSync(live, archived)
      movedAside.push([suffix, archived])
    } catch (err) {
      // A sidecar vanishing between existsSync and rename is benign. Any other
      // failure (EPERM/EBUSY — antivirus, indexer, a dropped handle) means a
      // rollback cannot be guaranteed, so stop BEFORE installing anything and
      // reopen the old database instead of proceeding into the destructive swap.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      archiveError = `cannot archive ${path.basename(live)}: ${(err as Error).message}`
      break
    }
  }
  if (archiveError) {
    const note = rollbackDatabaseSwap(movedAside, [stagedPath])
    throw new Error(`restore from ${target} aborted — ${archiveError}; ${note}`)
  }
  const installingPath = `${DB_FILE}.installing-${stamp}`
  try {
    // Publish atomically: copy to a temporary name, fsync, verify, then rename
    // over the live path. Copying straight onto DB_FILE means a kill mid-write
    // leaves a truncated file that later looks installed while the complete
    // bytes sit in the aside; after a rename the path holds either the previous
    // file or the verified one, never a partial copy.
    fs.copyFileSync(stagedPath, installingPath)
    const fd = fs.openSync(installingPath, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    verifyDatabaseFile(installingPath)
    fs.renameSync(installingPath, DB_FILE)
    fs.rmSync(stagedPath, { force: true })
    openAndLoadDatabase()
    // The restored library is not the one the clients were paging through:
    // make every subsequent delta ask answer "reset" so clients reload.
    resetLibraryVersions()
    // The restored file may carry a search index from backup time; reconcile
    // it against the restored rows immediately instead of on the first search.
    scheduleSearchFtsSync()
    restoreJobJournalSidecar(sourcePath)
  } catch (err) {
    // The chosen backup cannot be opened by this build (typically a schema
    // version from a newer release). Put the previous files back and report
    // the real outcome — the helper only deletes files it actually archived
    // and never seeds an empty database on the way back.
    const note = rollbackDatabaseSwap(movedAside, [installingPath, `${installingPath}-wal`, `${installingPath}-shm`, stagedPath])
    throw new Error(`restore from ${target} failed: ${(err as Error).message} — ${note}`, { cause: err })
  }
  console.error(`[data] database restored from backup ${target}${safetyBackup ? ` (previous state saved as ${path.basename(safetyBackup)})` : ''}`)

  const cacheDiff: Record<string, CacheTierDiff> = {}
  const missingTiers: string[] = []
  if (manifestCaches) {
    const now = collectCacheStatsFresh()
    for (const [tier, atBackup] of Object.entries(manifestCaches)) {
      if (!atBackup || typeof atBackup.files !== 'number' || typeof atBackup.bytes !== 'number') continue
      const nowTier = now[tier] ?? { files: 0, bytes: 0 }
      const missingFiles = Math.max(0, atBackup.files - nowTier.files)
      const missingBytes = Math.max(0, atBackup.bytes - nowTier.bytes)
      cacheDiff[tier] = {
        filesAtBackup: atBackup.files,
        bytesAtBackup: atBackup.bytes,
        filesNow: nowTier.files,
        bytesNow: nowTier.bytes,
        missingFiles,
        missingBytes,
      }
      if (missingFiles > 0) missingTiers.push(tier)
    }
  }

  const restored = data
  const counts = {
    tags: restored.tags.length,
    // Scan rows are the library size; videoMeta keys only cover probed videos.
    videos: (db.prepare('SELECT COUNT(*) AS n FROM videos').get() as { n: number }).n,
    faces: Object.keys(restored.faces).length,
    faceClusters: Object.keys(restored.faceClusters).length,
    watchRecords: Object.keys(restored.watchState).length,
    collections: restored.collections.length,
    manifestAt,
  }
  return { restoredFrom: target, safetyBackup: safetyBackup ? path.basename(safetyBackup) : null, counts, cacheDiff, missingTiers }
}

// Public restore: stop the background writers and let their in-flight work
// settle before the handle is swapped, then resume them whatever the outcome.
export async function restoreDatabaseBackup(name?: string): Promise<DatabaseRestoreResult> {
  if (!backgroundWriters) return restoreDatabaseBackupSync(name)
  await backgroundWriters.suspend()
  databaseSwapInProgress = true
  try {
    return restoreDatabaseBackupSync(name)
  } finally {
    databaseSwapInProgress = false
    backgroundWriters.resume()
  }
}

// A permanent delete must not survive in the daily backups either: open each
// backup and drop every row referencing the video. One backup at a time — the
// caller yields to the event loop between files so a large history never blocks
// video streaming for seconds. Best-effort: a backup that cannot be opened is
// skipped and logged.
function scrubOneBackup(name: string, byId: string[]): boolean {
  let backupDb: Database.Database | null = null
  try {
    backupDb = new Database(path.join(DATA_DIR, name))
    // better-sqlite3 only expands a bound array for an `IN (?)` placeholder; a
    // bare `= ?` throws RangeError on more than one value. Build one explicit
    // placeholder per id so a multi-video permanent delete really lands in
    // every backup instead of being swallowed by the catch below.
    const placeholders = byId.map(() => '?').join(', ')
    // Older backups predate later tables (play_events, face_suppressed...).
    // A DELETE against a missing table throws, which rolled the whole
    // transaction back: the video then stayed in every such backup while the
    // UI claimed it was unrecoverable. Scrub only the tables this file has.
    const hasTable = backupDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    // Bind the transaction to a local before running it, like persistTags():
    // calling backupDb.transaction(fn)(...) as one expression leaves the body
    // with no reachable bindings for the placeholders under the test
    // harness, and the deletes would silently never run.
    const scrubBackup = backupDb.transaction(() => {
      if (hasTable.get('face_merge_history')) {
        deleteVideoMergeHistory(backupDb!, byId)
      }
      for (const table of ['video_meta', 'video_tags', 'watch_state', 'face_processed', 'face_suppressed', 'library_snapshot', 'play_events', 'faces', 'collection_items', 'profile_video_meta']) {
        if (!hasTable.get(table)) continue
        backupDb!.prepare(`DELETE FROM ${table} WHERE video_id IN (${placeholders})`).run(...byId)
      }
    })
    scrubBackup()
    return true
  } catch (err) {
    console.error('[backup scrub]', name, err instanceof Error ? err.message : err)
    return false
  } finally {
    // Windows refuses to rename or delete a file whose handle is still open;
    // a leaked handle here would also wedge pruneDbBackups and let data/
    // grow without bound.
    try { backupDb?.close() } catch { /* already closed */ }
  }
}

export function scrubVideoFromBackups(videoIds: string[]): number {
  if (!videoIds.length) return 0
  const byId = [...new Set(videoIds)]
  let scrubbed = 0
  for (const name of listDbBackups()) if (scrubOneBackup(name, byId)) scrubbed++
  return scrubbed
}

// Serial background scrub: the destructive request only enqueues the ids and
// reports how many backups will be touched, while the worker walks them one at
// a time on setImmediate so streaming requests interleave instead of stalling.
let backgroundScrubEnabled = false
export function enableBackgroundBackupScrub(): void { backgroundScrubEnabled = true }
const pendingScrubs: string[][] = []
let scrubPumpRunning = false
const scrubStatus = { running: false, queued: 0, scrubbed: 0, lastError: null as string | null }
export function getBackupScrubStatus(): { running: boolean; queued: number; scrubbed: number; lastError: string | null } {
  return { ...scrubStatus }
}

function pumpBackupScrub(): void {
  if (scrubPumpRunning || pendingScrubs.length === 0) return
  scrubPumpRunning = true
  scrubStatus.running = true
  void (async () => {
    while (pendingScrubs.length) {
      const ids = pendingScrubs.shift()!
      scrubStatus.queued = pendingScrubs.length
      const byId = [...new Set(ids)]
      try {
        for (const name of listDbBackups()) {
          // One backup per tick: a several-hundred-MB history must not hold the
          // event loop for the whole batch.
          await new Promise<void>(resolve => setImmediate(resolve))
          if (scrubOneBackup(name, byId)) scrubStatus.scrubbed++
        }
      } catch (err) {
        scrubStatus.lastError = err instanceof Error ? err.message : String(err)
      }
    }
  })().finally(() => {
    scrubPumpRunning = false
    scrubStatus.running = false
  })
}

// Returns the number of backups that will be scrubbed. The VM test harness
// never enables the background worker, so tests keep the synchronous,
// immediately-verifiable behavior; the real listener queues instead.
export function queueBackupScrub(videoIds: string[]): number {
  if (!videoIds.length) return 0
  if (!backgroundScrubEnabled) return scrubVideoFromBackups(videoIds)
  const count = listDbBackups().length
  pendingScrubs.push([...videoIds])
  scrubStatus.queued = pendingScrubs.length
  pumpBackupScrub()
  return count
}
