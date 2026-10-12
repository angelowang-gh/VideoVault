import fs from 'fs'
import path from 'path'
import express from 'express'
import { app, PORT } from './app'
import {
  loadData, backupDatabaseFile, listDbBackups, closeDatabase, getState,
  readLibrarySnapshotRows, execSql, selectSql, reloadData, resetBackupCheckGate, seedState,
  DB_FILE, DATA_DIR, collectCacheStats, resetCacheStatsMemo,
} from './core/data'
import { syncLibraryWatchers, markProductionListening } from './core/scan'
import { cleanupStaleHlsDirs, killAllHlsTranscodes, setHlsIdleMs, stopAllHlsJobs, waitHlsIdle, enforceDerivedCacheLimit } from './routes/stream'
import { startDlna, stopDlna } from './routes/dlna'
import { flushHashWrites } from './routes/duplicates'
import { planLiveTranscode } from './routes/stream'
import { acquireFfmpegSlot, releaseFfmpegSlot, activeFfmpegCount, FFMPEG_MAX_CONCURRENT } from './core/media'
import { hasPassword, __resetInMemoryState as resetAuthInMemoryState } from './core/auth'
import { startFacePipeline, __setFaceEngineForTests, __resetFaceQueueForTests, analyzeFrames, removeFacesOfVideo, getFacePipelineStatus, setFacePipelinePaused, reanalyzeFaces } from './core/face-pipeline'

// Route modules register their handlers on import; the order mirrors the
// original single-file registration order.
import './routes/library'
import './routes/duplicates'
import './routes/meta'
import './routes/collections'
import './routes/watch'
import './routes/trash'
import './routes/people'
import './routes/stream'
import './routes/backup'
import './routes/dlna'
import './routes/auth'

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

cleanupStaleHlsDirs()
// Bring the derived caches back under the configured capacity before serving.
try { enforceDerivedCacheLimit() } catch (err) { console.error('[cache-evict]', err) }
// The face pipeline is server-owned: it keeps draining (and pauses only when
// explicitly asked) regardless of any browser tab.
startFacePipeline()

// ffmpeg children must not outlive the server — a still-running transcode
// would keep writing into a directory the next startup wipes as stale.
process.on('exit', () => {
  killAllHlsTranscodes()
  stopDlna()
})

app.listen(PORT, () => {
  markProductionListening()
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
  console.log(servingDist
    ? `VideoVault running at http://localhost:${PORT} (production, serving dist/)`
    : `VideoVault API server running at http://localhost:${PORT}`)
})

// Flush pending WAL content and release the file handle. Exported for the
// VM-based test harness, which must close the database before deleting the
// temporary fixture directory (Windows keeps open files locked).
if (typeof module !== 'undefined' && module && typeof (module as { exports?: Record<string, unknown> }).exports === 'object') {
  ;(module as { exports: Record<string, unknown> }).exports.__closeDatabase = closeDatabase
  ;(module as { exports: Record<string, unknown> }).exports.__test = {
    backupDatabaseFile, listDbBackups, closeDatabase,
    getState,
    getSnapshot: () => readLibrarySnapshotRows(),
    // Raw escape hatch for test fixtures that must plant values JSON cannot
    // carry (e.g. Infinity descriptors), followed by a memory reload.
    exec: execSql,
    // Read escape hatch for tests that must verify persisted rows (hash cache).
    select: selectSql,
    reload: reloadData,
    // Simulates time passing so a persist re-evaluates the daily backup gate.
    resetBackupCheckGate,
    // Test seeding: replaces every table and the in-memory state in one
    // transaction, like an import. Values JSON cannot represent (Infinity)
    // are normalized exactly like a real restart would.
    setState: seedState,
    // Face pipeline test hooks: swap the engine for a fake, reset queue state,
    // and drive the analysis data layer directly (no ffmpeg / no onnx).
    setFaceEngine: __setFaceEngineForTests,
    faceTest: {
      resetQueue: __resetFaceQueueForTests,
      analyze: (videoId: string, faces: Parameters<typeof analyzeFrames>[2]) => analyzeFrames(getState(), videoId, faces),
      removeVideoFaces: (videoId: string) => removeFacesOfVideo(getState(), videoId),
      status: getFacePipelineStatus,
      setPaused: setFacePipelinePaused,
      reanalyze: reanalyzeFaces,
    },
    DB_FILE,
    DATA_DIR,
    // Lets the HLS tests shrink the abandoned-transcode idle window.
    hlsSetIdleMs: setHlsIdleMs,
    // Test teardown: kill every running transcode, then wait until their
    // close handlers released the processes (Windows locks the fixture dir
    // while an ffmpeg child is alive).
    hlsStopAll: stopAllHlsJobs,
    hlsWaitIdle: waitHlsIdle,
    // The hash cache flushes on an idle timer; tests flush explicitly.
    hashFlushNow: flushHashWrites,
    // Pure planner for the live transcode: exercised directly by tests.
    planLiveTranscode,
    // Auth scenarios within one fixture need clean session/throttle maps.
    authResetInMemoryState: resetAuthInMemoryState,
    // The census memoizes for a few seconds; tests reset or read it directly.
    collectCacheStats,
    resetCacheStatsMemo,
    // The ffmpeg pool is module-private, but the concurrency cap is an
    // invariant worth asserting directly: a job that releases its slot twice
    // used to drive the counter to zero and lift the limit entirely.
    FFMPEG_MAX_CONCURRENT,
    ffmpegPool: { acquire: acquireFfmpegSlot, release: releaseFfmpegSlot },
    // Lets a test assert every slot came back after a job ended, which is the
    // invariant the ffmpeg timeout exists to protect.
    ffmpegActive: activeFfmpegCount,
  }
}