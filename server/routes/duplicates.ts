import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { app } from '../app'
import { v4 as uuidv4 } from 'uuid'
import { loadData, execSql, selectSql, getSettingValue, persistSettingScalar, stashDeletedVideo, reloadData, withDbTransaction, persistVideoTags, persistProfileMeta, persistWatch, saveLibrarySnapshot, readLibrarySnapshotRows, watchKey, parseWatchKey } from '../core/data'
import { VIDEO_EXTENSIONS } from '../core/paths'
import { generateVideoId, purgeVideoData, invalidateScanCache } from '../core/scan'
import { isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { deleteToRecycleBin, verifyInRecycleBinBatch } from '../core/recycle'
import { resolveVideosForFileOps } from './library'
import { restoreFromRecycleBin } from './trash'
import { compareStableIds } from './people'
import type { VideoInfo } from '../core/types'

// --- Read-only duplicate detection ---
export interface DuplicateFile {
  id: string
  path: string
  root: string
  size: number
  key: string
}

export interface DuplicateSnapshot {
  files: DuplicateFile[]
  rejected: string[]
  signature: string
}

export interface DuplicateRun {
  snapshot: DuplicateSnapshot
  generation: string
  bySize: Map<number, DuplicateFile[]>
  scheduledSizes: Set<number>
  pendingSizes: Set<number>
  confirmed: Map<string, DuplicateFile[]>
  groups: DuplicateFile[][]
  processed: Set<string>
  failed: Set<string>
  // Files whose hash could not be read right now (file lock, permissions).
  // They are neither failed nor processed: leaving them untouched means the
  // next run retries them instead of reporting a false negative forever.
  deferred: Set<string>
  total: number
  done: boolean
  // Semantic counters for "the worker published groups the validation pass has
  // not seen yet". Comparing array references made `running` true forever once
  // the worker rebuilt run.groups, pinning polls at 3s and the banner at
  // "scanning" even after hashing finished.
  publishedVersion: number
  validatedVersion: number
  // Last validation pass. Read-only polls report only this cache, so observing
  // the run can never restart hashing or stat the library.
  validatedGroups?: string[][]
  stream?: fs.ReadStream
  resume?: () => void
}

let duplicatePaused = process.env.VIDEOVAULT_DUPLICATES_PAUSED === '1'
let duplicateCheckAll = false
let duplicateAllowedIds: Set<string> | null = null
const duplicateRequestedIds = new Set<string>()
const DUPLICATE_SAMPLE_BYTES = 64 * 1024
// A large library can hold dozens of multi-GB same-size files; hashing every
// byte is the dominant cost. "Compare the first N MB" trades certainty for
// speed and, unlike the sample hash, still catches same-size files whose first
// bytes differ. 0 keeps the historical full-file comparison.
const DUPLICATE_PREFIX_SETTING = 'duplicatesPrefixMb'
const MAX_DUPLICATE_PREFIX_MB = 4096
function normalizeDuplicatePrefixMb(value: unknown): number {
  const mb = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.min(MAX_DUPLICATE_PREFIX_MB, Math.max(0, mb))
}
let duplicatePrefixMb = normalizeDuplicatePrefixMb(getSettingValue<number>(DUPLICATE_PREFIX_SETTING, 0))
const duplicateHashes = new Map<string, { sample?: string; full?: string }>()
// Memory map is the hot cache; the database survives restarts so large
// libraries do not re-hash unchanged files after every relaunch. The key
// already encodes path + size + mtime/ctime + inode, which is exactly the
// invalidation rule: a changed file hashes to a new key.
function lookupCachedHashes(key: string): { sample?: string; full?: string } | undefined {
  return duplicateHashes.get(key)
}

// Writes never happen during a request — duplicate detection is read-only.
// Queue them and flush on a slow idle timer plus process exit; a crash loses
// at most the queue, and re-hashing is the harmless fallback. A null entry is
// a tombstone deleting an untrustworthy row.
const hashWriteQueue = new Map<string, { sample?: string; full?: string } | null>()
export function flushHashWrites(): void {
  if (hashWriteQueue.size === 0) return
  const entries = [...hashWriteQueue.entries()]
  hashWriteQueue.clear()
  try {
    for (const [key, entry] of entries) {
      if (entry === null) {
        execSql('DELETE FROM duplicate_hashes WHERE stat_key = ?', key)
        continue
      }
      execSql(
        `INSERT INTO duplicate_hashes (stat_key, sample, full, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(stat_key) DO UPDATE SET
           sample = COALESCE(excluded.sample, sample),
           full = COALESCE(excluded.full, full),
           updated_at = excluded.updated_at`,
        key, entry.sample ?? null, entry.full ?? null, Date.now())
    }
  } catch { /* persistence is best-effort; the memory cache still works */ }
}
const hashFlushTimer = setInterval(flushHashWrites, 30_000)
if (typeof hashFlushTimer.unref === 'function') hashFlushTimer.unref()
process.on('exit', flushHashWrites)

// Rows for files that changed or vanished are keyed by their old stat identity
// and never looked up again — drop them after 90 days of disuse. Both this and
// the startup load run once before any request, so check flows never touch the
// database: duplicate detection stays read-only end to end.
function primePersistedHashes(): void {
  try {
    const rows = selectSql<{ stat_key: string; sample: string | null; full: string | null }>(
      'SELECT stat_key, sample, full FROM duplicate_hashes')
    for (const row of rows) {
      if (!row.sample && !row.full) continue
      const entry: { sample?: string; full?: string } = {}
      if (row.sample) entry.sample = row.sample
      if (row.full) entry.full = row.full
      duplicateHashes.set(row.stat_key, entry)
    }
    execSql('DELETE FROM duplicate_hashes WHERE updated_at < ?', Date.now() - 90 * 24 * 60 * 60 * 1000)
  } catch { /* table missing on very old databases */ }
}
primePersistedHashes()
let duplicatePathsKey = ''
let duplicatePathVersion = 0
// Generation handed to a client while no run exists. It carries no snapshot and
// costs no I/O, but lets an explicit check/scope bootstrap the first run;
// before this, only the host-only refresh could ever create one.
let duplicatePendingGeneration = uuidv4()
let duplicateRun: DuplicateRun | null = null
let duplicateWorker: Promise<void> | null = null
let duplicateSnapshotJob: { version: number; promise: Promise<DuplicateSnapshot> } | null = null

function canonicalVideoPath(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideVideoRoot(filePath: string, root: string): boolean {
  const relative = path.relative(root, filePath)
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function videoStatKey(filePath: string, stat: fs.BigIntStats): string {
  // ctime catches replacements whose size and restored mtime would otherwise reuse a digest.
  return JSON.stringify([canonicalVideoPath(filePath), ...[
    stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino, stat.dev, stat.mode,
  ].map(value => value.toString())])
}

function scanPathsKey(scanPaths: string[]): string {
  return JSON.stringify(scanPaths)
}

function cancelDuplicateRun() {
  duplicateRun?.stream?.destroy(new DuplicateRunCancelled())
  duplicateRun?.resume?.()
  duplicateRun = null
  // The cancelled generation can never be resumed; hand out a fresh bootstrap
  // token so the next explicit check/scope is not answered with 409 forever.
  duplicatePendingGeneration = uuidv4()
}

function syncDuplicatePaths(scanPaths: string[]) {
  const key = scanPathsKey(scanPaths)
  if (key === duplicatePathsKey) return
  duplicatePathsKey = key
  duplicatePathVersion++
  cancelDuplicateRun()
  duplicateSnapshotJob = null
  duplicateRequestedIds.clear()
  duplicateCheckAll = false
  duplicateAllowedIds = null
}

async function validateDuplicateFile(file: DuplicateFile): Promise<void> {
  const realPath = await fs.promises.realpath(file.path)
  if (canonicalVideoPath(realPath) !== canonicalVideoPath(file.path)
    || !isInsideVideoRoot(realPath, file.root)) throw new Error('Unsafe video path')
  await fs.promises.access(file.path, fs.constants.R_OK)
  const stat = await fs.promises.lstat(file.path, { bigint: true })
  if (stat.isSymbolicLink() || !stat.isFile() || videoStatKey(file.path, stat) !== file.key
    || !VIDEO_EXTENSIONS.has(path.extname(file.path).toLowerCase())) throw new Error('Video changed')
}

async function scanDuplicateSnapshot(scanPaths: string[], version: number): Promise<DuplicateSnapshot> {
  const files = new Map<string, DuplicateFile>()
  const rejected = new Set<string>()
  const seen = new Set<string>()
  const visited = new Set<string>()
  const current = () => version === duplicatePathVersion
  async function walk(directory: string, root: string): Promise<void> {
    if (!current() || visited.has(directory)) return
    visited.add(directory)
    try {
      const stat = await fs.promises.lstat(directory)
      const realDirectory = await fs.promises.realpath(directory)
      if (!current()) return
      if (stat.isSymbolicLink() || !stat.isDirectory()
        || canonicalVideoPath(realDirectory) !== canonicalVideoPath(directory)) throw new Error('Unsafe directory')
      const entries = await fs.promises.readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        if (!current()) return
        const filePath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          await walk(filePath, root)
        } else if (VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          const id = generateVideoId(filePath)
          if (seen.has(id)) continue
          seen.add(id)
          try {
            const stat = await fs.promises.lstat(filePath, { bigint: true })
            if (!current()) return
            if (!entry.isFile() || !stat.isFile() || stat.isSymbolicLink()
              || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Unsafe video')
            await fs.promises.access(filePath, fs.constants.R_OK)
            const absolutePath = path.resolve(filePath)
            files.set(id, { id, path: absolutePath, root, size: Number(stat.size), key: videoStatKey(absolutePath, stat) })
          } catch {
            rejected.add(filePath)
          }
        } else if (entry.isSymbolicLink()) {
          rejected.add(filePath)
        }
      }
    } catch {
      rejected.add(directory)
    }
  }
  for (const scanPath of scanPaths) await walk(scanPath, path.resolve(scanPath))
  const sortedFiles = [...files.values()].sort((a, b) => compareStableIds(a.id, b.id))
  const sortedRejected = [...rejected].sort(compareStableIds)
  return {
    files: sortedFiles,
    rejected: sortedRejected,
    signature: JSON.stringify([sortedFiles.map(file => [file.id, file.key]), sortedRejected]),
  }
}

function getDuplicateSnapshot(scanPaths: string[]): Promise<DuplicateSnapshot> {
  if (duplicateSnapshotJob?.version === duplicatePathVersion) return duplicateSnapshotJob.promise
  // Share metadata traversal across simultaneous polls; no media is read by the request.
  const job = { version: duplicatePathVersion, promise: scanDuplicateSnapshot(scanPaths, duplicatePathVersion) }
  duplicateSnapshotJob = job
  void job.promise.finally(() => {
    if (duplicateSnapshotJob === job) duplicateSnapshotJob = null
  }).catch(() => {})
  return job.promise
}

// Cancellation is not a read failure: a superseded run must stop quietly. It
// used to be a plain Error, which made the "was this a transient read failure?"
// check treat it as permanent and delete a perfectly good cached hash.
class DuplicateRunCancelled extends Error {
  constructor() {
    super('Duplicate snapshot invalidated')
    this.name = 'DuplicateRunCancelled'
  }
}

function requireCurrentDuplicateRun(run: DuplicateRun) {
  if (duplicateRun !== run) throw new DuplicateRunCancelled()
}

async function waitForDuplicateResume(run: DuplicateRun): Promise<void> {
  requireCurrentDuplicateRun(run)
  while (duplicatePaused) {
    await new Promise<void>(resolve => { run.resume = resolve })
    run.resume = undefined
    requireCurrentDuplicateRun(run)
  }
}

// The three read modes, kept explicit so no caller can silently read less
// than it believes: 'sample' hashes three 64KB windows (cheap grouping),
// 'prefix' is the prefilter and may truncate to the first N MB, 'full' always
// reads the entire file and is the only mode allowed to confirm duplicates.
type DuplicateHashMode = 'sample' | 'prefix' | 'full'

async function hashDuplicateFile(file: DuplicateFile, run: DuplicateRun, mode: DuplicateHashMode): Promise<string> {
  await waitForDuplicateResume(run)
  await validateDuplicateFile(file)
  requireCurrentDuplicateRun(run)
  // A truncated digest is not a full-file digest: never mix the two in one cache
  // entry, or a later full check would accept a prefix hash as full-file proof.
  // Truncated digests therefore bypass the cache below in both directions, so
  // the sample/full slots — and the duplicate_hashes table — only ever hold
  // digests of what their names claim.
  const prefixBytes = duplicatePrefixMb * 1024 * 1024
  const truncated = mode === 'prefix' && prefixBytes > 0 && file.size > prefixBytes
  const cached = truncated ? undefined : lookupCachedHashes(file.key)
  // 'prefix' on a file at or under the prefix limit reads the whole file, so
  // its digest genuinely is the full digest and shares the 'full' slot.
  const digest = mode === 'sample' ? cached?.sample : cached?.full
  if (digest !== undefined) return digest
  const handle = await fs.promises.open(file.path,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
  let result: string
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || videoStatKey(file.path, opened) !== file.key) throw new Error('Video changed')
    await validateDuplicateFile(file)
    requireCurrentDuplicateRun(run)
    const hash = createHash('sha256')
    if (mode === 'sample') {
      const length = Math.min(file.size, DUPLICATE_SAMPLE_BYTES)
      const buffer = Buffer.alloc(length)
      for (const position of [0, Math.floor((file.size - length) / 2), file.size - length]) {
        let offset = 0
        while (offset < length) {
          await waitForDuplicateResume(run)
          const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset)
          if (!bytesRead) throw new Error('Video changed')
          offset += bytesRead
        }
        hash.update(buffer)
      }
    } else if (file.size > 0) {
      const limit = truncated ? prefixBytes : file.size
      const stream = handle.createReadStream({ autoClose: false, start: 0, end: limit - 1, highWaterMark: 256 * 1024 })
      run.stream = stream
      let bytes = 0
      try {
        for await (const chunk of stream) {
          await waitForDuplicateResume(run)
          bytes += chunk.length
          hash.update(chunk)
        }
        if (bytes !== limit) throw new Error('Video changed')
      } finally {
        run.stream = undefined
      }
    }
    await waitForDuplicateResume(run)
    const after = await handle.stat({ bigint: true })
    if (videoStatKey(file.path, after) !== file.key) throw new Error('Video changed')
    await validateDuplicateFile(file)
    requireCurrentDuplicateRun(run)
    result = hash.digest('hex')
  } finally {
    await handle.close()
  }
  requireCurrentDuplicateRun(run)
  if (!truncated) {
    const entry = { ...cached, [mode === 'sample' ? 'sample' : 'full']: result }
    duplicateHashes.set(file.key, entry)
    hashWriteQueue.set(file.key, entry)
  }
  return result
}

