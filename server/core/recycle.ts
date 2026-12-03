import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { DATA_DIR, toExternalPath } from './paths'
import { logInfo, logWarn } from './logger'
import {
  type BinNameSnapshot, type BinQuery, type BinRecord,
  binFolders, binRootFor, driveRootOf, findRecord, findRecordsForPath, hasLiveContent,
  matchKind, matchRecords, measureUsedBytes, readBinRecords, readRecord, recordsSince, snapshotBinNames,
} from './windows-bin'

// `platform` and `trashRoot` are injectable so the non-Windows branch can be
// exercised on any host (and so a future portable/Docker build can point the
// app-owned trash somewhere else). Production callers pass nothing.
export interface RecycleOptions {
  platform?: NodeJS.Platform
  trashRoot?: string
}

interface ResolvedOptions {
  platform: NodeJS.Platform
  trashRoot: string
}

function resolveOptions(options: RecycleOptions = {}): ResolvedOptions {
  return {
    platform: options.platform ?? process.platform,
    trashRoot: options.trashRoot ?? path.join(DATA_DIR, 'trash'),
  }
}

// --- App-owned trash (macOS / Linux) ---
// Windows has a real per-volume recycle bin, but macOS and Linux do not expose
// one portably (osascript is unreliable from a background server, gio is not
// installed everywhere). Instead the app moves deleted files into its own trash
// directory and keeps an index beside them, so restore and permanent delete
// work the same way they do on Windows — without shelling out to a desktop
// session.

export interface AppTrashEntry {
  id: string
  storedName: string
  originalPath: string
  name: string
  size: number
  deletedAt: number
}

const APP_TRASH_INDEX = 'index.json'
const APP_TRASH_TMP = 'index.json.tmp'

function appTrashIndexPath(trashRoot: string): string {
  return path.join(trashRoot, APP_TRASH_INDEX)
}

export function readAppTrashIndex(trashRoot: string): AppTrashEntry[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(appTrashIndexPath(trashRoot), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is AppTrashEntry => (
      !!entry && typeof entry === 'object'
      && typeof (entry as AppTrashEntry).id === 'string'
      && typeof (entry as AppTrashEntry).storedName === 'string'
      && typeof (entry as AppTrashEntry).originalPath === 'string'
      && typeof (entry as AppTrashEntry).name === 'string'
      && typeof (entry as AppTrashEntry).size === 'number'
    ))
  } catch {
    return []
  }
}

function writeAppTrashIndex(trashRoot: string, entries: AppTrashEntry[]): void {
  fs.mkdirSync(trashRoot, { recursive: true })
  const file = appTrashIndexPath(trashRoot)
  const tmp = path.join(trashRoot, APP_TRASH_TMP)
  fs.writeFileSync(tmp, JSON.stringify(entries))
  fs.renameSync(tmp, file)
}

// rename() is atomic but fails with EXDEV when the source lives on another
// volume than the app's data directory; fall back to copy + unlink so a movie
// on an external drive can still be trashed.
async function moveFile(source: string, destination: string): Promise<void> {
  try {
    await fsp.rename(source, destination)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await fsp.copyFile(source, destination)
    try {
      await fsp.unlink(source)
    } catch (unlinkError) {
      await fsp.rm(destination, { force: true }).catch(() => {})
      throw unlinkError
    }
  }
}

async function moveIntoAppTrash(paths: string[], trashRoot: string): Promise<void> {
  fs.mkdirSync(trashRoot, { recursive: true })
  const entries = readAppTrashIndex(trashRoot)
  for (const original of paths) {
    const absolute = path.resolve(original)
    let stat: fs.Stats
    try {
      stat = await fsp.lstat(absolute)
    } catch {
      // Already gone (a racing watcher, or the user deleted it by hand).
      continue
    }
    if (!stat.isFile()) continue
    const id = randomUUID()
    const storedName = `${id}${path.extname(absolute)}`
    await moveFile(absolute, path.join(trashRoot, storedName))
    entries.push({
      id,
      storedName,
      originalPath: absolute,
      name: path.basename(absolute),
      size: stat.size,
      deletedAt: Date.now(),
    })
    // Persist after every file: a crash mid-batch must not leave moved files
    // in the trash with no index entry pointing at them.
    writeAppTrashIndex(trashRoot, entries)
  }
}

