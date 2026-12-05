import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import express from 'express'
import { app, PORT } from './app'
import {
  loadData, backupDatabaseFile, listDbBackups, closeDatabase, getState,
  readLibrarySnapshotRows, execSql, selectSql, reloadData, resetBackupCheckGate, seedState,
  listDatabaseBackupsDetailed, restoreDatabaseBackup, stopWalCheckpointTimer,
  registerBackgroundWriters, DB_FILE, DATA_DIR, collectCacheStats, resetCacheStatsMemo, peekCacheStats,
  waitForPendingAutoBackup, enableBackgroundBackupScrub, checkScheduledBackup,
} from './core/data'
import { syncLibraryWatchers, closeLibraryWatchers, markProductionListening, verifyCopiedFile, getScanFreshnessStamp } from './core/scan'
import { HLS_DIR } from './core/paths'
import { cleanupStaleHlsDirs, killAllHlsTranscodes, markShutdown, setHlsIdleMs, setHlsPrewarmIdleMs, stopAllHlsJobs, waitHlsIdle, waitMediaJobsIdle, enforceDerivedCacheLimit, restoreConvertQueue, remuxToMp4, runTranscode } from './routes/stream'
import { startDlna, stopDlna } from './routes/dlna'
import { flushHashWrites } from './routes/duplicates'
import { planLiveTranscode, planLiveLadder, planLadderTiers } from './routes/stream'
import { convertFailures } from './routes/stream/convert'
import { seedEncoderProbeForTests, resetEncoderProbeForTests, probeEncoders, cachedEncoders, hasSettledEncoderProbe, probeFilterSupport, setFilterProbeRetryTtlForTests } from './core/transcode-plan'
import { acquireFfmpegSlot, releaseFfmpegSlot, deferFfmpegLaunch, terminateAllFfmpeg, suspendFfmpegLaunch, drainFfmpeg, activeFfmpegCount, recordDecodeFailure, isDecodeFailureCached, decodeFailureTtlMs, FFMPEG_MAX_CONCURRENT, FFMPEG_BACKGROUND_LIMIT, parseProbeOutput } from './core/media'
import { __subtitleTest } from './core/subtitles'
import { hasPassword, __resetInMemoryState as resetAuthInMemoryState } from './core/auth'
import { BIND_LOOPBACK } from './core/server-config'
import { shouldBindLoopback, exposureMode, registerLanBindingListener } from './core/exposure'
import { verifyBuildFingerprint, describeBuild } from './core/build-info'
import { startFacePipeline, stopFacePipeline, drainFacePipeline, __setFaceEngineForTests, __resetFaceQueueForTests, analyzeFrames, removeFacesOfVideo, getFacePipelineStatus, setFacePipelinePaused, configureFacePipeline, isWithinNightWindow, getNightWindow, reanalyzeFaces, isAcceptableFaceDetection, resumeInterruptedFaceJob } from './core/face-pipeline'
import { startMetaBackfill, stopMetaBackfill, drainMetaBackfill, getMetaBackfillStatus, __drainMetaBackfillForTests, __resetMetaBackfillForTests } from './core/meta-backfill'
import {
  startOnlineMetadataMatch, applyOnlineMetadataMatch, getOnlineMetadataStatus, getOnlineMetadataProposals,
  __runOnlineMetadataMatchForTests, __runOnlineMetadataApplyForTests, __resetOnlineMetadataForTests,
  __onlineMetadataTestState, __setPosterFetcherForTests, deriveMetadataQuery, mergeCandidateFields,
} from './core/metadata-online'
import {
  __setMetadataProviderForTests, __resetMetadataProviderForTests, scoreCandidate, rankCandidates,
  createTmdbProvider,
} from './core/metadata-provider'
import { facePoseMetrics, alignedSharpness } from './core/face-engine'
import { isUserNamedCluster, planClusterMerges, nextPersonName } from './core/face-recluster'
import { logError, logInfo, installLogFile } from './core/logger'
import { warmRecycleBinUsage } from './core/recycle'

// Route modules register their handlers on import; the order mirrors the
// original single-file registration order.
import './routes/library'
import { completeInterruptedBatchOps } from './routes/library'
import { __countsComputationsForTests, restoreInterruptedCacheRebuild } from './routes/library'
import { journalBatchDelete, journalBatchMove } from './routes/batch-ops'
import './routes/duplicates'
import './routes/meta'
import './routes/collections'
import './routes/watch'
import './routes/profiles'
import './routes/saved-filters'
import './routes/local-metadata'
import './routes/metadata-online'
import './routes/trash'
import './routes/people'
import { __mergeSuggestionsTest } from './routes/people'
import './routes/people-orphans'
import './routes/stream'
import './routes/backup'
import './routes/dlna'
import './routes/auth'
import './routes/health'
import './routes/observability'
import './routes/diagnostics'
import './routes/online-subtitles'
import { shareGrantCount } from './routes/share'