// Antivirus scanners, indexers and network shares briefly lock files that are
// perfectly readable a moment later. Those errors say nothing about the file's
// identity, so they must not delete a valid persisted hash — the next run would
// have to re-hash everything and, worse, report the video as "failed" instead of
// checking it (a false negative).
const TRANSIENT_READ_CODES = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EINTR', 'EMFILE', 'ENFILE', 'ENOMEM', 'EPERM', 'ETIMEDOUT'])
function isTransientReadError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && TRANSIENT_READ_CODES.has(code)
}

async function hashDuplicateFileWithRetry(file: DuplicateFile, run: DuplicateRun, mode: DuplicateHashMode): Promise<string> {
  try {
    return await hashDuplicateFile(file, run, mode)
  } catch (err) {
    if (!isTransientReadError(err)) throw err
    requireCurrentDuplicateRun(run)
    // One short retry clears the usual "scanner still has the handle" window.
    await new Promise(resolve => setTimeout(resolve, 250))
    await waitForDuplicateResume(run)
    requireCurrentDuplicateRun(run)
    return hashDuplicateFile(file, run, mode)
  }
}

function rejectDuplicateFile(run: DuplicateRun, file: DuplicateFile, keepHash = false) {
  if (keepHash) {
    // Transient read failure (scanner lock, SMB hiccup, temporarily denied
    // access): the file itself is fine. Filing it under "failed" would hide it
    // from duplicate groups and report a false negative, and deleting the hash
    // would force a re-read later. Defer it to the next run instead.
    run.deferred.add(file.path)
    return
  }
  run.failed.add(file.path)
  run.processed.add(file.path)
  duplicateHashes.delete(file.key)
  hashWriteQueue.set(file.key, null)
  run.groups = run.groups.map(group => group.filter(member => member.id !== file.id)).filter(group => group.length > 1)
}

