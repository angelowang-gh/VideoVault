// The object the VM-based test harness reaches as `module.exports.__test`.
//
// It is built in one place only: server/index.ts calls collectServerTestHooks()
// from inside its CommonJS guard, and the packaged app never takes that
// branch (package.json says "type": "module", so tsx runs the entry as ESM
// and `module` does not exist there). A production process loads this
// file's imports — modules the server imports anyway — and never builds the
// object. Every hook exists for a named test; the comment beside each says
// which.
//
// Moved here verbatim from index.ts, where it had grown to 160 lines of the
// production entry.
import {
  backupDatabaseFile, listDbBackups, closeDatabase, getState, readLibrarySnapshotRows, execSql, selectSql, reloadData,
  resetBackupCheckGate, seedState, listDatabaseBackupsDetailed, restoreDatabaseBackup, DB_FILE, DATA_DIR,
  collectCacheStats, resetCacheStatsMemo, peekCacheStats, waitForPendingAutoBackup
} from './core/data'
import { verifyCopiedFile, getScanFreshnessStamp, videoRawIndexBuildsForTests, partialCopyPath } from './core/scan'
import {
  setHlsIdleMs, setHlsPrewarmIdleMs, stopAllHlsJobs, waitHlsIdle, waitMediaJobsIdle, restoreConvertQueue, remuxToMp4,
  runTranscode, seedLiveHlsJobForTests, removeHlsJobForTests
} from './routes/stream'
import { flushHashWrites } from './routes/duplicates'
import { planLiveTranscode, planLiveLadder, planLadderTiers } from './routes/stream'
import { convertFailures } from './routes/stream/convert'
import {
  seedEncoderProbeForTests, resetEncoderProbeForTests, probeEncoders, cachedEncoders, hasSettledEncoderProbe,
  probeFilterSupport, setFilterProbeRetryTtlForTests
} from './core/transcode-plan'
import {
  acquireFfmpegSlot, releaseFfmpegSlot, deferFfmpegLaunch, activeFfmpegCount, recordDecodeFailure, isDecodeFailureCached,
  decodeFailureTtlMs, FFMPEG_MAX_CONCURRENT, FFMPEG_BACKGROUND_LIMIT, parseProbeOutput
} from './core/media'
import { __subtitleTest } from './core/subtitles'
import { __resetInMemoryState as resetAuthInMemoryState } from './core/auth'
import {
  __setFaceEngineForTests, __resetFaceQueueForTests, analyzeFrames, removeFacesOfVideo, getFacePipelineStatus,
  setFacePipelinePaused, configureFacePipeline, isWithinNightWindow, getNightWindow, reanalyzeFaces,
  isAcceptableFaceDetection, resumeInterruptedFaceJob
} from './core/face-pipeline'
import { getMetaBackfillStatus, __drainMetaBackfillForTests, __resetMetaBackfillForTests } from './core/meta-backfill'
import {
  startOnlineMetadataMatch, applyOnlineMetadataMatch, getOnlineMetadataStatus, getOnlineMetadataProposals,
  __runOnlineMetadataMatchForTests, __runOnlineMetadataApplyForTests, __resetOnlineMetadataForTests,
  __onlineMetadataTestState, __setPosterFetcherForTests, deriveMetadataQuery, mergeCandidateFields
} from './core/metadata-online'
import {
  __setMetadataProviderForTests, __resetMetadataProviderForTests, scoreCandidate, rankCandidates, createTmdbProvider
} from './core/metadata-provider'
import { facePoseMetrics, alignedSharpness } from './core/face-engine'
import { isUserNamedCluster, planClusterMerges, nextPersonName } from './core/face-recluster'
import { completeInterruptedBatchOps } from './routes/library'
import { __countsComputationsForTests, restoreInterruptedCacheRebuild } from './routes/library'
import { journalBatchDelete, journalBatchMove, readBatchMoveJournals } from './routes/batch-ops'
import { __mergeSuggestionsTest } from './routes/people'
import { shareGrantCount } from './routes/share'
import { expectedHlsFingerprint, hlsSourceSample, HLS_SAMPLE_BYTES } from './routes/stream/hls'

export function collectServerTestHooks(): Record<string, unknown> {
  return {
    backupDatabaseFile, listDbBackups, closeDatabase,
    getState,
    // Pure fs helper: the cross-drive copy verifier, unit-tested without a
    // second drive (verifyCopiedFile itself is device-independent).
    verifyCopiedFile,
    // Decode-failure TTL test hook: plant a short-TTL mark and watch it age
    // out (the probe-timeout path is a 5-minute cache, not a day-long badge).
    recordDecodeFailure, isDecodeFailureCached, decodeFailureTtlMs,
    // Batch-op journal hooks: plant the interrupted states the startup
    // recovery finishes, without hand-writing the journal file format, and
    // read the move journals back to see whether the recovery kept one.
    journalBatchDelete, journalBatchMove,
    moveJournals: readBatchMoveJournals,
    // Where a cross-device copy stages its file, derived the same way the
    // recovery derives it.
    partialCopyPath,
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
    // Raw-index build count: the lookup negative-cache test counts actual
    // index builds across repeated unknown-id lookups — one per scan-cache
    // generation, not one per miss.
    videoRawIndexBuildsForTests,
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
    // Pins one live-transcode slot with an inert seeded job for the
    // concurrency-cap test: a real ladder finishes inside a single status
    // poll on a fast runner, so the busy window is registry state, not time.
    hlsTest: { seedLive: seedLiveHlsJobForTests, removeLive: removeHlsJobForTests },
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
    // The HLS cache stamp and the content sample inside it. Fixtures plant a
    // valid stamp with the first; the second is exercised on its own for the
    // edge cases (a file shorter than two spans, one that cannot be opened)
    // without an ffmpeg run.
    hlsFingerprint: expectedHlsFingerprint,
    hlsSourceSample,
    HLS_SAMPLE_BYTES,
  }
}