// The packaged app is normally launched without a terminal, so stdout-only
// logs vanish exactly when an overnight failure needs them. File logging is
// installed only once the process actually owns the port (see onListening):
// the test harness stubs listen and asserts that loading the server writes
// nothing but the database, and a log file would violate that contract.

// --- API error envelope ---
// Registered after every route, so a handler that throws lands here instead of
// Express's default HTML error page. The client's api.ts can only degrade an
// HTML body to "Request failed (500)", which throws away the real reason; a
// JSON envelope keeps it visible in the UI and in the request log.
app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  const isApi = req.path.startsWith('/api') || req.path.startsWith('/video-stream')
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
      ? (err as { statusCode: number }).statusCode
      : 500
  const message = err instanceof Error ? err.message : String(err)
  logError(`${req.method} ${req.originalUrl} failed:`, err)
  if (!isApi) { next(err); return }
  if (res.headersSent) return
  // body-parser's own rejections are user-facing facts, not server faults.
  const type = (err as { type?: string })?.type
  const detail = type === 'entity.too.large' ? 'Request body too large'
    : type === 'entity.parse.failed' ? 'Request body is not valid JSON'
      : message || 'Internal server error'
  res.status(status).json({ success: false, error: detail })
})

// --- Production static hosting ---
// `npm start` builds the client (tsc -b && vite build) and serves dist/ from
// Express so daily use does not need the vite dev server on :5173. In dev the
// client comes from vite itself and dist may not exist — skip static hosting
// entirely in that case.
const DIST_DIR = path.join(process.cwd(), 'dist')
const servingDist = fs.existsSync(path.join(DIST_DIR, 'index.html'))
if (servingDist) {
  // Vite content-hashes files under assets/, so they are safe to cache forever.
  app.use('/assets', express.static(path.join(DIST_DIR, 'assets'), { maxAge: '365d', immutable: true }))
  app.use(express.static(DIST_DIR, { index: false }))
  // Unmatched API paths must stay JSON for API clients, not fall into the SPA.
  app.use('/api', (_req, res) => {
    res.status(404).json({ success: false, error: 'Not found' })
  })
  // SPA fallback: client-side routes like /video/:id all return index.html.
  app.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache')
    res.sendFile(path.join(DIST_DIR, 'index.html'))
  })
}

// --- Single-instance lock ---
// Two servers sharing one database corrupt WAL state, fight over the same
// derived-cache directories and silently answer on whichever port was free.
// The pid file next to the database makes the second start fail with a clear
// message. The check runs at module load, BEFORE the HLS sweep and the
// background pipelines below: those clean up what looks like leftovers, and a
// duplicate start must never treat the running instance's live transcode
// directories as garbage on its way out.
const INSTANCE_LOCK_FILE = path.join(DATA_DIR, 'server.lock')
// The owner refreshes the file's mtime every minute. A lock older than this
// belongs to a process that died without cleaning up — or to a pid the OS has
// since handed to something else, which would otherwise block startup forever.
const INSTANCE_LOCK_STALE_MS = 10 * 60 * 1000
const INSTANCE_LOCK_BEAT_MS = 60 * 1000
// This process's start time, used to tell "our lock" from one a previous
// process with the same (recycled) pid left behind.
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000
let instanceLockHeartbeat: NodeJS.Timeout | null = null
// The descriptor of the lock file this process created with the atomic 'wx'
// open. Holding it proves ownership beyond the pid field, and closing it in
// release keeps Windows from refusing the delete.
let instanceLockFd: number | null = null

interface InstanceLockRecord { pid: number; startedAt: number | null }

// Thrown by the availability check and by the atomic acquire. The entry point
// decides what to do (exit with a message); a tool that merely imports this
// module is no longer killed by the load-time check.
class InstanceLockError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InstanceLockError'
  }
}