// One place that distinguishes the three outcomes of a failed hash: a
// superseded run stops silently, a transient read failure is deferred, and
// anything else is a real failure.
function rejectOnFailure(run: DuplicateRun, file: DuplicateFile, err: unknown): void {
  if (err instanceof DuplicateRunCancelled) throw err
  requireCurrentDuplicateRun(run)
  rejectDuplicateFile(run, file, isTransientReadError(err))
}

async function detectDuplicates(run: DuplicateRun): Promise<void> {
  const confirmed = run.confirmed
  while (run.pendingSizes.size) {
    await waitForDuplicateResume(run)
    const size = run.pendingSizes.values().next().value!
    run.pendingSizes.delete(size)
    const files = run.bySize.get(size)!
    if (files.length < 2) {
      run.processed.add(files[0].path)
      continue
    }
    const bySample = new Map<string, DuplicateFile[]>()
    for (const file of files) {
      try {
        const sample = file.size > DUPLICATE_SAMPLE_BYTES * 3 ? await hashDuplicateFileWithRetry(file, run, 'sample') : 'small'
        requireCurrentDuplicateRun(run)
        const group = bySample.get(sample) || []
        group.push(file)
        bySample.set(sample, group)
      } catch (err) {
        rejectOnFailure(run, file, err)
      }
    }
for (const candidates of bySample.values()) {
      if (candidates.length < 2) {
        run.processed.add(candidates[0].path)
        continue
      }
      // Prefix mode is a prefilter, never a verdict: a truncated digest that
      // is unique within a same-size group proves the full digests differ too
      // (the prefix is part of the full hash input), so those files skip the
      // expensive full read. Only prefix collisions advance to the full
      // SHA-256 comparison — the step the README promises before anything is
      // reported as a confirmed duplicate. Without the setting every file
      // goes straight to the full comparison as before.
      const prefixBytes = duplicatePrefixMb * 1024 * 1024
      const digestOf = new Map<DuplicateFile, string>()
      const pool: DuplicateFile[][] = []
      if (prefixBytes > 0 && candidates.some(file => file.size > prefixBytes)) {
        const byPrefix = new Map<string, DuplicateFile[]>()
        for (const file of candidates) {
          try {
            const digest = await hashDuplicateFileWithRetry(file, run, 'prefix')
            digestOf.set(file, digest)
            const group = byPrefix.get(digest) || []
            group.push(file)
            byPrefix.set(digest, group)
          } catch (err) {
            rejectOnFailure(run, file, err)
          }
        }
        for (const group of byPrefix.values()) pool.push(group)
      } else {
        pool.push(candidates)
      }
for (const group of pool) {
        if (group.length < 2) {
          run.processed.add(group[0].path)
          continue
        }
        for (const file of group) {
          try {
            const prefixDigest = digestOf.get(file)
            // A stored prefix digest must not confirm anything: only a digest
            // that covered the whole file may stand in for the 'full' read,
            // which is exactly the case when the file fits under the prefix
            // limit. Everything larger is re-hashed with mode 'full', which
            // ignores the prefix setting entirely. If that full read fails,
            // the catch below files the video under run.failed — the prefilter
            // digest is never used as a verdict, so a truncated hash can never
            // confirm a duplicate.
            const digest = prefixDigest !== undefined && file.size <= prefixBytes
              ? prefixDigest
              : await hashDuplicateFileWithRetry(file, run, 'full')
            await waitForDuplicateResume(run)
const key = `${file.size}:${digest}`
            const members = confirmed.get(key) || []
            members.push(file)
            confirmed.set(key, members)
            run.processed.add(file.path)
            run.publishedVersion++
            run.groups = [...confirmed.values()]
              .map(members => members.filter(member => !run.failed.has(member.path)))
              .filter(members => members.length > 1)
              .map(members => members.sort((a, b) => compareStableIds(a.id, b.id)))
              .sort((a, b) => compareStableIds(a[0].id, b[0].id))
          } catch (err) {
            rejectOnFailure(run, file, err)
          }
        }
      }
    }
  }
}