function verifyInAppTrash(items: Array<{ name: string; size: number; path?: string }>, trashRoot: string): boolean[] {
  const entries = readAppTrashIndex(trashRoot)
  const claimed = new Set<string>()
  return items.map(item => {
    const target = item.path ? path.resolve(item.path) : null
    const match = entries.find(entry => {
      if (claimed.has(entry.id)) return false
      if (entry.size !== item.size) return false
      if (target && entry.originalPath !== target) return false
      if (!target && entry.name !== item.name) return false
      return fs.existsSync(path.join(trashRoot, entry.storedName))
    })
    if (!match) return false
    claimed.add(match.id)
    return true
  })
}

async function restoreFromAppTrash(
  name: string,
  size: number,
  targetPath: string,
  trashRoot: string,
): Promise<boolean> {
  const target = path.resolve(targetPath)
  const entries = readAppTrashIndex(trashRoot)
  // Prefer the exact original path (two folders can hold equally sized files
  // with the same name); name+size stays as the legacy fallback.
  let matchIndex = entries.findIndex(entry => entry.originalPath === target && entry.size === size)
  if (matchIndex < 0) matchIndex = entries.findIndex(entry => entry.name === name && entry.size === size)
  if (matchIndex < 0) {
    throw new Error('No matching file found in the recycle bin (matched by name and size — it may have been purged or deleted by hand)')
  }
  const entry = entries[matchIndex]
  const stored = path.join(trashRoot, entry.storedName)
  if (!fs.existsSync(stored)) {
    entries.splice(matchIndex, 1)
    writeAppTrashIndex(trashRoot, entries)
    throw new Error('No matching file found in the recycle bin (the stored copy is missing)')
  }
  if (fs.existsSync(target)) {
    throw new Error('A file with the same name already exists at the original location. Resolve the conflict or restore it manually.')
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  await moveFile(stored, target)
  entries.splice(matchIndex, 1)
  writeAppTrashIndex(trashRoot, entries)
  return true
}

async function purgeFromAppTrash(originalPath: string, trashRoot: string): Promise<number> {
  const target = path.resolve(originalPath)
  const entries = readAppTrashIndex(trashRoot)
  const match = entries.find(entry => entry.originalPath === target)
  if (!match) return 0
  await fsp.rm(path.join(trashRoot, match.storedName), { force: true }).catch(() => {})
  writeAppTrashIndex(trashRoot, entries.filter(entry => entry.id !== match.id))
  return 1
}

// --- Windows recycle bin ---

function runPowerShell(script: string, what: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${what} timed out`))
    }, timeoutMs)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else reject(new Error(`${what} failed (${code}): ${stderr.trim().slice(0, 300)}`))
    })
  })
}

// PowerShell's VisualBasic FileIO is the only reliable per-file way into the
// recycle bin; "in use" errors surface as dialogs the local user can dismiss.
// Shared by the batch-delete pipeline and the duplicates resolver.
function deleteToWindowsRecycleBin(paths: string[]): Promise<void> {
  // The VisualBasic recycle-bin API cannot take a \\?\ path, and past MAX_PATH
  // it would fail file by file with no explanation. Refuse up front so the
  // caller can tell the user which file needs to be shortened or deleted by hand.
  const tooLong = paths.find(p => toExternalPath(p) !== p)
  if (tooLong) return Promise.reject(new Error(`the recycle bin cannot handle paths longer than 260 characters: ${tooLong}`))
  const list = paths.map(p => `'${p.replace(/'/g, "''")}'`).join(',')
  const script = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    `foreach ($p in @(${list})) {`,
    '  if (Test-Path -LiteralPath $p) {',
    '    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::DoNothing)',
    '  }',
    '}',
  ].join('\r\n')
  return runPowerShell(script, 'recycle-bin request', 120000).then(() => undefined)
}