function readInstanceLock(): InstanceLockRecord | null {
  try {
    const raw = fs.readFileSync(INSTANCE_LOCK_FILE, 'utf8').trim()
    if (!raw) return null
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown }
      const pid = Number(parsed.pid)
      const startedAt = Number(parsed.startedAt)
      if (!Number.isInteger(pid) || pid <= 0) return null
      return { pid, startedAt: Number.isFinite(startedAt) ? startedAt : null }
    }
    // Locks written by older builds are a bare pid with no start time.
    const legacy = Number(raw)
    return Number.isInteger(legacy) && legacy > 0 ? { pid: legacy, startedAt: null } : null
  } catch {
    return null // no lock file yet — first start
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function lockHeldByLiveOwner(record: InstanceLockRecord): boolean {
  if (record.pid === process.pid) {
    // Ours, unless the OS recycled our pid for a previous process: the
    // recorded start time then differs from this process's own.
    return record.startedAt !== null && Math.abs(record.startedAt - PROCESS_STARTED_AT) <= 5000
  }
  if (!isProcessAlive(record.pid)) return false
  // A live pid alone proves nothing after pid reuse. Only the owner refreshes
  // the mtime, so an old file means the number now belongs to someone else.
  try {
    return Date.now() - fs.statSync(INSTANCE_LOCK_FILE).mtimeMs <= INSTANCE_LOCK_STALE_MS
  } catch {
    return false
  }
}

function findOtherInstance(): InstanceLockRecord | null {
  const record = readInstanceLock()
  return record && record.pid !== process.pid && lockHeldByLiveOwner(record) ? record : null
}

// Read-only: never writes, so the VM test harness still loads the server
// without creating a lock file. Throws instead of exiting — the caller owns
// the decision, and importers are not killed by a lock they do not manage.
function assertInstanceAvailable(): void {
  const other = findOtherInstance()
  if (other) throw new InstanceLockError(`VideoVault is already running (pid ${other.pid})`)
}

// The load-time check exists so a duplicate start never runs the stale-cache
// sweep below against the live instance's directories. It runs only when this
// file is the entry point: an imported module (tooling, tests) must load
// cleanly while a server holds the data directory.
const isEntryPoint = typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module
if (isEntryPoint) {
  try {
    assertInstanceAvailable()
  } catch (err) {
    if (!(err instanceof InstanceLockError)) throw err
    console.error(`[startup] ${err.message} — refusing to start a second instance on the same data directory.`)
    process.exit(1)
  }
}

function writeInstanceLock(): void {
  const fd = fs.openSync(INSTANCE_LOCK_FILE, 'wx')
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: PROCESS_STARTED_AT }))
  } catch (err) {
    // Do not leave an empty lock behind that a later start would have to
    // reason about.
    try { fs.closeSync(fd) } catch { /* already closed */ }
    try { fs.rmSync(INSTANCE_LOCK_FILE, { force: true }) } catch { /* raced away */ }
    throw err
  }
  instanceLockFd = fd
}

function acquireInstanceLock(): void {
  // Re-check after the port is ours: another start may have claimed the data
  // directory between module load and listening.
  const other = findOtherInstance()
  if (other) throw new InstanceLockError(`VideoVault is already running (pid ${other.pid})`)
  try {
    // 'wx' is the atomic check-and-create: two concurrent starts cannot both
    // pass the check above and then both write a lock.
    writeInstanceLock()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      // A read-only data directory already fails loudly elsewhere; never let
      // the lock itself prevent serving.
      console.error('[startup] could not write the instance lock file:', err)
      return
    }
    // The file appeared between our check and the open. It is either a live
    // owner or stale leftover; only a stale one may be replaced.
    const record = readInstanceLock()
    if (record && lockHeldByLiveOwner(record)) {
      throw new InstanceLockError(`VideoVault is already running (pid ${record.pid})`)
    }
    let freshEmpty = false
    try {
      // A just-created lock can be momentarily empty while its owner writes
      // the record; treat a young empty file as a conflict, not as garbage.
      freshEmpty = !record && Date.now() - fs.statSync(INSTANCE_LOCK_FILE).mtimeMs < 10000
    } catch { /* vanished — retry below */ }
    if (freshEmpty) {
      throw new InstanceLockError('Another VideoVault instance is starting on this data directory')
    }
    try { fs.rmSync(INSTANCE_LOCK_FILE, { force: true }) } catch { /* raced away */ }
    try {
      writeInstanceLock()
    } catch (retryErr) {
      if ((retryErr as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new InstanceLockError('Another VideoVault instance is starting on this data directory')
      }
      console.error('[startup] could not write the instance lock file:', retryErr)
      return
    }
  }
  if (!instanceLockHeartbeat) {
    instanceLockHeartbeat = setInterval(() => {
      // Never refresh a file that no longer carries our record: a leftover
      // lock from another start must not be kept alive by our heartbeat.
      const record = readInstanceLock()
      if (!record || record.pid !== process.pid || record.startedAt !== PROCESS_STARTED_AT) {
        if (instanceLockHeartbeat) {
          clearInterval(instanceLockHeartbeat)
          instanceLockHeartbeat = null
        }
        return
      }
      try {
        const now = new Date()
        fs.utimesSync(INSTANCE_LOCK_FILE, now, now)
      } catch { /* the lock was removed — release is a no-op anyway */ }
    }, INSTANCE_LOCK_BEAT_MS)
    instanceLockHeartbeat.unref?.()
  }
}