function startDuplicateWorker() {
  if (duplicatePaused || duplicateWorker || !duplicateRun || duplicateRun.done) return
  const run = duplicateRun
  duplicateWorker = (async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    requireCurrentDuplicateRun(run)
    await detectDuplicates(run)
  })().catch(() => {
    if (duplicateRun !== run) return
    for (const size of run.scheduledSizes) {
      for (const file of run.bySize.get(size)!) {
        // Deferred files were already given the benefit of the doubt; the
        // worker's own fallback must not turn them into failures.
        if (!run.processed.has(file.path) && !run.deferred.has(file.path)) rejectDuplicateFile(run, file)
      }
    }
    run.pendingSizes.clear()
  }).finally(() => {
    run.done = run.pendingSizes.size === 0
    duplicateWorker = null
    // A replacement waits for cancellation/handle cleanup, never overlaps a reader.
    startDuplicateWorker()
  })
}

function enqueueDuplicateFiles(run: DuplicateRun) {
  for (const file of run.snapshot.files) {
    if (duplicateAllowedIds && !duplicateAllowedIds.has(file.id)) continue
    if ((!duplicateCheckAll && !duplicateRequestedIds.has(file.id)) || run.scheduledSizes.has(file.size)) continue
    run.scheduledSizes.add(file.size)
    run.pendingSizes.add(file.size)
    run.total += run.bySize.get(file.size)!.length
    run.done = false
  }
  if (duplicateCheckAll) {
    for (const rejected of run.snapshot.rejected) {
      if (!run.failed.has(rejected)) {
        run.processed.add(rejected)
        run.failed.add(rejected)
        run.total++
      }
    }
  }
  startDuplicateWorker()
}

