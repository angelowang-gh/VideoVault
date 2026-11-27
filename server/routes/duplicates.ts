import fs from 'fs'
import { createHash } from 'crypto'
import { app } from '../app'
import { v4 as uuidv4 } from 'uuid'
import { loadData, getSettingValue, persistSettingScalar } from '../core/data'
import { isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { compareStableIds } from './people'
import { DUPLICATE_PREFIX_SETTING, MAX_DUPLICATE_PREFIX_MB, normalizeDuplicatePrefixMb,
  duplicateHashes, lookupCachedHashes, hashWriteQueue } from './duplicates/hash-cache'
import { isInsideVideoRoot, videoStatKey, scanPathsKey, validateDuplicateFile, scanDuplicateSnapshot } from './duplicates/snapshot'
import { registerDuplicateResolveRoute } from './duplicates/resolve'
import type { DuplicateFile, DuplicateSnapshot } from './duplicates/snapshot'

// Public surface stays here: server/index.ts and routes/library.ts keep
// importing these names from './duplicates' exactly as before.
export { flushHashWrites } from './duplicates/hash-cache'
export type { DuplicateFile, DuplicateSnapshot } from './duplicates/snapshot'

// --- Read-only duplicate detection: run state, hashing engine and routes ---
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
let duplicatePrefixMb = normalizeDuplicatePrefixMb(getSettingValue<number>(DUPLICATE_PREFIX_SETTING, 0))
let duplicatePathsKey = ''
let duplicatePathVersion = 0
// Generation handed to a client while no run exists. It carries no snapshot and
// costs no I/O, but lets an explicit check/scope bootstrap the first run;
// before this, only the host-only refresh could ever create one.
let duplicatePendingGeneration = uuidv4()
let duplicateRun: DuplicateRun | null = null
let duplicateWorker: Promise<void> | null = null
let duplicateSnapshotJob: { version: number; promise: Promise<DuplicateSnapshot> } | null = null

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

function getDuplicateSnapshot(scanPaths: string[]): Promise<DuplicateSnapshot> {
  if (duplicateSnapshotJob?.version === duplicatePathVersion) return duplicateSnapshotJob.promise
  // Share metadata traversal across simultaneous polls; no media is read by the request.
  const version = duplicatePathVersion
  const job = { version, promise: scanDuplicateSnapshot(scanPaths, () => version === duplicatePathVersion) }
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
// The route itself lives in ./duplicates/resolve; it reads the current run
// through this getter so all mutable detection state stays in this module.
registerDuplicateResolveRoute(() => duplicateRun)
