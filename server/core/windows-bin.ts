import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { setImmediate as scheduleImmediate } from 'timers'
import { logWarn } from './logger'

// What Windows writes beside a recycled file, read from Node.
//
// A recycled file is a pair under `X:\$Recycle.Bin\<SID>\`: `$I<id>.<ext>`
// carries the original path and size, `$R<id>.<ext>` the content. Everything
// here is bounded by what the caller asks for and never by the size of the
// bin. Listing a folder's names costs about 40 ms at 50,000 entries; reading
// every `$I` costs seconds (5.3 s for 26,462 records on the machine that
// motivated this module), so no delete or restore path reads the whole bin.
// The full read survives only for records that predate the stored `$I` path
// and for the background size census.
//
// VIDEOVAULT_RECYCLE_BIN_ROOT points every volume's lookups at one directory.
// It exists for the test fixtures, which build a bin out of temporary files;
// records sit in a subfolder of it, as they do under a real `$Recycle.Bin`.

export interface BinRecord {
  /** The `$I` metadata file. */
  iPath: string
  /** The `$R` content file, or the folder when a directory was recycled. */
  rPath: string
  /** The full original path on v2 records (Vista and later), the bare name on v1 ones. */
  originalPath: string
  size: number
  /** When the file was recycled, in ms since the epoch; 0 where the record carries no time. */
  deletedAt: number
}

export interface BinQuery {
  name: string
  /** Left out only by a caller that has no size to check against (a purge). */
  size?: number
  /** The original path. When present, an exact match outranks a name match. */
  path?: string
}

// The bin of one volume. VIDEOVAULT_RECYCLE_BIN_ROOT redirects every volume
// to one directory, and only a volume root qualifies: a caller that passes a
// file path where a root belongs must not be answered from the fake bin, or
// the tests would pass where the real bin finds nothing.
export function binRootFor(driveRoot: string): string {
  const override = process.env.VIDEOVAULT_RECYCLE_BIN_ROOT
  const root = path.resolve(driveRoot)
  return override && path.parse(root).root.toLowerCase() === root.toLowerCase()
    ? path.resolve(override)
    : path.join(root, '$Recycle.Bin')
}

export function driveRootOf(targetPath: string): string {
  return path.parse(path.resolve(targetPath)).root
}

// Every folder under the bin root, this account's and any other's. Which of
// them can actually be listed is known only by trying: on Windows access(2)
// answers for another account's bin as if it were readable, and it is the
// listing that is refused.
export function binFolders(root: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return [] // no bin on this volume
  }
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(root, entry.name))
}

// `$Iabc123.mp4` and `$Rabc123.mp4` share everything after the first two
// characters, so one is derived from the other rather than looked up.
export function contentPathFor(iPath: string): string {
  return path.join(path.dirname(iPath), `$R${path.basename(iPath).slice(2)}`)
}

// Layout of a v2 record (Vista and later):
//   0   int64  format version (2)
//   8   int64  original size
//   16  int64  deletion time as a FILETIME
//   24  int32  path length in UTF-16 code units
//   28  ...    the original path, UTF-16LE, NUL-terminated
// A v1 record (Windows XP / 2000) keeps the size at 8 and holds a fixed
// 520-byte ANSI path at 24.
// A file that cannot be read (held or still being written) is not the same
// thing as a missing one, so those errors go to `onError` instead of being
// swallowed into the null that means "no such record".
export function readRecord(iPath: string, onError?: (error: NodeJS.ErrnoException) => void): BinRecord | null {
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(iPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError?.(error as NodeJS.ErrnoException)
    return null
  }
  if (bytes.length < 24) return null
  const size = Number(bytes.readBigInt64LE(8))
  if (bytes.readBigInt64LE(0) >= 2n) {
    if (bytes.length < 28) return null
    const units = bytes.readInt32LE(24)
    if (units <= 0 || units > 4096 || bytes.length < 28 + units * 2) return null
    return {
      iPath,
      rPath: contentPathFor(iPath),
      originalPath: bytes.toString('utf16le', 28, 28 + units * 2).replace(/\0+$/, ''),
      size,
      deletedAt: fileTimeToMs(bytes.readBigUInt64LE(16)),
    }
  }
  const originalPath = bytes.toString('latin1', 24, Math.min(bytes.length, 24 + 520)).replace(/\0+$/, '')
  return { iPath, rPath: contentPathFor(iPath), originalPath, size, deletedAt: 0 }
}

// FILETIME counts 100 ns intervals from 1601-01-01.
function fileTimeToMs(fileTime: bigint): number {
  return Number(fileTime / 10000n) - 11644473600000
}