// A new generation inherits the client's previous intent and starts its
// buckets here. Called by the refresh route and by the first explicit
// check/scope of a client that only read the pending token; a read never
// restarts hashing as a side effect of being polled.
function scheduleDuplicateSnapshot(snapshot: DuplicateSnapshot): DuplicateRun {
  if (!duplicateRun || duplicateRun.snapshot.signature !== snapshot.signature) {
    cancelDuplicateRun()
    const activeKeys = new Set(snapshot.files.map(file => file.key))
    for (const key of duplicateHashes.keys()) {
      if (!activeKeys.has(key)) duplicateHashes.delete(key)
    }
    const bySize = new Map<number, DuplicateFile[]>()
    for (const file of snapshot.files) {
      if (duplicateAllowedIds && !duplicateAllowedIds.has(file.id)) continue
      const group = bySize.get(file.size) || []
      group.push(file)
      bySize.set(file.size, group)
    }
    duplicateRun = {
      snapshot, generation: uuidv4(), bySize, scheduledSizes: new Set(), pendingSizes: new Set(),
      confirmed: new Map(), groups: [], processed: new Set(), failed: new Set(), deferred: new Set(), total: 0, done: true,
      publishedVersion: 0, validatedVersion: 0,
    }
    duplicateRun.validatedGroups = []
    enqueueDuplicateFiles(duplicateRun)
  }
  return duplicateRun
}