function releaseInstanceLock(): void {
  if (instanceLockHeartbeat) {
    clearInterval(instanceLockHeartbeat)
    instanceLockHeartbeat = null
  }
  const ownedFd = instanceLockFd
  instanceLockFd = null
  if (ownedFd !== null) {
    try { fs.closeSync(ownedFd) } catch { /* already closed */ }
  }
  // Only the owner may remove the file: a refused duplicate start (or a crash
  // between the check and the write) must never delete the running instance's
  // lock. The pid check is what makes release safe to call unconditionally.
  const record = readInstanceLock()
  if (!record || record.pid !== process.pid) return
  try { fs.rmSync(INSTANCE_LOCK_FILE, { force: true }) } catch { /* already gone */ }
}

// The wiped stale directories are also the fingerprint of orphaned ffmpeg
// writers, remembered for the post-listen sweep.
const staleHlsDirs = cleanupStaleHlsDirs()
// Bring the derived caches back under the configured capacity once the server
// actually owns the port (see onListening). Running it at module load meant the
// asynchronous walk could still be touching directories while a test (or a
// just-started server) was serving requests.
// A database restore swaps the handle under the background writers: stop them
// and let the in-flight chunk settle first, then resume. They persist through
// data.ts, which cannot import them without a cycle — so the pair is wired in
// here, where both sides are already loaded.
registerBackgroundWriters({
  suspend: async () => {
    stopFacePipeline()
    stopMetaBackfill()
    await Promise.all([drainFacePipeline(QUEUE_DRAIN_MS), drainMetaBackfill(QUEUE_DRAIN_MS)])
  },
  resume: () => {
    startFacePipeline()
    startMetaBackfill()
  },
})
// The face pipeline is server-owned: it keeps draining (and pauses only when
// explicitly asked) regardless of any browser tab.
startFacePipeline()
// Same for the metadata backfill: duration/resolution/codec coverage reaches
// 100% without any user action and stays there as files come and go.
startMetaBackfill()

// A background-heavy process must not die silently on an unhandled rejection:
// Node's default is to terminate, which leaves nothing but a vanished service.
// Log with a timestamp and keep serving — the loops this server runs (face
// pipeline, metadata backfill) are explicitly retryable, and both now guard
// their own ticks, so reaching this handler means something unexpected.
// The node:test runner owns these signals in tests, so leave them alone there.
if (!process.env.NODE_TEST_CONTEXT) {
  process.on('unhandledRejection', reason => {
    logError('unhandled rejection:', reason)
  })
  process.on('uncaughtException', err => {
    logError('uncaught exception:', err)
  })
}

// ffmpeg children must not outlive the server — a still-running transcode
// would keep writing into a directory the next startup wipes as stale.
process.on('exit', () => {
  killAllHlsTranscodes()
  terminateAllFfmpeg()
  stopDlna()
  releaseInstanceLock()
})