export function hasLiveContent(record: BinRecord): boolean {
  try {
    fs.statSync(record.rPath)
    return true
  } catch {
    return false // evicted, restored or purged behind our back
  }
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// How well a record answers a query. Sizes must agree whenever the query has
// one; the path decides between "this exact file" and "a file with this name".
export function matchKind(record: BinRecord, query: BinQuery): 'exact' | 'name' | null {
  if (query.size !== undefined && record.size !== Math.max(0, Math.floor(query.size))) return null
  if (query.path !== undefined && sameText(record.originalPath, path.resolve(query.path))) return 'exact'
  return sameText(path.basename(record.originalPath), query.name) ? 'name' : null
}

// Gives each query one record. A record answers one query only, and exact
// paths are settled before names, so two files that share a name and a size
// cannot both be proven by one record. Liveness is the last test, so it is
// paid for the few records that match rather than for every record read.
export function matchRecords(queries: BinQuery[], records: BinRecord[]): Array<BinRecord | null> {
  const matched: Array<BinRecord | null> = queries.map(() => null)
  const claimed = new Set<BinRecord>()
  for (const kind of ['exact', 'name'] as const) {
    queries.forEach((query, index) => {
      if (matched[index]) return
      const hit = records.find(record => !claimed.has(record) && matchKind(record, query) === kind && hasLiveContent(record))
      if (hit) {
        matched[index] = hit
        claimed.add(hit)
      }
    })
  }
  return matched
}

// --- Names-only snapshots ---
//
// The proof that a delete really landed in the bin is a `$I/$R` pair that did
// not exist a moment ago. Listing names before and after the delete and
// reading only what appeared keeps the check proportional to the batch.

export interface BinNameSnapshot {
  root: string
  folders: Map<string, Set<string>>
}

function metadataNamesIn(folder: string): Set<string> {
  const names = new Set<string>()
  try {
    for (const name of fs.readdirSync(folder)) {
      if (name.startsWith('$I')) names.add(name)
    }
  } catch { /* unreadable: nothing to compare against */ }
  return names
}

export function snapshotBinNames(driveRoot: string): BinNameSnapshot {
  const root = binRootFor(driveRoot)
  const folders = new Map<string, Set<string>>()
  for (const folder of binFolders(root)) folders.set(folder, metadataNamesIn(folder))
  return { root, folders }
}

// The records that appeared since a snapshot. Only the new `$I` files are
// opened, so this costs the same on a bin of 26,000 records as on an empty one.
export function recordsSince(snapshot: BinNameSnapshot): BinRecord[] {
  const records: BinRecord[] = []
  for (const folder of binFolders(snapshot.root)) {
    const before = snapshot.folders.get(folder)
    for (const name of metadataNamesIn(folder)) {
      if (before?.has(name)) continue
      const record = readRecord(path.join(folder, name))
      if (record) records.push(record)
    }
  }
  return records
}

// --- Full reads (fallback and census only) ---

// Taken from the timers module rather than the global, so the reader also
// yields when a test harness runs the server in a bare VM context.
const yieldToEventLoop = () => new Promise<void>(resolve => { scheduleImmediate(resolve) })

// Reads the metadata on one volume until `visit` returns true. The loop
// yields to the event loop between small batches of files, so a large bin
// never freezes the server.
//
// Only live records are visited: one directory listing answers liveness for
// the whole folder, because a record whose `$R` name is not in it has been
// restored or purged. Windows leaves such records behind when a restore is
// driven from a script (the shell's verb moves the content back and keeps the
// `$I`), and they must not count as bin contents.
// Lists a bin folder. Another account's bin is refused (EPERM / EACCES) and
// that is expected, so it is neither retried nor reported; any other failure
// is retried before it counts as "nothing there", because a swallowed error
// on a folder of fifty thousand entries would read as "the file is not in
// the bin". Returns null when the folder cannot be listed.
async function listFolder(folder: string): Promise<string[] | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fsp.readdir(folder)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EPERM' || code === 'EACCES') return null
      if (attempt >= 2) {
        logWarn(`[recycle] could not list the recycle bin folder ${folder}: ${(error as Error).message}`)
        return null
      }
      await new Promise<void>(resolve => { scheduleImmediate(resolve) })
    }
  }
}

export async function scanBin(driveRoot: string, visit: (record: BinRecord) => boolean | void): Promise<void> {
  for (const folder of binFolders(binRootFor(driveRoot))) {
    const names = await listFolder(folder)
    if (!names) continue
    const present = new Set(names)
    let sinceYield = 0
    let unreadable = 0
    for (const name of names) {
      if (!name.startsWith('$I')) continue
      if (++sinceYield >= 25) {
        sinceYield = 0
        await yieldToEventLoop()
      }
      // Being written, or held by something else, right now: the caller's
      // next look will see it.
      const record = readRecord(path.join(folder, name), () => { unreadable += 1 })
      if (record && present.has(path.basename(record.rPath)) && visit(record)) return
    }
    if (unreadable > 0) logWarn(`[recycle] ${unreadable} recycle bin record(s) under ${folder} could not be read`)
  }
}

// The record for one file on a volume, for trash rows that predate the stored
// `$I` path: the first record whose original path is exactly the file's, or
// else the first with its name and size. A restore of a recent row never
// comes here.
export async function findRecord(driveRoot: string, query: BinQuery): Promise<BinRecord | null> {
  let byName: BinRecord | null = null
  await scanBin(driveRoot, record => {
    const kind = matchKind(record, query)
    if (kind === 'exact') {
      byName = record
      return true
    }
    if (kind === 'name' && !byName) byName = record
    return false
  })
  return byName
}

// Every live record whose original path is the given one — the same file can
// have been recycled more than once.
export async function findRecordsForPath(driveRoot: string, originalPath: string): Promise<BinRecord[]> {
  const wanted = path.resolve(originalPath).toLowerCase()
  const found: BinRecord[] = []
  await scanBin(driveRoot, record => {
    if (record.originalPath.toLowerCase() === wanted) found.push(record)
    return false
  })
  return found
}

// Every live record on a volume, for a caller that will match several files
// against the bin in one pass.
export async function readBinRecords(driveRoot: string): Promise<BinRecord[]> {
  const records: BinRecord[] = []
  await scanBin(driveRoot, record => { records.push(record) })
  return records
}

// The bytes a volume's bin holds, as the sum of its live records' original
// sizes.
export async function measureUsedBytes(driveRoot: string): Promise<number> {
  let total = 0
  await scanBin(driveRoot, record => { total += Math.max(0, record.size) })
  return total
}