// An explicit check/scope carrying the pending token builds the snapshot here.
// LAN clients have no host page to schedule a run, and a GET must stay a pure
// memory read, so only a user action pays for the library walk.
async function duplicateRunForGeneration(generation: string): Promise<DuplicateRun | null> {
  if (duplicateRun) return duplicateRun.generation === generation ? duplicateRun : null
  if (generation !== duplicatePendingGeneration) return null
  const version = duplicatePathVersion
  const snapshot = await getDuplicateSnapshot(loadData(true).scanPaths)
  // The library changed while indexing: make the client refetch instead of
  // enqueueing ids from a snapshot that no longer exists.
  if (version !== duplicatePathVersion) return null
  const run = scheduleDuplicateSnapshot(snapshot)
  // Keep the token the client submitted, so its follow-up checks (and the
  // generation equality the SPA asserts) stay valid instead of racing a new id.
  run.generation = generation
  return run
}
// --- Routes ---

function emptyDuplicateState() {
  return {
    groups: [] as string[][], running: false, paused: duplicatePaused, processed: 0, total: 0, failed: 0, deferred: 0,
    generation: '', scope: duplicateCheckAll ? 'all' : duplicateAllowedIds ? 'filtered' : 'visible', libraryTotal: 0,
    prefixMb: duplicatePrefixMb,
  }
}

// Everything here comes from memory: the run's counters and the id groups the
// last validation pass admitted. A poll therefore cannot rebuild the
// snapshot, reschedule hashing, or stat a single file.
function duplicateStateForRun(run: DuplicateRun) {
  const failedIds = new Set(run.snapshot.files.filter(file => run.failed.has(file.path)).map(file => file.id))
  // The ids the last validation pass admitted; a republished group view only
  // flips `running`, exactly like the validation pass that used to live here.
  const validated = run.validatedGroups ?? []
  return {
    groups: validated.map(group => group.filter(id => !failedIds.has(id))).filter(group => group.length > 1)
      .sort((a, b) => compareStableIds(a[0], b[0])),
    // A republished group view has not been validated yet: keep reporting the
    // run as active so the client keeps refreshing instead of settling on stale ids.
    running: (!run.done || run.validatedVersion < run.publishedVersion) && !duplicatePaused,
    paused: duplicatePaused,
    processed: run.processed.size,
    total: run.total,
    failed: run.failed.size,
    deferred: run.deferred.size,
    generation: run.generation,
    scope: duplicateCheckAll ? 'all' : duplicateAllowedIds ? 'filtered' : 'visible',
    libraryTotal: run.snapshot.files.length + run.snapshot.rejected.length,
    prefixMb: duplicatePrefixMb,
  }
}