// --- Recycle-bin quota precheck + presence verification ---
// Windows answers a full recycle bin with its own "permanently delete?" dialog
// (UIOption cannot turn it off). That hangs the server's request for as long
// as the dialog sits open and, when the user clicks Yes, the file is really
// gone — while the caller would still record a "restorable" trash entry that
// can never restore. Two helpers close that hole: the quota precheck refuses
// a deletion that would overflow a known bin capacity (the client then asks
// for an explicit permanent-delete confirmation), and the post-delete
// verification only stamps a trash record for files a $I/$R pair actually
// proves are in the bin.

export interface RecycleBinQuota {
  drive: string
  usedBytes: number
  // The user-configured per-volume MaxCapacity in bytes, or null when the
  // volume has no registry entry (Windows then applies its built-in default,
  // which cannot be read reliably — the precheck skips those volumes and the
  // post-delete verification still catches the dialog outcome).
  maxBytes: number | null
}

// --- Capacity and usage ---
//
// One PowerShell pass used to gather both figures by reading every `$I` file
// on every volume — 7 s per delete on a bin of 26,000 records — and then
// reported no capacity at all: the BitBucket keys are named by volume GUID
// while the lookup used the whole device id. They are collected separately
// now. The capacity is a registry read, cached because it only changes when
// the user edits the bin's properties. The usage is a Node-side census that
// runs off the request path (warmed at startup, refreshed in the background
// once stale) and is adjusted by every delete, restore and purge the app
// itself performs.

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

// A volume is keyed by its lower-cased root, the same form the quota precheck
// derives from a video's path.
const volumeKey = (targetPath: string): string => driveRootOf(targetPath).toLowerCase()

const CAPACITY_TTL_MS = 10 * 60 * 1000
const capacityCache = new Map<string, number | null>()
let capacityExpiresAt = 0
let capacityRead: Promise<void> | null = null

// Explorer's BitBucket keys are named `{volume-guid}`; Win32_Volume reports
// the same volume as `\\?\Volume{guid}\`, so the key is cut out of the id.
const capacityScript = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$caps = @{}",
  "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\*' -ErrorAction SilentlyContinue | ForEach-Object { $caps[$_.PSChildName] = [long]$_.MaxCapacity }",
  "$volumes = @{}",
  "Get-CimInstance Win32_Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter } | ForEach-Object { $volumes[($_.DriveLetter -replace '[^A-Za-z]', '').ToUpper()] = $_.DeviceID }",
  "$out = @()",
  "foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {",
  "  if (-not $drive.IsReady) { continue }",
  "  $max = $null",
  "  $deviceId = $volumes[($drive.Name -replace '[^A-Za-z]', '').ToUpper()]",
  "  if ($deviceId) {",
  "    $start = $deviceId.IndexOf('{')",
  "    if ($start -ge 0) {",
  "      $key = $deviceId.Substring($start).TrimEnd('\\')",
  "      if ($caps.ContainsKey($key)) { $max = $caps[$key] * 1MB }",
  "    }",
  "  }",
  "  $out += @{drive=$drive.RootDirectory.FullName; max=$max}",
  "}",
  "$out | ConvertTo-Json -Compress",
].join('\r\n')