// 'exit' only runs on a graceful Node shutdown. Ctrl+C and SIGTERM used to
// force an immediate exit: in-flight requests died mid-answer, every ffmpeg
// child beyond the live HLS transcodes survived, and the database was neither
// checkpointed nor closed. A signal now runs shutdown() below; a second signal
// force-exits, and the drain deadline bounds a wedged step. A force kill
// (taskkill /F) cannot run any handler at all — the orphan sweep in the listen
// callback reaps what that leaves behind.
// The whole sequence must fit the platform's stop grace — Windows services and
// `docker stop` default to ~10s, and a force-kill past it loses exactly the
// database close this drain exists for. The budget therefore stays under 8s:
// HTTP drain (3.5s) + queue drains (2.5s, face and meta in parallel) + the
// ffmpeg drain (1.5s). VIDEOVAULT_SHUTDOWN_DRAIN_MS overrides the HTTP window
// for deployments that need longer for in-flight requests (streams, exports).
const SHUTDOWN_DRAIN_MS = (() => {
  const override = Number(process.env.VIDEOVAULT_SHUTDOWN_DRAIN_MS)
  return Number.isInteger(override) && override >= 0 ? override : 3500
})()
const QUEUE_DRAIN_MS = 2500
const FFMPEG_DRAIN_MS = 1500
let signalShutdownStarted = false

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
  process.on(signal, () => {
    if (signalShutdownStarted) { process.exit(1); return }
    signalShutdownStarted = true
    console.log(`[${signal}] shutting down: draining requests, then media, queues and database`)
    shutdown().catch(err => {
      console.error('[shutdown] failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    })
  })
}

async function shutdown(): Promise<void> {
  // Per-phase timing answers "where did the shutdown get stuck?" — the drain
  // used to log only its start and end, so a wedged queue was indistinguishable
  // from a slow HTTP drain.
  const shutdownStartedAt = Date.now()
  let phaseStartedAt = shutdownStartedAt
  const phaseDone = (name: string): void => {
    const now = Date.now()
    logInfo(`[shutdown] ${name} finished in ${now - phaseStartedAt}ms`)
    phaseStartedAt = now
  }
  // 1. Stop accepting new connections and give in-flight requests a bounded
  // window; keep-alive sockets would hold server.close() open forever, so the
  // deadline drops whatever is still open.
  await new Promise<void>(resolve => {
    httpServer.close(() => resolve())
    const timer = setTimeout(() => { httpServer.closeAllConnections(); resolve() }, SHUTDOWN_DRAIN_MS)
    timer.unref?.()
  })
  phaseDone('http drain')
  // 2. Stop the tickers and background queues FIRST, then let whatever is in
  //    flight settle while the database is still open: an in-flight face
  //    analysis or probe writes its verdict and meta through real handles
  //    instead of feeding the job journal. The two queues are independent
  //    subsystems, so they settle in parallel — serially they used to push
  //    the whole sequence past the platform's stop grace. The deadlines bound
  //    a long pass; whatever is unfinished is replayed by the startup resume
  //    paths (launches attempted after the suspension resolve as cancelled,
  //    which persists nothing).
  markShutdown()
  suspendFfmpegLaunch()
  stopFacePipeline()
  stopMetaBackfill()
  stopWalCheckpointTimer()
  await Promise.all([
    drainFacePipeline(QUEUE_DRAIN_MS),
    drainMetaBackfill(QUEUE_DRAIN_MS),
  ])
  phaseDone('background queue drain')
  // 3. Now kill the remaining ffmpeg children (live HLS transcode first —
  //    its job is marked abandoned so the close handler cannot relaunch —
  //    then every other ffmpeg job) and wait (bounded) for their close
  //    callbacks to release the pool and settle.
  killAllHlsTranscodes()
  terminateAllFfmpeg()
  await drainFfmpeg(FFMPEG_DRAIN_MS)
  phaseDone('ffmpeg drain')
  // 4. Flush and discovery.
  flushHashWrites()
  closeLibraryWatchers()
  stopDlna()
  phaseDone('flush and discovery')
  // 5. Database: final WAL checkpoint and handle release.
  closeDatabase()
  phaseDone('database close')
  logInfo(`[shutdown] complete in ${Date.now() - shutdownStartedAt}ms`)
  // 6. The 'exit' hook above re-runs the idempotent kills on the way out.
  process.exit(0)
}

// A previous run that died by force can leave ffmpeg processes still encoding
// into this installation's HLS cache directory. Kill any whose command line
// references it, scoped to our own directory and to orphans only (parent
// process already gone) so a live server's own transcodes are never touched.
// Runs once the listener is up — never in the test harness, which stubs
// app.listen — and never delays serving.
function sweepOrphanFfmpeg(staleHlsDirs: number): void {
  // Stale directories are the fingerprint of a force-killed run with active
  // transcodes; a clean shutdown leaves none, so a clean boot spends nothing.
  if (staleHlsDirs === 0) return
  if (process.platform !== 'win32') return
  const pattern = HLS_DIR.replace(/'/g, "''")
  const sweep = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe'\" | "
    + `Where-Object { $_.CommandLine -like '*${pattern}*' -and -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue) } | `
    + 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force }',
  ], { windowsHide: true, stdio: 'ignore' })
  sweep.on('error', () => { /* no PowerShell or blocked — the directory sweep at boot still cleans the cache */ })
  sweep.unref?.()
}