app.get('/api/video-duplicates', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const run = duplicateRun
  // With no run, hand out a bootstrap token instead of an empty generation: the
  // SPA refuses to submit at all on '', which deadlocked LAN clients into never
  // creating the run that would have filled it in.
  res.json({
    success: true,
    data: run ? duplicateStateForRun(run) : { ...emptyDuplicateState(), generation: duplicatePendingGeneration },
  })
})

// The one place that indexes the library, schedules hashing and re-validates
// published groups. A same-origin write, never a read: this work used to ride on
// the unguarded GET, and host-only broke every LAN client.
app.post('/api/video-duplicates/refresh', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Duplicate scanning is only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  try {
    const data = loadData(true)
    syncDuplicatePaths(data.scanPaths)
    const version = duplicatePathVersion
    const snapshot = await getDuplicateSnapshot(data.scanPaths)
    if (version !== duplicatePathVersion) {
      res.json({ success: true, data: emptyDuplicateState() })
      return
    }
    const run = scheduleDuplicateSnapshot(snapshot)
    const publishedGroups = run.groups
    const publishedVersion = run.publishedVersion
    const groups: string[][] = []
    for (const group of publishedGroups) {
      const ids: string[] = []
      for (const file of group) {
        if (duplicateRun !== run) break
        try {
          await validateDuplicateFile(file)
          ids.push(file.id)
        } catch (err) {
          if (duplicateRun === run) rejectDuplicateFile(run, file, isTransientReadError(err))
        }
      }
      if (ids.length > 1) groups.push(ids)
    }
    syncDuplicatePaths(loadData(true).scanPaths)
    if (duplicateRun !== run) {
      res.json({ success: true, data: emptyDuplicateState() })
      return
    }
    run.validatedVersion = publishedVersion
    run.validatedGroups = groups
    res.json({ success: true, data: duplicateStateForRun(run) })
  } catch {
    res.status(500).json({ success: false, error: 'Video duplicates could not be read' })
  }
})
app.post('/api/video-duplicates/check', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Duplicate checks are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2
    || typeof body.generation !== 'string' || !body.generation.length || body.generation.length > 64
    || !(body.all === true || (Array.isArray(body.videoIds) && body.videoIds.length > 0 && body.videoIds.length <= 100
      && body.videoIds.every((id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id))))) {
    res.status(400).json({ success: false, error: 'Provide a generation and 1–100 video IDs, or all: true' })
    return
  }
  syncDuplicatePaths(loadData(true).scanPaths)
  let run: DuplicateRun | null
  try {
    run = await duplicateRunForGeneration(body.generation)
  } catch {
    res.status(500).json({ success: false, error: 'Video duplicates could not be indexed' })
    return
  }
  if (!run) {
    res.status(409).json({ success: false, error: 'The video index changed; refresh before requesting checks' })
    return
  }
  if (body.all === true) {
    duplicateCheckAll = true
    if (duplicateAllowedIds) {
      duplicateAllowedIds = null
      cancelDuplicateRun()
      run = scheduleDuplicateSnapshot(run.snapshot)
    }
  } else {
    const activeIds = new Set(run.snapshot.files.map(file => file.id))
    for (const id of body.videoIds) {
      if (activeIds.has(id) && (!duplicateAllowedIds || duplicateAllowedIds.has(id))) duplicateRequestedIds.add(id)
    }
  }
  enqueueDuplicateFiles(run)
  res.json({ success: true, data: { generation: run.generation } })
})

app.post('/api/video-duplicates/scope', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Duplicate checks are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== (body.resume === true ? 3 : 2)
    || typeof body.generation !== 'string' || !body.generation.length || body.generation.length > 64
    || !Array.isArray(body.videoIds) || body.videoIds.length > 100000
    || !body.videoIds.every((id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id))) {
    res.status(400).json({ success: false, error: 'Provide a generation, up to 100000 video IDs and optional resume: true' })
    return
  }
  syncDuplicatePaths(loadData(true).scanPaths)
  let run: DuplicateRun | null
  try {
    run = await duplicateRunForGeneration(body.generation)
  } catch {
    res.status(500).json({ success: false, error: 'Video duplicates could not be indexed' })
    return
  }
  if (!run) {
    res.status(409).json({ success: false, error: 'The video index changed; refresh before setting the check scope' })
    return
  }
  const activeIds = new Set(run.snapshot.files.map(file => file.id))
  const allowed = new Set<string>(body.videoIds.filter((id: string) => activeIds.has(id)))
  if (!duplicateAllowedIds || allowed.size !== duplicateAllowedIds.size
    || [...allowed].some(id => !duplicateAllowedIds!.has(id))) {
    duplicateAllowedIds = allowed
    duplicateCheckAll = false
    duplicateRequestedIds.clear()
    cancelDuplicateRun()
    run = scheduleDuplicateSnapshot(run.snapshot)
  }
  if (body.resume === true) {
    duplicatePaused = false
    run.resume?.()
    startDuplicateWorker()
  }
  res.json({ success: true, data: { generation: run.generation, paused: duplicatePaused } })
})