async function readWindowsBinCapacities(): Promise<Map<string, number | null>> {
  if (capacityExpiresAt > Date.now()) return capacityCache
  if (!capacityRead) {
    capacityRead = runPowerShell(capacityScript, 'recycle-bin capacity', 30000)
      .then(stdout => {
        let parsed: unknown
        try { parsed = JSON.parse(stdout.trim() || '[]') } catch { parsed = [] }
        const rows = Array.isArray(parsed) ? parsed : [parsed]
        capacityCache.clear()
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue
          const { drive, max } = row as { drive?: unknown; max?: unknown }
          if (typeof drive !== 'string') continue
          capacityCache.set(drive.toLowerCase(), typeof max === 'number' && Number.isFinite(max) ? max : null)
        }
        capacityExpiresAt = Date.now() + CAPACITY_TTL_MS
      })
      // A failed probe keeps whatever the last one said; only the very first
      // read has nothing to fall back on.
      .catch(err => { if (capacityCache.size === 0) throw err })
      .finally(() => { capacityRead = null })
  }
  await capacityRead
  return capacityCache
}

// The bytes a volume's bin holds. A census reads every `$I` on the volume
// (about 5 s for 26,000 records), which is why none runs on a request path:
// the server warms the figures once it is listening, a figure older than the
// TTL is served as is while a fresh census runs behind it, and the app's own
// deletes, restores and purges correct the figure by the file's size.
const USAGE_TTL_MS = 60 * 1000
// Only a volume with no figure at all makes a request wait — the user deleted
// within seconds of startup — and only for this long before the precheck for
// that volume gives up.
const USAGE_COLD_WAIT_MS = 3000

const usageFigures = new Map<string, { bytes: number; measuredAt: number }>()
const usageCensuses = new Map<string, Promise<void>>()

function startUsageCensus(drive: string): Promise<void> {
  const running = usageCensuses.get(drive)
  if (running) return running
  const census: Promise<void> = measureUsedBytes(drive)
    .then(bytes => { usageFigures.set(drive, { bytes, measuredAt: Date.now() }) })
    // The previous figure stands; the next request starts another census.
    .catch(() => {})
    .finally(() => { usageCensuses.delete(drive) })
  usageCensuses.set(drive, census)
  return census
}

async function ensureUsageFigure(drive: string): Promise<void> {
  const figure = usageFigures.get(drive)
  if (figure && Date.now() - figure.measuredAt < USAGE_TTL_MS) return
  const census = startUsageCensus(drive)
  if (!figure) await Promise.race([census, sleep(USAGE_COLD_WAIT_MS)])
}

function adjustUsage(drive: string, deltaBytes: number): void {
  const figure = usageFigures.get(drive)
  if (figure) figure.bytes = Math.max(0, figure.bytes + deltaBytes)
}

// Presence proof for a delete batch: every file the caller wants a restorable
// record for needs a matching $I record (original path, else leaf name, plus
// size) with a live $R content file. A file without one was permanently
// deleted — the user answered the "permanently delete?" prompt, or the bin
// auto-evicted — and must not get a restorable record.
//
// The batch's records are the ones that appeared since a snapshot taken just
// before the delete. Reading only those keeps the check proportional to the
// batch instead of to the bin, at the price of one fact about Windows: the
// record is written shortly AFTER the delete call returns (33–41 ms on the
// machine this was measured on), so the diff is repeated over the first
// second before a file counts as missing. A file the diff still does not
// account for is not condemned on that evidence alone — a new record can
// reuse a name the snapshot already held — so every miss is confirmed against
// the live records on its volume first.
//
// Without a snapshot the batch is matched against every live record on the
// volumes involved: the same verdict, at the cost the snapshot avoids.
const VERIFY_RETRY_DELAYS_MS = [0, 100, 400, 1000]

async function matchAgainstVolumes(queries: BinQuery[]): Promise<Array<BinRecord | null>> {
  const records: BinRecord[] = []
  for (const drive of new Set(queries.map(query => volumeKey(query.path ?? '')))) {
    records.push(...await readBinRecords(drive))
  }
  return matchRecords(queries, records)
}

