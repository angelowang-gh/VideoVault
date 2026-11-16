import type { WatchState } from '../core/types'
import { app } from '../app'
import { loadData, persistWatch, persistWatchProgress, clearWatchRows, clearPlayEvents, getPlayStats, readLibrarySnapshotRows, watchKey, parseWatchKey } from '../core/data'
import { isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { resolveProfileId } from '../core/profiles'

// --- Watch state (progress + watched) ---
// Every row belongs to the requesting profile (the cookie's member): two
// family members watching the same video keep independent resume positions,
// watched flags and statistics.

// Near the end counts as finished, so slightly inaccurate browser durations still complete.
function isWatchComplete(position: number, duration: number): boolean {
  if (!(duration > 0)) return false
  return position / duration >= 0.95 || duration - position <= 5
}

// Progress reports are ordered by the server's receive order, never by the
// client's playedAt: the client clock is not synchronised with ours, and a TV
// box or VM with a slow clock would otherwise have every report rejected as
// stale (progress frozen forever), while a fast clock would own the record.
//
// Arrival order alone is still not enough. A phone that wakes from suspend or
// a tunnel that buffers can deliver an old report after a newer one from
// another device, which would drag the stored position backwards. Each client
// playback session therefore stamps a monotonically increasing seq; anything at
// or below the last seq that session sent is a late duplicate and is dropped.
// The response always carries the authoritative state so the lagging client
// can converge without a reload.
const lastReportSeq = new Map<string, number>()
const LAST_REPORT_SEQ_LIMIT = 4096

function noteReportSeq(profileId: string, videoId: string, session: string, seq: number): boolean {
  const last = lastReportSeq.get(`${profileId}\u0000${videoId}\u0000${session}`)
  return last === undefined || seq > last
}

function storeReportSeq(profileId: string, videoId: string, session: string, seq: number): void {
  const key = `${profileId}\u0000${videoId}\u0000${session}`
  // Map.set on an existing key keeps its original insertion position, so
  // without delete+set the "oldest key" below is the oldest-inserted session —
  // exactly the long-lived, still-reporting one. Evicting it forgets the seq
  // and lets a delayed old report rewind progress, the very failure this guard
  // exists to prevent.
  lastReportSeq.delete(key)
  if (lastReportSeq.size >= LAST_REPORT_SEQ_LIMIT) {
    const oldest = lastReportSeq.keys().next().value
    if (oldest !== undefined) lastReportSeq.delete(oldest)
  }
  lastReportSeq.set(key, seq)
}

app.put('/api/videos/:id/progress', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Progress updates are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { id } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(id)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const body = req.body ?? {}
  const { position, duration, playedAt, session, seq } = body
  if (!Number.isFinite(position) || position < 0 || position > 2592000
    || (duration !== undefined && (!Number.isFinite(duration) || duration <= 0 || duration > 2592000))
    || (playedAt !== undefined && (!Number.isFinite(playedAt) || playedAt < 0))
    || (session !== undefined && (typeof session !== 'string' || session.length === 0 || session.length > 128))
    || (seq !== undefined && (!Number.isInteger(seq) || seq < 0))) {
    res.status(400).json({ success: false, error: 'Valid position, optional duration, playedAt, session and seq are required' })
    return
  }
  const data = loadData()
  const profileId = resolveProfileId(req)
  const key = watchKey(profileId, id)
  const previous = data.watchState[key]
  // A report without a session/seq pair is accepted on arrival order alone
  // (older clients); one that carries them is checked against that session.
  if (typeof session === 'string' && Number.isInteger(seq)) {
    if (!noteReportSeq(profileId, id, session, seq)) {
      // Late duplicate from this session: keep the newer server state and send
      // it back so the client corrects its local progress bar.
      res.json({ success: true, applied: false, data: previous ?? null })
      return
    }
    storeReportSeq(profileId, id, session, seq)
  }
  const safeDuration = duration ?? previous?.duration ?? 0
  const watched = (Number.isFinite(safeDuration) && isWatchComplete(position, safeDuration)) || previous?.watched === true
  const state: WatchState = {
    position,
    duration: safeDuration,
    watched,
    lastPlayedAt: Date.now(),
  }
  data.watchState[key] = state
  // Resume position and the statistics log land in one transaction.
  persistWatchProgress(profileId, id, position)
  res.json({ success: true, applied: true, data: state })
})

app.put('/api/videos/:id/watched', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Watch state changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { id } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(id)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const { watched } = req.body ?? {}
  if (typeof watched !== 'boolean') {
    res.status(400).json({ success: false, error: 'watched boolean is required' })
    return
  }
  const data = loadData()
  const profileId = resolveProfileId(req)
  const key = watchKey(profileId, id)
  if (!watched) {
    // Marking unwatched clears progress and removes the video from history views.
    delete data.watchState[key]
    persistWatch(profileId, id)
    res.json({ success: true, data: null })
    return
  }
  const previous = data.watchState[key]
  const state: WatchState = {
    position: previous?.position ?? 0,
    duration: previous?.duration ?? 0,
    watched: true,
    lastPlayedAt: previous?.lastPlayedAt ?? Date.now(),
  }
  data.watchState[key] = state
  persistWatch(profileId, id)
  res.json({ success: true, data: state })
})

// Aggregated watch statistics from the per-session play_events log. The daily
// curve covers the requested window; totals and the top list always cover all
// recorded sessions.
app.get('/api/watch-stats', (req, res) => {
  const parsed = Number.parseInt(String(req.query.days ?? ''), 10)
  const days = Number.isFinite(parsed) ? Math.min(365, Math.max(1, parsed)) : 30
  res.json({ success: true, data: getPlayStats(days, resolveProfileId(req)) })
})

// The full play history as the server sees it, independent of the client's
// paginated grid window: every watch record joined with the snapshot's
// name/size, newest first. Records whose file has left the library snapshot
// stay out of the list — they belong to the orphan report, not to history.
// Only the requesting profile's rows appear.
app.get('/api/watch-history', (req, res) => {
  const data = loadData()
  const profileId = resolveProfileId(req)
  const snapshot = readLibrarySnapshotRows()
  const entries = Object.entries(data.watchState)
    .flatMap(([key, watch]) => {
      const parsed = parseWatchKey(key)
      if (!parsed || parsed.profileId !== profileId) return []
      const row = snapshot[parsed.videoId]
      return row ? [{ id: parsed.videoId, name: row.name, size: row.size, watch }] : []
    })
    .sort((a, b) => b.watch.lastPlayedAt - a.watch.lastPlayedAt)
  res.json({ success: true, data: { entries } })
})

// Clear the entire play history: every position, watched flag and timestamp.
// Irreversible deletion of every session, so it follows the same host-only rule
// as the other destructive endpoints (guardDelete), not the write guard.
app.post('/api/watch-state/clear', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Watch history changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const data = loadData()
  const cleared = Object.keys(data.watchState).length
  if (cleared > 0) {
    data.watchState = {}
    clearWatchRows()
  }
  res.json({ success: true, data: { cleared } })
})

// Log-only reset: the statistics history goes away, every resume position and
// watched flag stays. Without this the only way to reset stats also wipes the
// user's progress, which is exactly what Clear history does.
app.post('/api/watch-events/clear', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Watch log changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const cleared = clearPlayEvents()
  res.json({ success: true, data: { cleared } })
})