app.post('/api/video-duplicates/state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Duplicate checks are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
    || !(typeof body.paused === 'boolean'
      || (Number.isInteger(body.prefixMb) && body.prefixMb >= 0 && body.prefixMb <= MAX_DUPLICATE_PREFIX_MB))) {
    res.status(400).json({ success: false, error: `Provide a paused boolean or a prefixMb integer between 0 and ${MAX_DUPLICATE_PREFIX_MB}` })
    return
  }
  if (typeof body.paused === 'boolean') {
    duplicatePaused = body.paused
    if (!duplicatePaused) {
      duplicateRun?.resume?.()
      startDuplicateWorker()
    }
  } else {
    const prefixMb = normalizeDuplicatePrefixMb(body.prefixMb)
    if (prefixMb !== duplicatePrefixMb) {
      duplicatePrefixMb = prefixMb
      persistSettingScalar(DUPLICATE_PREFIX_SETTING, duplicatePrefixMb)
      // Confirmed groups were computed under the old comparison depth; rebuild
      // the run so later polls see a new generation. Snapshot metadata is
      // unaffected and stays cached.
      cancelDuplicateRun()
    }
  }
  res.json({ success: true, data: { paused: duplicatePaused, prefixMb: duplicatePrefixMb } })
})

export { syncDuplicatePaths, isInsideVideoRoot, videoStatKey, scanPathsKey, validateDuplicateFile, cancelDuplicateRun }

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
  const run = duplicateRun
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
  if (process.platform !== 'win32') {
    res.status(501).json({ success: false, error: 'Recycle bin deletion is only supported on Windows' })
    return
  }
  const keeper = videos.find(video => video.id === keepVideoId)!
  const donors = videos.filter(video => video.id !== keepVideoId)

  // Merge first: the donors' contributions must already sit on the keeper
  // when the purge wipes the donor rows.
  const data = loadData()
  for (const donor of donors) mergeDuplicateData(data, keeper.id, donor.id, migrate)

  try {
    await deleteToRecycleBin(donors.map(video => path.resolve(video.path)))
  } catch (err) {
    reloadData()
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle bin deletion failed' })
    return
  }

  const deleted: string[] = []
  const kept: Array<{ id: string; error: string }> = []
  const snapshot = readLibrarySnapshotRows()
  let snapshotChanged = false
  // Same presence proof as the batch-delete route: a donor that Windows really
  // deleted (full-bin dialog answered with Yes) must not get a restorable
  // record. A donor is redundant by definition, so an unverified one is simply
  // purged without a trash entry.
  let verified: boolean[]
  try {
    verified = await verifyInRecycleBinBatch(donors.map(donor => ({ name: donor.name, size: donor.size })))
  } catch {
    verified = donors.map(() => false)
  }
  try {
    withDbTransaction(() => {
      for (const [index, donor] of donors.entries()) {
        if (fs.existsSync(donor.path)) {
          kept.push({ id: donor.id, error: 'file still exists (locked or cancelled)' })
          continue
        }
        deleted.push(donor.id)
        if (verified[index]) stashDeletedVideo(data, donor)
        purgeVideoData(data, donor.id)
        if (snapshot[donor.id]) { delete snapshot[donor.id]; snapshotChanged = true }
      }
      if (snapshotChanged) saveLibrarySnapshot(snapshot)
    })
  } catch (err) {
    reloadData()
    const restored = await Promise.all(donors.map(donor =>
      restoreFromRecycleBin(donor.name, donor.size, path.resolve(donor.path)).catch(() => false)))
    res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : 'Resolving duplicates failed',
      data: { restoredFiles: restored.filter(Boolean).length },
    })
    return
  }
  invalidateScanCache()
  res.json({ success: true, data: { kept: keeper.id, deleted, keptFiles: kept } })
})