async function verifyInWindowsRecycleBin(
  items: Array<{ name: string; size: number; path?: string }>,
  snapshot: RecycleBinSnapshot | null | undefined,
): Promise<Array<BinRecord | null>> {
  const queries: BinQuery[] = items.map(item => ({ name: item.name, size: item.size, path: item.path }))
  // A file still sitting at its path was never recycled (locked, cancelled);
  // it has no record and must not hold the batch for the retries below.
  const absent = items.map(item => !item.path || !fs.existsSync(item.path))
  let matched: Array<BinRecord | null> = items.map(() => null)
  if (!absent.some(Boolean)) return matched
  for (const delay of VERIFY_RETRY_DELAYS_MS) {
    if (delay > 0) await sleep(delay)
    matched = snapshot
      ? matchRecords(queries, snapshot.volumes.flatMap(recordsSince))
      : await matchAgainstVolumes(queries)
    if (items.every((_, index) => !absent[index] || matched[index])) break
  }
  const unaccounted = matched.flatMap((record, index) => (absent[index] && !record ? [index] : []))
  if (snapshot && unaccounted.length > 0) {
    const confirmed = await matchAgainstVolumes(unaccounted.map(index => queries[index]))
    unaccounted.forEach((index, position) => { matched[index] = confirmed[position] })
  }
  for (const [index, record] of matched.entries()) {
    if (record && absent[index]) adjustUsage(volumeKey(items[index].path ?? ''), record.size)
  }
  return matched
}

// --- Public API (platform-dispatched) ---

export function deleteToRecycleBin(
  paths: string[],
  options: RecycleOptions = {},
): Promise<void> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform === 'win32') return deleteToWindowsRecycleBin(paths)
  return moveIntoAppTrash(paths, trashRoot)
}

// Reads the capacity of every ready volume's bin and counts what each holds,
// in the background. The server calls it once it is listening so the first
// delete of a session finds the figures ready; on a bin of 26,000 records
// the census takes about five seconds.
export function warmRecycleBinUsage(options: RecycleOptions = {}): void {
  if (resolveOptions(options).platform !== 'win32') return
  void readWindowsBinCapacities()
    .then(async capacities => {
      for (const drive of capacities.keys()) await startUsageCensus(drive)
    })
    .catch(() => {})
}

// `targets` are the paths about to be recycled; the report then covers their
// volumes only. Without it every ready volume is reported.
export async function getRecycleBinQuotas(
  options: RecycleOptions = {},
  targets?: string[],
): Promise<RecycleBinQuota[]> {
  const { platform } = resolveOptions(options)
  // No portable per-volume bin capacity outside Windows; the precheck is a
  // Windows-only safety net and the caller treats an empty list as "skip".
  if (platform !== 'win32') return []
  const capacities = await readWindowsBinCapacities()
  const drives = targets ? [...new Set(targets.map(volumeKey))] : [...capacities.keys()]
  const quotas: RecycleBinQuota[] = []
  for (const drive of drives) {
    await ensureUsageFigure(drive)
    quotas.push({ drive, usedBytes: usageFigures.get(drive)?.bytes ?? 0, maxBytes: capacities.get(drive) ?? null })
  }
  return quotas
}

// The `$I` names present on the volumes the paths live on. Hand it to
// verifyRecycleBinRecords after the delete so the proof reads the records
// that batch created rather than the whole bin.
export interface RecycleBinSnapshot {
  volumes: BinNameSnapshot[]
}

export function snapshotRecycleBin(paths: string[], options: RecycleOptions = {}): RecycleBinSnapshot | null {
  if (resolveOptions(options).platform !== 'win32') return null
  const volumes = new Map<string, BinNameSnapshot>()
  for (const target of paths) {
    const drive = driveRootOf(target)
    if (!volumes.has(drive)) volumes.set(drive, snapshotBinNames(drive))
  }
  return { volumes: [...volumes.values()] }
}

export interface RecycleBinProof {
  // The `$I` metadata file Windows wrote for the recycled file. Stored with
  // the trash record so a later restore or purge goes straight to the entry
  // instead of searching the bin. The app-owned trash finds its entries
  // through its index and leaves it null.
  recycleRecord: string | null
}

