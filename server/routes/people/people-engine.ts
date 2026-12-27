import { app } from '../../app'
import { getFacePipelineStatus, configureFacePipeline, reanalyzeFaces, getReanalysisProgress } from '../../core/face-pipeline'
import {
  FACE_THRESHOLD_MIN, FACE_THRESHOLD_MAX, FACE_THREADS_MIN, FACE_THREADS_MAX,
} from '../../core/face-settings'
import { ensureFaceModels, getFaceModelStatus, importModelPackage, isModelInstallInFlight, planModelDownload } from '../../core/face-engine'
import { isReclusterInFlight, runRecluster } from '../../core/face-recluster'
// Cross-module wiring (symbols moved with their owning state).
import { guardEngine } from '../people'


// --- Face engine (server pipeline) management ---

app.get('/api/faces/engine/status', (_req, res) => {
  res.json({ success: true, data: getFacePipelineStatus() })
})

// The only path that reaches the network for model weights. Adding a scan
// folder no longer starts a silent ~280 MB download; the operator asks here
// (the settings panel asks for confirmation first) and follows progress on the
// status endpoint.
app.post('/api/faces/engine/model-download', (req, res) => {
  if (!guardEngine(req, res)) return
  const force = req.body?.force === true
  // An import holds the models directory for a few seconds too, without
  // showing as "downloading", so the writer lock is asked directly.
  if (isModelInstallInFlight()) {
    res.status(409).json({ success: false, error: 'A model download or import is in flight — wait for it to finish before starting another' })
    return
  }
  const decision = planModelDownload(getFaceModelStatus().state, force)
  if (decision === 'conflict') {
    res.status(409).json({ success: false, error: 'A model download is in flight — wait for it to finish before starting another' })
    return
  }
  if (decision === 'start') void ensureFaceModels({ force }).catch(() => { /* surfaced in the model state */ })
  res.json({ success: true, data: getFacePipelineStatus() })
})

// Import weights from an archive already on disk — the download needs a
// route to GitHub that not every network this app is aimed at has, so the
// operator can hand over a buffalo_l.zip fetched elsewhere (a mirror, or
// another machine). Same checks and the same staged activation as the
// download path (strict entry list, per-file minimum size, then a swap that
// leaves the installed pair alone if it fails). The extraction runs off the
// event loop, so the request waits for it; a second install of either kind
// is refused while one is in flight so the two never touch the models
// directory at once.
app.post('/api/faces/engine/model-import', async (req, res) => {
  if (!guardEngine(req, res)) return
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const zipPath = typeof req.body?.path === 'string' ? req.body.path.trim() : ''
  if (!zipPath) {
    res.status(400).json({ success: false, error: 'A `path` pointing at buffalo_l.zip is required' })
    return
  }
  if (isModelInstallInFlight()) {
    res.status(409).json({ success: false, error: 'A model download or import is in flight — let it finish or fail first' })
    return
  }
  try {
    await importModelPackage(zipPath)
  } catch (err) {
    res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    return
  }
  res.json({ success: true, data: getFacePipelineStatus() })
})

