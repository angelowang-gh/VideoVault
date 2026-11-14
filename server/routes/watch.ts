import express from 'express'
import type { WatchState } from '../core/types'
import { app } from '../app'
import { loadData, persistWatch, clearWatchRows, clearPlayEvents, recordPlayEvent, getPlayStats, readLibrarySnapshotRows } from '../core/data'
import { isTrustedWriteRequest } from '../core/access'

// --- Watch state (progress + watched) ---

// Near the end counts as finished, so slightly inaccurate browser durations still complete.
function isWatchComplete(position: number, duration: number): boolean {
  if (!(duration > 0)) return false
  return position / duration >= 0.95 || duration - position <= 5
}

// Progress reports are ordered by the server's receive order, never by the
// client's playedAt: the client clock is not synchronised with ours, and a TV
// box or VM with a slow clock would otherwise have every report rejected as
// stale (progress frozen forever), while a fast clock would own the record.
// Within one server the event loop already serialises the handlers, so the
// latest arrived report is the latest state.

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
  const { position, duration, playedAt } = body
  if (!Number.isFinite(position) || position < 0 || position > 2592000
    || (duration !== undefined && (!Number.isFinite(duration) || duration <= 0 || duration > 2592000))
    || (playedAt !== undefined && (!Number.isFinite(playedAt) || playedAt < 0))) {
    res.status(400).json({ success: false, error: 'Valid position, optional duration and optional playedAt are required' })
    return
  }
  const data = loadData()
  const previous = data.watchState[id]
  const safeDuration = duration ?? previous?.duration ?? 0
  const watched = (Number.isFinite(safeDuration) && isWatchComplete(position, safeDuration)) || previous?.watched === true
  const state: WatchState = {
    position,
    duration: safeDuration,
    watched,
    lastPlayedAt: Date.now(),
  }
  data.watchState[id] = state
  persistWatch(id)
  // The same report feeds the per-session statistics log.
  recordPlayEvent(id, position)
  res.json({ success: true, data: state })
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
  if (!watched) {
    // Marking unwatched clears progress and removes the video from history views.
    delete data.watchState[id]
    persistWatch(id)
    res.json({ success: true, data: null })
    return
  }
  const previous = data.watchState[id]
  const state: WatchState = {
    position: previous?.position ?? 0,
    duration: previous?.duration ?? 0,
    watched: true,
    lastPlayedAt: previous?.lastPlayedAt ?? Date.now(),
  }
  data.watchState[id] = state
  persistWatch(id)
  res.json({ success: true, data: state })
})

// Aggregated watch statistics from the per-session play_events log. The daily
// curve covers the requested window; totals and the top list always cover all
// recorded sessions.
app.get('/api/watch-stats', (req, res) => {
  const parsed = Number.parseInt(String(req.query.days ?? ''), 10)
  const days = Number.isFinite(parsed) ? Math.min(365, Math.max(1, parsed)) : 30
  res.json({ success: true, data: getPlayStats(days) })
})

// The full play history as the server sees it, independent of the client's
// paginated grid window: every watch record joined with the snapshot's
// name/size, newest first. Records whose file has left the library snapshot
// stay out of the list — they belong to the orphan report, not to history.
app.get('/api/watch-history', (req, res) => {
  const data = loadData()
  const snapshot = readLibrarySnapshotRows()
  const entries = Object.entries(data.watchState)
    .flatMap(([videoId, watch]) => {
      const row = snapshot[videoId]
      return row ? [{ id: videoId, name: row.name, size: row.size, watch }] : []
    })
    .sort((a, b) => b.watch.lastPlayedAt - a.watch.lastPlayedAt)
  res.json({ success: true, data: { entries } })
})

// Clear the entire play history: every position, watched flag and timestamp.
app.post('/api/watch-state/clear', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Watch state changes are only available to the host machine or same-origin clients' })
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
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Watch log changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const cleared = clearPlayEvents()
  res.json({ success: true, data: { cleared } })
})
