import { app } from '../app'
import { requireTrustedManagerWrite } from '../core/capability'
import {
  applyOnlineMetadataMatch, cancelOnlineMetadataJob, getOnlineMetadataProposals,
  getOnlineMetadataStatus, startOnlineMetadataMatch,
} from '../core/metadata-online'

// --- Online metadata (TMDB) ---
// Matching runs as a background job because it makes one rate-limited network
// request per video; applying is a second job because each confirmed video
// fetches details and up to two poster tiers. Both follow the same pattern as
// the metadata backfill worker: start, poll status, cancel. Writes are guarded
// like every other shared-library edit (same-origin + manager), and the apply
// route accepts ids only — the candidate payload never comes from the client.

const VIDEO_ID_RE = /^v_[a-z0-9]{1,16}$/

app.get('/api/library/metadata/online/status', (_req, res) => {
  res.json({ success: true, data: getOnlineMetadataStatus() })
})

app.get('/api/library/metadata/online/proposals', (_req, res) => {
  res.json({ success: true, data: { proposals: getOnlineMetadataProposals() } })
})

app.post('/api/library/metadata/online/match', (req, res) => {
  if (!requireTrustedManagerWrite(req, res)) return
  const result = startOnlineMetadataMatch()
  if (!result.started) {
    if (result.reason === 'not-configured') {
      res.status(409).json({
        success: false,
        error: 'Online metadata is not configured. Set VIDEOVAULT_TMDB_API_KEY and restart the server.',
        code: 'metadata-not-configured',
      })
      return
    }
    res.status(409).json({ success: false, error: 'Another metadata job is already running', code: 'metadata-busy' })
    return
  }
  res.json({ success: true, data: result })
})

app.post('/api/library/metadata/online/cancel', (req, res) => {
  if (!requireTrustedManagerWrite(req, res)) return
  res.json({ success: true, data: { cancelled: cancelOnlineMetadataJob() } })
})

app.post('/api/library/metadata/online/apply', (req, res) => {
  if (!requireTrustedManagerWrite(req, res)) return
  const { videoIds } = req.body ?? {}
  if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > 5000
    || !videoIds.every((id: unknown) => typeof id === 'string' && VIDEO_ID_RE.test(id))) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return
  }
  const result = applyOnlineMetadataMatch(videoIds as string[])
  if (!result.started) {
    if (result.reason === 'not-configured') {
      res.status(409).json({
        success: false,
        error: 'Online metadata is not configured. Set VIDEOVAULT_TMDB_API_KEY and restart the server.',
        code: 'metadata-not-configured',
      })
      return
    }
    if (result.reason === 'no-proposals') {
      res.status(409).json({
        success: false,
        error: 'None of these videos has a pending online match. Run a match first.',
        code: 'metadata-no-proposals',
      })
      return
    }
    res.status(409).json({ success: false, error: 'Another metadata job is already running', code: 'metadata-busy' })
    return
  }
  res.json({ success: true, data: result })
})