// Presence proof for a delete batch, per file: what the bin holds for it, or
// null where the file is provably not in the bin.
export async function verifyRecycleBinRecords(
  items: Array<{ name: string; size: number; path?: string }>,
  options: RecycleOptions & { snapshot?: RecycleBinSnapshot | null } = {},
): Promise<Array<RecycleBinProof | null>> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform !== 'win32') {
    const verified = verifyInAppTrash(items, trashRoot)
    return verified.map(present => (present ? { recycleRecord: null } : null))
  }
  const records = await verifyInWindowsRecycleBin(items, options.snapshot)
  return records.map(record => (record ? { recycleRecord: record.iPath } : null))
}

// The verdict alone, for a caller that does not keep trash records.
export async function verifyInRecycleBinBatch(
  items: Array<{ name: string; size: number; path?: string }>,
  options: RecycleOptions = {},
): Promise<boolean[]> {
  const proofs = await verifyRecycleBinRecords(items, options)
  return proofs.map(proof => proof !== null)
}

// Restore a recycled file to its original path. Windows looks the file's `$I`
// record up itself — from the path stashed at delete time when there is one,
// else by searching its volume — and then hands the move to the shell's own
// restore verb; macOS/Linux read the app-owned trash index. Resolves once the
// file is back at its path.
// Exported for the batch-delete compensation: an interrupted or rolled-back
// batch leaves recycled files whose database side must be undone by moving
// them back out of the trash, exactly like a manual trash restore.
export async function restoreFromRecycleBin(
  name: string,
  size: number,
  targetPath: string,
  options: RecycleOptions & { recycleRecord?: string | null } = {},
): Promise<boolean> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform === 'win32') return restoreFromWindowsRecycleBin(name, size, targetPath, options.recycleRecord)
  return restoreFromAppTrash(name, size, targetPath, trashRoot)
}

const RESTORE_WAIT_MS = 30000

// The `$I` path stashed at delete time answers directly. Rows without one —
// written before the column existed, or imported from a backup made on
// another machine — fall back to a search of the file's own volume, as does
// a stored path that lies outside a bin or no longer describes the file. A
// stored record that has simply vanished means the entry is gone: the bin was
// emptied, or the file was restored from the bin window.
async function locateRecord(recycleRecord: string | null | undefined, query: BinQuery & { path: string }): Promise<BinRecord | null> {
  if (recycleRecord) {
    const record = readRecord(recycleRecord)
    if (!record) return null
    if (!isStoredInBin(record, query.path) || !matchKind(record, query)) return findRecord(driveRootOf(query.path), query)
    return hasLiveContent(record) ? record : null
  }
  return findRecord(driveRootOf(query.path), query)
}

function isStoredInBin(record: BinRecord, targetPath: string): boolean {
  const folder = path.dirname(record.iPath).toLowerCase()
  return path.basename(record.iPath).startsWith('$I')
    && binFolders(binRootFor(driveRootOf(targetPath))).some(candidate => candidate.toLowerCase() === folder)
}

// The shell's restore verb. It returns before the move does, so the script
// only reports whether the shell accepted the item.
const undeleteScript = (rPath: string) => [
  "$ErrorActionPreference = 'Stop'",
  `$rPath = '${rPath.replace(/'/g, "''")}'`,
  'try {',
  "  $bin = (New-Object -ComObject Shell.Application).Namespace(0xA)",
  '  $item = $bin.ParseName($rPath)',
  '  if (-not $item) {',
  "    foreach ($candidate in $bin.Items()) { if ($candidate.Path -ieq $rPath) { $item = $candidate; break } }",
  '  }',
  '  if (-not $item) { exit 3 }',
  "  $item.InvokeVerb('undelete')",
  '} catch { exit 5 }',
  'exit 0',
].join('\r\n')

const RESTORE_REFUSED = 'The recycle bin did not put the file back. Try Restore again, or restore it from the recycle bin window.'