// VIDEOVAULT_BIND=loopback keeps every other machine from even connecting —
// the strictest stance for a host-only deployment. The handle is retained:
// the signal handler drains through httpServer.close() before closing the
// database behind it.
const onListening = () => {
  // Only a process that actually owns the port may claim the data directory.
  // The conflict check already ran at module load; the file is written here so
  // the test harness — which stubs app.listen and asserts that loading the
  // server writes nothing but the database — never creates it.
  try {
    acquireInstanceLock()
  } catch (err) {
    if (!(err instanceof InstanceLockError)) throw err
    // Another instance won the race between module load and listen. Stop
    // serving rather than run two processes against one database.
    console.error(`[startup] ${err.message} — refusing to start a second instance on the same data directory.`)
    httpServer.close()
    process.exit(1)
  }
  markProductionListening()
  enableBackgroundBackupScrub()
  // Now that this process owns the data directory, mirror every console line
  // into rotated files under data/logs/. Must come after the lock/ownership
  // check so a refused second instance never writes logs into a live install.
  installLogFile()
  // Bound the transcode caches without the orphan sweep (which probes every
  // scan root): the deferred pass below completes it once health checks warm.
  void enforceDerivedCacheLimit({ skipOrphans: true }).catch(err => console.error('[cache-evict]', err))
  // Finish the cache pass the boot skipped. By now the server is serving and
  // the watchers have warmed the health cache, so a slow share costs one
  // background stall instead of a dead startup.
  setTimeout(() => {
    // Asynchronous walk: once this used to block the whole event loop for the
    // duration of a full cache scan, freezing every request already being
    // served (video streams included) 15s after startup.
    void enforceDerivedCacheLimit().catch(err => console.error('[cache-evict]', err))
  }, 15_000).unref()
  // The daily snapshot also has a write-triggered gate, which by definition
  // never fires on a library nobody touches. A cheap hourly check covers the
  // idle case; the gate itself still enforces the 24h interval.
  setTimeout(() => checkScheduledBackup(), 60_000).unref()
  setInterval(() => checkScheduledBackup(), 60 * 60 * 1000).unref()
  // A force-killed run leaves its queues in an in-memory void. Three
  // subsystems keep a small journal for exactly this moment; the rest
  // recover on their own and deliberately have none: HLS/remux progress is
  // request-scoped (the next playback re-plans it), meta-backfill re-derives
  // its pending set on every tick, and duplicate scans restart from a first
  // client request. Order matters only in that the queue resume happens after
  // markProductionListening so its jobs see production state.
  restoreConvertQueue()
  resumeInterruptedFaceJob()
  restoreInterruptedCacheRebuild()
  // A batch delete/move interrupted between its file mutations and its
  // database commit is finished here, before anything watches the folders.
  completeInterruptedBatchOps()
  sweepOrphanFfmpeg(staleHlsDirs)
  // Count what the recycle bins hold while nobody is waiting on it: the
  // quota precheck of the session's first delete would otherwise pay for it.
  warmRecycleBinUsage()
  // Restarts must resume watching the configured folders without waiting for
  // a first client request; resyncs afterwards are no-op key comparisons.
  syncLibraryWatchers(loadData(true).scanPaths)
  // Advertise the DLNA MediaServer once the HTTP side is actually serving —
  // renderers that discover it will immediately fetch device.xml. Off by
  // setting; the switch route starts/stops it live. A set access password
  // pins DLNA off: the protocol has no way to authenticate a renderer.
  if (loadData().dlnaEnabled !== false) {
    if (hasPassword()) {
      console.log('[auth] access password is on — DLNA sharing stays disabled (the protocol cannot authenticate)')
    } else {
      startDlna()
    }
  }
  const buildLabel = describeBuild()
  console.log(servingDist
    ? `VideoVault running at http://localhost:${PORT} (production, serving dist/${buildLabel ? `, ${buildLabel}` : ''})`
    : `VideoVault API server running at http://localhost:${PORT}`)
}

// A packaged install ships a pre-built dist/ and a build-info.json listing its
// hashes. Serving a dist/ from another build silently keeps stale non-hashed
// assets (sw.js, icons) alive, so a mismatch is a hard startup failure rather
// than a warning. Source checkouts have no manifest and skip this entirely.
const buildFingerprint = verifyBuildFingerprint()
if (!buildFingerprint.ok) {
  console.error(`[startup] ${buildFingerprint.reason}`)
  process.exit(1)
}

// --- Exposure policy ---
// A fresh install has no access password, so it must not answer on the LAN by
// default: loopback until the user sets a password or explicitly trusts the
// network (see core/exposure). The decision is persisted, so the choice
// survives restarts, and changing it at runtime moves the listener instead of
// waiting for a restart.
const initialBindLoopback = shouldBindLoopback(hasPassword())
let boundLoopback = initialBindLoopback

function createHttpServer(loopback: boolean, onReady: () => void) {
  return loopback ? app.listen(PORT, '127.0.0.1', onReady) : app.listen(PORT, onReady)
}

