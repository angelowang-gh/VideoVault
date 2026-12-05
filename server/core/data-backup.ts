import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import { DATA_DIR, DB_FILE, ensureDataDir } from './paths'
import { journalFilePath } from './job-journal'
import { encryptBackupFile, encryptedOutputPath, ENCRYPTED_BACKUP_NAME_RE, isValidPassphrase } from './backup-crypto'
import { runBackupHook } from './backup-hook'
// The live handle and the census/settings helpers stay owned by data.ts; they
// are read here at call time (live bindings), never during module evaluation.
import { db, collectCacheStats, getSettingValue, persistSettingScalar } from './data'

// Automatic snapshots, retention, encrypted twins, the configurable output
// directory and the startup artifact sweep — moved unchanged from data.ts.
const DB_BACKUP_KEEP = 3
const DB_BACKUP_WEEKLY_TIER_MS = 7 * 24 * 60 * 60 * 1000
const DB_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const DB_BACKUP_CHECK_INTERVAL_MS = 10 * 60 * 1000

// Operators can widen or shrink the rolling window without a UI round-trip.
// Out-of-range values fall back to the default instead of silently keeping one
// backup forever.
function backupKeepCount(): number {
  const raw = Number(process.env.VIDEOVAULT_BACKUP_KEEP)
  return Number.isInteger(raw) && raw >= 1 && raw <= 30 ? raw : DB_BACKUP_KEEP
}

let lastBackupCheckAt = 0

// Backups copy the database file after a checkpoint so the snapshot is always
// self-contained; WAL recovery data never matters for a backup.
// The manifest sits beside the database backup and records what derived-cache
// directories existed when the backup was taken, so a restored backup can be
// compared against the surviving caches ("rebuild" covers what went missing).
// Scope: a backup is the database file plus that census manifest — thumbnails,
// faces, remuxed media, the HLS cache and the model files live outside it and
// are treated as rebuildable. A disaster-recovery copy of a whole installation
// still means mirroring the entire data/ directory externally.
// Wall-clock timestamps of the last published backup and of its quick_check
// verification. A published backup was verified before it was renamed into
// place, so in this process the two are the same moment; they stay two
// values because "when was it written" and "when was it last proven to
// open" are different questions for a monitor.
let lastBackupAt = 0
let lastBackupVerifiedAt = 0

// A database file may only replace the live one after it has been proven to
// open and pass quick_check. Anything less can publish a truncated copy that
// looks perfectly installed to an existsSync check.
export function verifyDatabaseFile(filePath: string, options: { discardSidecars?: boolean } = {}): void {
  const { discardSidecars = true } = options
  const probe = new Database(filePath, { readonly: true })
  try {
    const check = probe.pragma('quick_check', { simple: true })
    if (check !== 'ok') throw new Error(`integrity check failed: ${String(check)}`)
  } finally {
    probe.close()
    // A read-only connection cannot unlink its -wal/-shm sidecars on close;
    // a verified staging file must stay exactly one self-contained file. The
    // live database is the exception: its -wal may still hold committed rows.
    if (discardSidecars) {
      try { fs.unlinkSync(`${filePath}-wal`) } catch { /* not created */ }
      try { fs.unlinkSync(`${filePath}-shm`) } catch { /* not created */ }
    }
  }
}