app.post('/api/faces/engine/pause', (req, res) => {
  if (!guardEngine(req, res)) return
  const body = req.body ?? {}
  if (typeof body.paused !== 'boolean') {
    res.status(400).json({ success: false, error: 'A boolean `paused` is required' })
    return
  }
  // Optional scheduling fields ride along on the same endpoint so the panel
  // updates pause and night-only in one round trip; absent fields keep their
  // stored values (older clients send only `paused`).
  if ((body.nightOnly !== undefined && typeof body.nightOnly !== 'boolean')
    || (body.nightStart !== undefined && (!Number.isInteger(body.nightStart) || body.nightStart < 0 || body.nightStart > 23))
    || (body.nightEnd !== undefined && (!Number.isInteger(body.nightEnd) || body.nightEnd < 0 || body.nightEnd > 23))) {
    res.status(400).json({ success: false, error: '`nightOnly` must be boolean; `nightStart`/`nightEnd` must be integers 0-23' })
    return
  }
  // Clustering bars and the inference thread cap ride on the same endpoint; a
  // null thread count restores the automatic half-core default.
  const thresholdsInvalid = (['joinSimilarity', 'anchorJoinSimilarity', 'reclusterSimilarity'] as const)
    .some(key => body[key] !== undefined && (typeof body[key] !== 'number'
      || !(body[key] >= FACE_THRESHOLD_MIN) || !(body[key] <= FACE_THRESHOLD_MAX)))
  const threadsInvalid = body.threads !== undefined && body.threads !== null
    && (!Number.isInteger(body.threads) || body.threads < FACE_THREADS_MIN || body.threads > FACE_THREADS_MAX)
  if (thresholdsInvalid || threadsInvalid) {
    res.status(400).json({ success: false, error: `Thresholds must be numbers ${FACE_THRESHOLD_MIN}–${FACE_THRESHOLD_MAX}; threads an integer ${FACE_THREADS_MIN}–${FACE_THREADS_MAX} or null` })
    return
  }
  configureFacePipeline({
    paused: body.paused,
    nightOnly: body.nightOnly,
    nightStart: body.nightStart,
    nightEnd: body.nightEnd,
    joinSimilarity: body.joinSimilarity,
    anchorJoinSimilarity: body.anchorJoinSimilarity,
    reclusterSimilarity: body.reclusterSimilarity,
    threads: body.threads,
  })
  res.json({ success: true, data: getFacePipelineStatus() })
})

// Re-run face analysis for specific videos or the whole library. Existing
// analysis of each target is replaced; suppressed false positives stay gone.
app.post('/api/faces/engine/reanalyze', (req, res) => {
  if (!guardEngine(req, res)) return
  const body = req.body === undefined ? {} : req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || (body.videoIds !== undefined && (!Array.isArray(body.videoIds)
      || body.videoIds.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]+$/.test(String(id)))))) {
    res.status(400).json({ success: false, error: 'videoIds must be an array of video ids when present' })
    return
  }
  // The reset + re-detection now run in the background queue; refuse an
  // overlapping request so two jobs cannot mark/overwrite the same progress.
  if (getReanalysisProgress()?.running) {
    res.status(409).json({ success: false, error: 'A face reanalysis is already running' })
    return
  }
  const queued = reanalyzeFaces(body.videoIds as string[] | undefined)
  res.json({ success: true, data: { queued } })
})

// Whole-library average-linkage re-cluster: folds the borderline near-duplicate
// clusters the per-detection auto-join missed. User-named clusters anchor (they
// absorb but never dissolve), dismissed merge pairs are never auto-merged.
app.post('/api/faces/engine/recluster', (req, res) => {
  if (!guardEngine(req, res)) return
  const body = req.body === undefined ? {} : req.body
  const threshold = body?.threshold
  if (threshold !== undefined && (typeof threshold !== 'number' || !(threshold > 0.3) || !(threshold < 1))) {
    res.status(400).json({ success: false, error: 'threshold must be a number between 0.3 and 1 when present' })
    return
  }
  // The periodic pipeline pass and a manual click must never plan against the
  // same cluster state concurrently; the shared lock joins an active run.
  if (isReclusterInFlight()) {
    res.status(409).json({ success: false, error: 'A face re-cluster is already running' })
    return
  }
  void runRecluster(threshold).then(result => {
    console.log(`[face-recluster] merged ${result.mergedCount} clusters`)
  }).catch(err => {
    // Also recorded in the run status, which the engine status endpoint serves.
    console.error('[face-recluster] failed:', err)
  })
  // The merge itself may take a few seconds; acknowledge the kick-off and let
  // the counts show up through the normal faces polling.
  res.json({ success: true, data: { started: true } })
})