async function waitForPath(target: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (fs.existsSync(target)) return true
    if (Date.now() >= deadline) return false
    await sleep(100)
  }
}

async function restoreFromWindowsRecycleBin(
  name: string,
  size: number,
  targetPath: string,
  recycleRecord?: string | null,
): Promise<boolean> {
  const target = path.resolve(targetPath)
  if (fs.existsSync(target)) {
    throw new Error('A file with the same name already exists at the original location. Resolve the conflict or restore manually from the recycle bin.')
  }
  const record = await locateRecord(recycleRecord, { name, size, path: target })
  if (!record) {
    throw new Error('No matching file found in the recycle bin (matched by name and size — it may have been emptied or permanently deleted)')
  }
  await runPowerShell(undeleteScript(record.rPath), 'recycle-bin restore', 30000).catch(err => {
    // The record was found, so an exit code means the shell would not act on
    // it: a bin that ignores the verb, or an item its view no longer lists.
    throw String((err as Error).message).startsWith('recycle-bin restore failed (')
      ? new Error(RESTORE_REFUSED)
      : err
  })
  // The proof of a restore is the file reappearing at its path; asking the
  // shell would only repeat the verb's own view of its work.
  if (!(await waitForPath(target, RESTORE_WAIT_MS))) throw new Error(RESTORE_REFUSED)
  // The verb, driven from a script, moves the content back but leaves the $I
  // record behind for good (measured on Windows 11: still there 30 s later).
  // The entry is spent, so it is removed here — only once its content file
  // is gone, which is the same evidence the file's return gives.
  if (!fs.existsSync(record.rPath)) await fsp.rm(record.iPath, { force: true }).catch(() => {})
  adjustUsage(volumeKey(target), -record.size)
  return true
}

// Permanently destroys a recycled file. Returns how many bin entries were
// purged (0 when the user already emptied the trash or it was restored).
// `recycleRecord` is the `$I` path stashed with the trash record: with it the
// entry is removed outright, without it every record on the file's volume is
// read to find the ones for that original path.
export async function purgeFromRecycleBin(
  originalPath: string,
  options: RecycleOptions & { recycleRecord?: string | null } = {},
): Promise<number> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform !== 'win32') return purgeFromAppTrash(originalPath, trashRoot)
  return purgeFromWindowsRecycleBin(path.resolve(originalPath), options.recycleRecord)
}

// Removes the $I/$R pair Windows stores for the original path, freeing the
// space and making the file unrecoverable. A file that cannot be removed
// fails the purge rather than counting as destroyed.
async function purgeFromWindowsRecycleBin(originalPath: string, recycleRecord?: string | null): Promise<number> {
  let records: BinRecord[]
  if (recycleRecord) {
    const record = readRecord(recycleRecord)
    records = record && isStoredInBin(record, originalPath)
      && record.originalPath.toLowerCase() === originalPath.toLowerCase() ? [record] : []
  } else {
    records = await findRecordsForPath(driveRootOf(originalPath), originalPath)
  }
  let purged = 0
  for (const record of records) {
    if (!hasLiveContent(record)) continue
    await fsp.rm(record.rPath, { force: true, recursive: true })
    await fsp.rm(record.iPath, { force: true })
    purged += 1
    adjustUsage(volumeKey(originalPath), -record.size)
  }
  return purged
}

// --- Timing ---
// One line per recycle-bin operation, with how long each stage took, so a
// slow delete or restore can be attributed from the server log alone.
const SLOW_RECYCLE_MS = 8000

export function logRecycleTiming(operation: string, startedAt: number, stages: Array<[string, number]>): void {
  const total = Date.now() - startedAt
  const detail = [...stages, ['total', total]].map(([stage, ms]) => `${stage} ${ms}ms`).join(', ')
  const line = `[recycle] ${operation}: ${detail}`
  if (total >= SLOW_RECYCLE_MS) logWarn(line)
  else logInfo(line)
}