function attachListenErrorHandler(server: ReturnType<typeof createHttpServer>, initial: boolean): void {
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[startup] port ${PORT} is already in use — another VideoVault (or another program) is listening there. Set PORT to use a different port.`)
    } else {
      console.error('[startup] HTTP server failed:', err)
    }
    if (initial) {
      releaseInstanceLock()
      process.exit(1)
    }
    // A rebind failed (another program grabbed the wildcard address, or the
    // firewall refused it). Stay reachable from this machine instead of
    // leaving the app with no listener at all.
    logError('[security] re-binding the listener failed; falling back to 127.0.0.1')
    if (!boundLoopback) {
      boundLoopback = true
      try {
        httpServer = createHttpServer(true, () => logInfo('[security] listener is bound to 127.0.0.1 only'))
        attachListenErrorHandler(httpServer, false)
      } catch (fallbackErr) {
        logError('[security] loopback fallback failed:', fallbackErr)
      }
    }
  })
}

let httpServer = createHttpServer(initialBindLoopback, onListening)
attachListenErrorHandler(httpServer, true)

function rebindListener(loopback: boolean): void {
  if (loopback === boundLoopback) return
  // The test harness replaces app.listen with a stub that returns the Express
  // app; there is no real socket to move.
  if (typeof httpServer.close !== 'function') {
    boundLoopback = loopback
    return
  }
  const previous = httpServer
  boundLoopback = loopback
  // The request that changed the decision is still writing its response over
  // this listener; moving it synchronously would cut that response off.
  setTimeout(() => {
    // close() waits for connections, including keep-alive sockets that would
    // otherwise hold it open until their idle timeout.
    try { previous.closeAllConnections() } catch { /* older runtime */ }
    previous.close(() => {
      httpServer = createHttpServer(loopback, () => {
        logInfo(`[security] listener now ${loopback ? 'bound to 127.0.0.1 only' : 'accepting connections from the LAN'}`)
      })
      attachListenErrorHandler(httpServer, false)
    })
  }, 250)
}

registerLanBindingListener(rebindListener)

if (BIND_LOOPBACK) {
  console.log('[security] VIDEOVAULT_BIND=loopback — only this machine can connect.')
} else if (exposureMode(hasPassword()) === 'loopback') {
  console.warn('[security] no access password and no explicit LAN trust — listening on 127.0.0.1 only. '
    + 'Set a password or trust this network in the app, or start with VIDEOVAULT_TRUST_LAN=1, to allow other devices.')
} else if (!hasPassword()) {
  console.warn('[security] LAN access is explicitly trusted without an access password — every device on this network can browse and edit the library.')
}

// Flush pending WAL content and release the file handle. Exported for the
// VM-based test harness, which must close the database before deleting the
// temporary fixture directory (Windows keeps open files locked).
if (typeof module !== 'undefined' && module && typeof (module as { exports?: Record<string, unknown> }).exports === 'object') {
  ;(module as { exports: Record<string, unknown> }).exports.__closeDatabase = closeDatabase
  ;(module as { exports: Record<string, unknown> }).exports.__test = {
    backupDatabaseFile, listDbBackups, closeDatabase,
    getState,
    // Pure fs helper: the cross-drive copy verifier, unit-tested without a
    // second drive (verifyCopiedFile itself is device-independent).
    verifyCopiedFile,
    // Decode-failure TTL test hook: plant a short-TTL mark and watch it age
    // out (the probe-timeout path is a 5-minute cache, not a day-long badge).
    recordDecodeFailure, isDecodeFailureCached, decodeFailureTtlMs,
    // Batch-op journal hooks: plant the interrupted states the startup
    // recovery finishes, without hand-writing the journal file format.
    journalBatchDelete, journalBatchMove,
    completeBatchOps: completeInterruptedBatchOps,
    getSnapshot: () => readLibrarySnapshotRows(),
    // Raw escape hatch for test fixtures that must plant values JSON cannot
    // carry (e.g. Infinity descriptors), followed by a memory reload.
    exec: execSql,
    // Read escape hatch for tests that must verify persisted rows (hash cache).
    select: selectSql,
    // Share-link grant table size: memory-bounding tests watch it shrink.
    shareGrantCount,
    // Signature/freshness probe: lets a test assert that an unreadable nested
    // folder does not thrash the scan cache between requests.
    getScanFreshnessStamp,
    reload: reloadData,
    // Simulates time passing so a persist re-evaluates the daily backup gate,
    // then waits for the asynchronous snapshot it launches.
    resetBackupCheckGate,
    waitForPendingAutoBackup,
    // Test seeding: replaces every table and the in-memory state in one
    // transaction, like an import. Values JSON cannot represent (Infinity)
    // are normalized exactly like a real restart would.
    setState: seedState,
    // Face pipeline test hooks: swap the engine for a fake, reset queue state,
    // and drive the analysis data layer directly (no ffmpeg / no onnx).
    setFaceEngine: __setFaceEngineForTests,
    // Pure average-linkage re-cluster planner: no data layer, no ffmpeg, no onnx.
    reclusterTest: { planClusterMerges, isUserNamedCluster, nextPersonName },
    faceTest: {
      resetQueue: __resetFaceQueueForTests,
      analyze: (videoId: string, faces: Parameters<typeof analyzeFrames>[2]) => analyzeFrames(getState(), videoId, faces),
      removeVideoFaces: (videoId: string) => removeFacesOfVideo(getState(), videoId),
      status: getFacePipelineStatus,
      setPaused: setFacePipelinePaused,
      configure: configureFacePipeline,
      nightWindow: { isWithinNightWindow, getNightWindow },
      reanalyze: reanalyzeFaces,
      isAcceptable: isAcceptableFaceDetection,
      pose: facePoseMetrics,
      sharpness: alignedSharpness,
    },
    // Metadata backfill test hooks: drive one drain and read/reset status
    // without the production-listening gate.
    metaBackfillTest: {
      drainOnce: __drainMetaBackfillForTests,
      reset: __resetMetaBackfillForTests,
      status: getMetaBackfillStatus,
    },
    // Online metadata hooks: install a scripted provider (no network), run the
    // match/apply jobs to completion, and inspect the previews they produced.
    metadataOnlineTest: {
      start: startOnlineMetadataMatch,
      apply: applyOnlineMetadataMatch,
      runMatch: __runOnlineMetadataMatchForTests,
      runApply: __runOnlineMetadataApplyForTests,
      status: getOnlineMetadataStatus,
      proposals: getOnlineMetadataProposals,
      state: __onlineMetadataTestState,
      reset: __resetOnlineMetadataForTests,
      setProvider: __setMetadataProviderForTests,
      resetProvider: __resetMetadataProviderForTests,
      setPosterFetcher: __setPosterFetcherForTests,
      deriveQuery: deriveMetadataQuery,
      mergeFields: mergeCandidateFields,
      score: scoreCandidate,
      rank: rankCandidates,
      createProvider: createTmdbProvider,
    },
    mergeSuggestionsTest: __mergeSuggestionsTest(),
    // Encoder-probe test hooks: drive/reset the cache and read its settled
    // state without spawning a single ffmpeg (the persistence file lives in
    // the sandbox cwd's data/ and is the fixture's to plant or remove).
    encoderProbeTest: {
      probe: probeEncoders,
      reset: resetEncoderProbeForTests,
      cached: cachedEncoders,
      settled: hasSettledEncoderProbe,
      seed: seedEncoderProbeForTests,
      probeFilters: probeFilterSupport,
      setFilterProbeRetryTtl: setFilterProbeRetryTtlForTests,
    },
    // Backup list + user-facing restore with the manifest cache diff; the
    // restore closes and reopens the module-level handle, so tests must call
    // it through the same surface the route uses.
    dbBackups: { list: listDatabaseBackupsDetailed, restore: restoreDatabaseBackup },
    DB_FILE,
    DATA_DIR,
    // Lets the HLS tests shrink the abandoned-transcode idle window.
    hlsSetIdleMs: setHlsIdleMs,
    // The same for the prewarm budget (a head start nobody joins expires on
    // its own, long after the watch clock would have given up).
    hlsSetPrewarmIdleMs: setHlsPrewarmIdleMs,
    // Test teardown: kill every running transcode, then wait until their
    // close handlers released the processes (Windows locks the fixture dir
    // while an ffmpeg child is alive).
    hlsStopAll: stopAllHlsJobs,
    hlsWaitIdle: waitHlsIdle,
    // Full media drain for fixture teardown: transcodes, shots, thumbnails
    // and the shared probe jobs, so closeDatabase and the directory removal
    // never race an in-flight verdict.
    mediaWaitIdle: waitMediaJobsIdle,
    // The startup recovery hooks normally run inside the listen callback, which
    // the test harness never invokes. Tests drive them explicitly against a
    // planted journal.
    jobRecovery: {
      convert: restoreConvertQueue,
      face: resumeInterruptedFaceJob,
      cacheRebuild: restoreInterruptedCacheRebuild,
    },
    // The hash cache flushes on an idle timer; tests flush explicitly.
    hashFlushNow: flushHashWrites,
    // Pure planners for the live transcode: exercised directly by tests.
    planLiveTranscode,
    planLiveLadder,
    planLadderTiers,
    // Auth scenarios within one fixture need clean session/throttle maps.
    authResetInMemoryState: resetAuthInMemoryState,
    // The census memoizes for a few seconds; tests reset or read it directly.
    collectCacheStats,
    resetCacheStatsMemo,
    // Reads the census without ever starting one, and the live convert-failure
    // list: the metrics gauges test plants a failure and checks the gauge
    // follows, and proves a scrape reports the census instead of running it.
    peekCacheStats,
    convertFailures,
    // Observes how many times the whole-library facet census actually
    // recomputed — the memo behind buildLibraryCountsCached is transparent
    // over HTTP by design.
    countsComputations: __countsComputationsForTests,
    // The ffmpeg pool is module-private, but the concurrency cap is an
    // invariant worth asserting directly: a job that releases its slot twice
    // used to drive the counter to zero and lift the limit entirely. The
    // priority handout (background yields two reserved slots to the
    // foreground, foreground waiters jump queued background ones) is what the
    // yield tests exercise through the same surface.
    FFMPEG_MAX_CONCURRENT,
    FFMPEG_BACKGROUND_LIMIT,
    ffmpegPool: { acquire: acquireFfmpegSlot, release: releaseFfmpegSlot, defer: deferFfmpegLaunch },
    // Lets a test assert every slot came back after a job ended, which is the
    // invariant the ffmpeg timeout exists to protect.
    ffmpegActive: activeFfmpegCount,
    // Spawn-failure leak regression hooks: a fake ffmpeg path makes `spawn`
    // fail, which Node reports as `error` *and* `close` — the double event the
    // close-entry guards must survive without leaking a slot or relaunching.
    seedEncoderProbe: seedEncoderProbeForTests,
    remuxToMp4,
    runTranscode,
    // Subtitle/audio track discovery is pure filesystem + probe parsing, so the
    // tests drive it directly instead of standing up a library fixture.
    subtitleTest: __subtitleTest,
    probeParse: parseProbeOutput,
  }
}