export function backupDatabaseHandle(handle: Database.Database): string | null {
  if (!fs.existsSync(DB_FILE)) return null
  ensureDataDir()
  // The output directory is the operator's choice (another drive, a UNC
  // share); it degrades to data/ when unusable, see resolveDbBackupDir.
  const backupDir = ensureBackupOutputDir()
  handle.pragma('wal_checkpoint(TRUNCATE)')
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  let backupPath = path.join(backupDir, `${path.basename(DB_FILE)}.bak-${stamp}`)
  // Same-second collision (a forced second backup): disambiguate with a
  // millisecond suffix instead of overwriting a backup that may itself be the
  // newest recoverable copy. backupStampMs ignores the suffix.
  if (fs.existsSync(backupPath)) backupPath += `-${String(Date.now() % 1000).padStart(3, '0')}`
  // Copy under a unique staging name, fsync it, verify it opens and passes
  // quick_check, then rename into place. Nothing may overwrite an existing
  // backup non-atomically: renameSync can fail even with a fresh destination
  // name (Windows EPERM/EBUSY from antivirus or an open handle), and the
  // copy-overwrite fallback this used to fall back to could truncate the one
  // file known to be good. A failed publish abandons this attempt — the next
  // persist-triggered snapshot retries with a fresh stamp.
  const stagedPath = `${backupPath}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.copyFileSync(DB_FILE, stagedPath)
    const fd = fs.openSync(stagedPath, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    // The copy carries no -wal sidecar of its own (the checkpoint above
    // emptied it), so the probe opens the file exactly as a future restore
    // would.
    verifyDatabaseFile(stagedPath)
    fs.renameSync(stagedPath, backupPath)
    lastBackupAt = Date.now()
    lastBackupVerifiedAt = lastBackupAt
  } catch (err) {
    console.error('[backup] backup aborted, existing backups untouched:',
      err instanceof Error ? err.message : err)
    try { fs.unlinkSync(stagedPath) } catch { /* best effort */ }
    return null
  }
  try {
    const manifest = { createdAt: Date.now(), caches: collectCacheStats() }
    fs.writeFileSync(`${backupPath}.manifest.json`, JSON.stringify(manifest, null, 2))
  } catch (err) {
    // A missing manifest must not fail the backup itself.
    console.error('[backup] manifest write failed:', err)
  }
  copyJobJournalSidecar(backupPath)
  pruneDbBackups()
  // Offsite copy / model backup, if the operator configured one. Runs after the
  // snapshot is durable and pruned, so the hook sees exactly what recovery does.
  runBackupHook(backupPath, process.env, message => console.error(`[backup] ${message}`))
  return backupPath
}

// Interrupted-job state lives outside the database, so a disaster recovery that
// only restores the .db loses "this copy was half-finished" and the startup
// resume has nothing to replay. The sidecar travels with the snapshot; a
// backup taken while no job was running simply removes a stale sidecar.
function copyJobJournalSidecar(backupPath: string): void {
  const sidecar = `${backupPath}.job-journal.json`
  try {
    if (fs.existsSync(journalFilePath())) fs.copyFileSync(journalFilePath(), sidecar)
    else fs.rmSync(sidecar, { force: true })
  } catch (err) {
    console.error('[backup] job journal sidecar write failed:', err)
  }
}

export function restoreJobJournalSidecar(backupPath: string): void {
  const sidecar = `${backupPath}.job-journal.json`
  try {
    if (fs.existsSync(sidecar)) fs.copyFileSync(sidecar, journalFilePath())
    // A backup without a journal means nothing was interrupted at snapshot
    // time; the live journal now describes work against the replaced library.
    else fs.rmSync(journalFilePath(), { force: true })
  } catch (err) {
    console.error('[data] job journal could not be restored:', err)
  }
}

export function backupDatabaseFile(): string | null {
  return backupDatabaseHandle(db)
}

// The automatic snapshot runs on a schedule nobody asked for, so it must not
// occupy the event loop while it copies a multi-hundred-megabyte database.
// Same sequence and safety invariants as the synchronous version, but the copy,
// fsync and publish are asynchronous. The checkpoint stays synchronous (the
// periodic PASSIVE checkpoint keeps its WAL small), and quick_check reads only
// the staged file — tens of milliseconds on a home-size database instead of the
// whole pipeline stalling a user request.
let autoBackupInFlight = false
async function backupDatabaseFileAsync(): Promise<string | null> {
  if (autoBackupInFlight) return null
  if (!fs.existsSync(DB_FILE)) return null
  autoBackupInFlight = true
  try {
    ensureDataDir()
    // Same output-directory resolution as the synchronous writer above.
    const backupDir = ensureBackupOutputDir()
    db.pragma('wal_checkpoint(TRUNCATE)')
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    let backupPath = path.join(backupDir, `${path.basename(DB_FILE)}.bak-${stamp}`)
    if (fs.existsSync(backupPath)) backupPath += `-${String(Date.now() % 1000).padStart(3, '0')}`
    const stagedPath = `${backupPath}.tmp-${process.pid}-${Date.now().toString(36)}`
    try {
      await fs.promises.copyFile(DB_FILE, stagedPath)
      const handle = await fs.promises.open(stagedPath, 'r+')
      try { await handle.sync() } finally { await handle.close() }
      verifyDatabaseFile(stagedPath)
      await fs.promises.rename(stagedPath, backupPath)
      lastBackupAt = Date.now()
      lastBackupVerifiedAt = lastBackupAt
    } catch (err) {
      console.error('[backup] backup aborted, existing backups untouched:',
        err instanceof Error ? err.message : err)
      try { await fs.promises.unlink(stagedPath) } catch { /* best effort */ }
      return null
    }
    try {
      const manifest = { createdAt: Date.now(), caches: collectCacheStats() }
      await fs.promises.writeFile(`${backupPath}.manifest.json`, JSON.stringify(manifest, null, 2))
    } catch (err) {
      console.error('[backup] manifest write failed:', err)
    }
    copyJobJournalSidecar(backupPath)
    pruneDbBackups()
    maybeEncryptAutomaticBackup(backupPath)
    runBackupHook(backupPath, process.env, message => console.error(`[backup] ${message}`))
    return backupPath
  } finally {
    autoBackupInFlight = false
  }
}

// Observability for "is my insurance current": the times are wall-clock
// timestamps of the last published backup and of its quick_check verification.
// 0 only when no backup exists at all — see backfillBackupHealthFromDisk.
// /api/health and /api/metrics surface them so an operator can notice a backup
// pipeline that silently stopped.
export function getBackupHealth(): { lastBackupAt: number; lastBackupVerifiedAt: number } {
  return { lastBackupAt, lastBackupVerifiedAt }
}

// The two timestamps used to live only in this process's memory, so every
// restart reported "never backed up" until the next snapshot: a false alarm
// for a monitor, and a real stall hidden behind it for a day. The newest
// backup file answers instead — its name carries the time it was published,
// and nothing is published without passing quick_check first. A value this
// process already holds is never lowered; a legacy JSON backup has no stamp
// to read and is skipped.
export function backfillBackupHealthFromDisk(): void {
  let newest = 0
  for (const name of listDbBackups()) newest = Math.max(newest, backupStampMs(name))
  if (newest <= 0) return
  lastBackupAt = Math.max(lastBackupAt, newest)
  lastBackupVerifiedAt = Math.max(lastBackupVerifiedAt, newest)
}

// Startup sweep for files a hard kill leaves behind. Staging copies and staged
// restores only matter while their operation is in flight (older than a day,
// nobody is mid-copy); .pre-restore and .corrupt asides are deliberate salvage
// evidence and get a longer grace before the space is reclaimed. None of these
// names match the list/restore/prune filters, so leftovers are otherwise
// invisible clutter next to the live backups forever.
const BACKUP_ARTIFACT_SWEEPS: Array<[RegExp, number]> = [
  [/^videovault\.db\.bak-.*\.tmp/, 24 * 60 * 60 * 1000],
  [/\.staged-restore$/, 24 * 60 * 60 * 1000],
  [/^videovault\.db(?:-wal|-shm)?\.installing-\d{4}-/, 24 * 60 * 60 * 1000],
  [/^videovault\.db(?:-wal|-shm)?\.pre-restore-\d{4}-/, 7 * 24 * 60 * 60 * 1000],
  [/^videovault\.db(?:-wal|-shm)?\.corrupt-\d{4}-/, 14 * 24 * 60 * 60 * 1000],
]

// A restore renames the live database aside, copies the staged bytes into
// place and only then reopens. A hard kill (taskkill /F, power loss) between
// those steps leaves DB_FILE absent while the real data sits in the
// `.pre-restore-*` asides — and the normal startup path would seed an empty
// database, looking exactly like total data loss. This runs BEFORE the artifact
// sweep so a fresh aside is never mistaken for old clutter.
export function recoverInterruptedDatabaseRestore(): string | null {
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(DATA_DIR, { withFileTypes: true })
  } catch {
    return null
  }
  const base = path.basename(DB_FILE)
  const STAMP = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

  // Groups of <db>.pre-restore-<stamp> plus its -wal/-shm siblings.
  const groups = new Map<string, Array<{ suffix: '' | '-wal' | '-shm'; name: string }>>()
  let newestStaged: { name: string; mtimeMs: number } | null = null
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (entry.name.startsWith(`${base}.bak-`) && entry.name.endsWith('.staged-restore')) {
      try {
        const mtimeMs = fs.statSync(path.join(DATA_DIR, entry.name)).mtimeMs
        if (!newestStaged || mtimeMs > newestStaged.mtimeMs) newestStaged = { name: entry.name, mtimeMs }
      } catch { /* vanished */ }
      continue
    }
    for (const suffix of ['', '-wal', '-shm'] as const) {
      const prefix = `${base}${suffix}.pre-restore-`
      if (!entry.name.startsWith(prefix)) continue
      const stamp = entry.name.slice(prefix.length)
      if (!STAMP.test(stamp)) continue
      const files = groups.get(stamp) ?? []
      files.push({ suffix, name: entry.name })
      groups.set(stamp, files)
      break
    }
  }

  // A healthy database beside leftover asides is the normal post-restore state,
  // so only a restore's own artifacts are worth a second look.
  if (fs.existsSync(DB_FILE)) {
    if (groups.size === 0 && !newestStaged) return null
    // Older builds copied the staged bytes straight onto DB_FILE, so a kill
    // mid-copy left a truncated file that existsSync reports as a finished
    // install while the complete bytes sit in the aside. Verify before trusting
    // it; the rejected file is kept as .corrupt-* rather than deleted.
    try {
      verifyDatabaseFile(DB_FILE, { discardSidecars: false })
      return null
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // A lock held by another process is not corruption; leave the file for
      // openAndLoadDatabase to judge instead of replacing it with an old aside.
      if (/busy|locked/i.test(message)) return null
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
      for (const suffix of ['', '-wal', '-shm'] as const) {
        try { fs.renameSync(DB_FILE + suffix, `${DB_FILE}${suffix}.corrupt-${stamp}`) } catch { /* absent */ }
      }
      console.error(`[data] the live database failed its integrity check — kept as .corrupt-${stamp},`
        + ' recovering from the restore artifacts:', message)
    }
  }

  // The newest aside group is the interrupted restore's previous state.
  const newestGroup = [...groups.entries()]
    .filter(([, files]) => files.some(file => file.suffix === ''))
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))[0]
  if (newestGroup) {
    const [stamp, files] = newestGroup
    for (const file of files) {
      try {
        fs.renameSync(path.join(DATA_DIR, file.name), DB_FILE + file.suffix)
      } catch (err) {
        console.error(`[data] could not recover ${file.name}:`, err instanceof Error ? err.message : err)
      }
    }
    if (fs.existsSync(DB_FILE)) {
      console.error(`[data] a database restore was interrupted — put the previous database back (${stamp})`)
      return stamp
    }
  }

  // No aside: the restore died after removing the live files but before (or
  // while) installing the staged bytes. The staged copy is the same bytes the
  // restore was about to publish, so verify it and rename it into place.
  if (newestStaged) {
    const stagedFull = path.join(DATA_DIR, newestStaged.name)
    try {
      verifyDatabaseFile(stagedFull)
      fs.renameSync(stagedFull, DB_FILE)
      console.error(`[data] a database restore was interrupted — completed it from ${newestStaged.name}`)
      return newestStaged.name
    } catch (err) {
      console.error('[data] could not finish an interrupted restore from the staged copy:',
        err instanceof Error ? err.message : err)
    }
  }
  return null
}

export function cleanupStaleBackupArtifacts(): void {
  const now = Date.now()
  // Staging copies land next to their backup, so both the default data/
  // directory and the configured output directory need the sweep.
  const configured = resolveDbBackupDir()
  const dirs = configured === DATA_DIR ? [DATA_DIR] : [DATA_DIR, configured]
  for (const dir of dirs) {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch { /* the directory is about to be created anyway */ }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ageLimit = BACKUP_ARTIFACT_SWEEPS.find(([pattern]) => pattern.test(entry.name))?.[1]
      if (ageLimit === undefined) continue
      const fullPath = path.join(dir, entry.name)
      try {
        if (now - fs.statSync(fullPath).mtimeMs < ageLimit) continue
        fs.unlinkSync(fullPath)
        console.log(`[data] removed stale backup artifact ${entry.name}`)
      } catch { /* best effort — the next startup retries */ }
    }
  }
}

export function backupStampMs(name: string): number {
  const match = /^videovault\.db\.bak-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})/.exec(name)
  if (!match) return 0
  const [, y, mo, d, h, mi, s] = match.map(Number)
  // The stamp is written with toISOString(), i.e. UTC. Parsing its fields as
  // local time shifted every timestamp by the machine's offset (8 hours in
  // UTC+8): the settings list showed the wrong creation time and the 7-day
  // retention tier aged a backup up to a day early. Date.UTC is offset-blind.
  // A same-second backup carries a millisecond suffix, which is ignored here.
  return Date.UTC(y, mo - 1, d, h, mi, s)
}

// Retention: the newest DB_BACKUP_KEEP dailies always stay, plus the newest
// backup at least a week old as the weekly tier — damage discovered days
// later (a bad import, an accidental bulk edit) still has an older copy to
// restore from. Everything older goes, manifest included.
function pruneDbBackups(): void {
  // Ascending by name = ascending by time; each backup deletes in the
  // directory it actually lives in (the configured output dir or legacy data/).
  const backups = listDbBackupLocations()
  const now = Date.now()
  const keepCount = backupKeepCount()
  const keep = new Set<string>()
  let weeklyKept = false
  for (let i = backups.length - 1; i >= 0; i--) {
    const { name, dir } = backups[i]
    if (keep.size < keepCount) { keep.add(name); continue }
    if (!weeklyKept && now - backupStampMs(name) >= DB_BACKUP_WEEKLY_TIER_MS) {
      keep.add(name)
      weeklyKept = true
      continue
    }
    try { fs.unlinkSync(path.join(dir, name)) } catch { /* already gone */ }
    try { fs.unlinkSync(path.join(dir, `${name}.manifest.json`)) } catch { /* already gone */ }
    try { fs.unlinkSync(path.join(dir, `${name}.job-journal.json`)) } catch { /* already gone */ }
  }
}

// Automatic encrypted twins are opt-in (VIDEOVAULT_BACKUP_ENCRYPT=1 plus a
// passphrase in the environment). The plaintext snapshot stays in place so an
// unattended restore keeps working; the twin is for carrying off-site, and it
// rolls over with the same retention count instead of accumulating forever.
function pruneEncryptedBackups(dir: string): void {
  try {
    const names = fs.readdirSync(dir).filter(name => ENCRYPTED_BACKUP_NAME_RE.test(name)).sort()
    const excess = names.length - backupKeepCount()
    for (const name of names.slice(0, Math.max(0, excess))) {
      try { fs.unlinkSync(path.join(dir, name)) } catch { /* already gone */ }
    }
  } catch { /* unreadable directory: the plaintext snapshot still succeeded */ }
}

function maybeEncryptAutomaticBackup(backupPath: string): void {
  if (process.env.VIDEOVAULT_BACKUP_ENCRYPT !== '1') return
  const passphrase = process.env.VIDEOVAULT_BACKUP_PASSPHRASE
  if (!isValidPassphrase(passphrase)) {
    console.error('[backup] VIDEOVAULT_BACKUP_ENCRYPT is on but the passphrase is missing or too short; the snapshot stays plaintext')
    return
  }
  try {
    encryptBackupFile(backupPath, encryptedOutputPath(backupPath), passphrase)
    pruneEncryptedBackups(path.dirname(backupPath))
  } catch (err) {
    console.error('[backup] automatic encryption failed:', err instanceof Error ? err.message : err)
  }
}

// Every persist* helper asks for a chance at the daily snapshot; the ask is a
// cheap throttled check, the work never blocks the triggering request. Two
// reasons the old arrangement was wrong: only a handful of metadata writers
// called it, so a library that was mostly *watched* (progress reports every
// few seconds) could grow its WAL for days between snapshots; and the whole
// checkpoint + copy pipeline ran synchronously inside whichever request
// tripped the gate, stalling the event loop for hundreds of milliseconds.
let backupScheduled = false

let pendingAutoBackup: Promise<string | null> | null = null
export function maybeAutoBackupDatabase(force = false): void {
  if (backupScheduled) return
  if (!force && Date.now() - lastBackupCheckAt < DB_BACKUP_CHECK_INTERVAL_MS) return
  backupScheduled = true
  // Runs after the current request has been answered: a checkpoint blocks the
  // main thread regardless of caller, so it must at least not delay a response.
  setImmediate(() => {
    backupScheduled = false
    lastBackupCheckAt = Date.now()
    const backups = listDbBackups()
    if (backups.length && Date.now() - backupStampMs(backups[backups.length - 1]) < DB_BACKUP_INTERVAL_MS) return
    // Asynchronous from here on: the checkpoint/copy/fsync/quick_check pipeline
    // used to block the request that happened to trip this gate.
    pendingAutoBackup = backupDatabaseFileAsync()
    void pendingAutoBackup.catch(err => {
      console.error('[data] auto-backup failed:', err)
    })
  })
}

// The listener calls this hourly. Unlike the write-triggered gate it bypasses
// the 10-minute throttle: otherwise the first write after boot would consume
// the slot and the idle check would never run. The 24h interval still decides
// whether a snapshot is actually written.
export function checkScheduledBackup(): void {
  maybeAutoBackupDatabase(true)
}

const DB_BACKUP_NAME_RE = /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d{3})?$/
const LEGACY_BACKUP_NAME_RE = /^app-data\.json\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

// --- Configurable backup output directory ---
// By default backups live beside the live database in data/. A backup on the
// same disk as the library is not insurance against that disk dying, so the
// operator can point the backup writer at another drive (or a UNC share). The
// setting lives in the settings table, but boot-time disaster recovery runs
// before any table is readable — a corrupt database is exactly the moment the
// backup directory is needed most — so the value is mirrored to a one-line
// sidecar file that costs nothing to keep current and needs no database.
const BACKUP_DIR_SIDECAR = path.join(DATA_DIR, 'backup-dir.txt')

function readSidecarBackupDir(): string | null {
  try {
    const raw = fs.readFileSync(BACKUP_DIR_SIDECAR, 'utf8').trim()
    return raw || null
  } catch { return null }
}

function writeSidecarBackupDir(dir: string | null): void {
  try {
    if (dir === null) {
      fs.rmSync(BACKUP_DIR_SIDECAR, { force: true })
      return
    }
    const staged = `${BACKUP_DIR_SIDECAR}.tmp-${process.pid}`
    fs.writeFileSync(staged, `${dir}\n`, 'utf8')
    fs.renameSync(staged, BACKUP_DIR_SIDECAR)
  } catch (err) {
    console.error('[backup] backup-dir sidecar write failed:', err instanceof Error ? err.message : err)
  }
}

export function setDbBackupDir(dir: string | null): string {
  const resolved = dir === null ? null : path.resolve(dir)
  persistSettingScalar('dbBackupDir', resolved)
  writeSidecarBackupDir(resolved)
  return resolveDbBackupDir()
}

// The directory new backups are written to. A configured directory is
// validated on every use: a vanished drive or a removed share must degrade to
// the default location (with a loud note) instead of failing every daily
// snapshot silently.
export function resolveDbBackupDir(): string {
  let configured: string | null = null
  try {
    const value = getSettingValue<string | null>('dbBackupDir', null)
    if (typeof value === 'string' && value.trim()) configured = value
  } catch { /* no database yet — the sidecar below answers */ }
  if (configured === null) configured = readSidecarBackupDir()
  if (!configured) return DATA_DIR
  if (path.resolve(configured) === path.resolve(DATA_DIR)) return DATA_DIR
  try {
    fs.mkdirSync(configured, { recursive: true })
    fs.accessSync(configured, fs.constants.W_OK)
    return configured
  } catch (err) {
    console.error(`[backup] configured backup directory is unusable (${err instanceof Error ? err.message : err}) — falling back to ${DATA_DIR}`)
    return DATA_DIR
  }
}

// Resolve a backup NAME to its file: the configured directory wins, the legacy
// data/ location answers for backups written before the setting existed (and
// for recovery while the configured drive is offline).
export function resolveDbBackupPath(name: string): string | null {
  if (!DB_BACKUP_NAME_RE.test(name) && !LEGACY_BACKUP_NAME_RE.test(name)) return null
  const configured = resolveDbBackupDir()
  const dirs = configured === DATA_DIR ? [DATA_DIR] : [configured, DATA_DIR]
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* not here */ }
  }
  return null
}

interface DbBackupLocation { name: string; dir: string }

export function listDbBackupLocations(): DbBackupLocation[] {
  const configured = resolveDbBackupDir()
  const dirs = configured === DATA_DIR ? [DATA_DIR] : [configured, DATA_DIR]
  const byName = new Map<string, string>()
  for (const dir of dirs) {
    let entries: string[] = []
    try { entries = fs.readdirSync(dir) } catch { /* missing directory */ }
    for (const name of entries) {
      if (!DB_BACKUP_NAME_RE.test(name) && !LEGACY_BACKUP_NAME_RE.test(name)) continue
      // The configured directory wins for a name that exists in both.
      if (!byName.has(name)) byName.set(name, dir)
    }
  }
  return [...byName.entries()]
    .map(([name, dir]) => ({ name, dir }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function ensureBackupOutputDir(): string {
  const dir = resolveDbBackupDir()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function listDbBackups(): string[] {
  return listDbBackupLocations().map(location => location.name)
}

export function listLegacyBackups(): string[] {
  if (!fs.existsSync(DATA_DIR)) return []
  return fs.readdirSync(DATA_DIR).filter(name => LEGACY_BACKUP_NAME_RE.test(name)).sort()
}

export function resetBackupCheckGate(): void { lastBackupCheckAt = 0 }

// Tests and shutdown sequences need to observe the asynchronous snapshot the
// gate just launched; production callers never wait for it.
export async function waitForPendingAutoBackup(): Promise<void> {
  // The gate launches its snapshot from a setImmediate callback, so a caller
  // that has just observed the write may still arrive before that callback.
  await new Promise<void>(resolve => setImmediate(resolve))
  while (pendingAutoBackup) {
    const current = pendingAutoBackup
    await current.then(() => undefined, () => undefined)
    if (pendingAutoBackup === current) { pendingAutoBackup = null; return }
  }
}

// data.ts marks the gate after a fresh load / state replacement; the state
// lives here with the scheduler that reads it.
export function markBackupChecked(): void { lastBackupCheckAt = Date.now() }
