// Watch progress and play events (per-session watch statistics), split out of
// data.ts. The progress-report transaction handle stays in data-core.ts because
// closeDatabase resets it. Importers keep resolving the exported names from
// './data'.
import type { PlayStats, WatchState } from './types'
import { noteFacetsChanged } from './library-version'
import { maybeAutoBackupDatabase } from './data-backup'
import { data, db, upsertWatchRow, watchKey, guardedPersist, runWatchProgressTx } from './data-core'

// The library census reads only three coarse facts out of a watch row: the
// record exists, it is marked watched, and it counts as an unfinished resume
// point (position > 0, or >= 15s and not complete). A progress report moves
// `position` every few seconds without changing any of them — bumping the
// facet version on those made every page turn during playback pay a
// whole-library census plus a parseSeriesInfo pass per row. Compare the
// derived signature and invalidate only when one of the counted facts flips.
export const watchFacetSignatures = new Map<string, string>()

function watchFacetSignature(watch: WatchState | null): string {
  if (!watch) return '-'
  // Mirrors buildLibraryCounts (routes/library.ts) exactly: a row that is
  // watched contributes only to `watched`; otherwise it contributes to
  // inProgress (position > 0) and continueCount (>= 15s and unfinished).
  const watched = watch.watched === true
  const incomplete = !(watch.duration > 0)
    || !(watch.position / watch.duration >= 0.95 || watch.duration - watch.position <= 5)
  const inProgress = !watched && watch.position > 0
  const continuing = !watched && watch.position >= 15 && incomplete
  return `${watched ? 1 : 0}${inProgress ? 1 : 0}${continuing ? 1 : 0}`
}

export function refreshWatchFacetSignatures(): void {
  watchFacetSignatures.clear()
  for (const [key, watch] of Object.entries(data.watchState)) {
    watchFacetSignatures.set(key, watchFacetSignature(watch))
  }
}

// The two writes that make up one progress report. Shared by the separate
// helpers below and by the combined transactional path.
export function writeWatchRow(profileId: string, videoId: string): void {
  const watch = data.watchState[watchKey(profileId, videoId)]
  if (watch) {
    upsertWatchRow().run(profileId, videoId, watch.position, watch.duration, watch.watched ? 1 : 0, watch.lastPlayedAt)
  } else {
    // Removing the history record also removes the video's contribution to
    // watch statistics, so both views always tell the same story.
    db.prepare('DELETE FROM watch_state WHERE profile_id = ? AND video_id = ?').run(profileId, videoId)
    db.prepare('DELETE FROM play_events WHERE profile_id = ? AND video_id = ?').run(profileId, videoId)
  }
}

export function writePlayEventRow(profileId: string, videoId: string, position: number): void {
  const now = Date.now()
  const open = db.prepare(
    'SELECT id, last_active_at, last_position FROM play_events WHERE video_id = ? AND profile_id = ? ORDER BY started_at DESC, id DESC LIMIT 1'
  ).get(videoId, profileId) as { id: number; last_active_at: number; last_position: number } | undefined
  if (open && now - open.last_active_at <= PLAY_SESSION_GAP_MS) {
    const credit = position - open.last_position
    db.prepare('UPDATE play_events SET last_active_at = ?, last_position = ?, seconds_watched = seconds_watched + ? WHERE id = ?')
      .run(now, position, credit > 0 && credit <= PLAY_EVENT_MAX_CREDIT_S ? credit : 0, open.id)
  } else {
    db.prepare('INSERT INTO play_events (video_id, profile_id, started_at, last_active_at, last_position, seconds_watched) VALUES (?, ?, ?, ?, ?, 0)')
      .run(videoId, profileId, now, now, position)
  }
}

export function persistWatchProgress(profileId: string, videoId: string, position: number): void {
  const key = watchKey(profileId, videoId)
  const signature = watchFacetSignature(data.watchState[key] ?? null)
  if (watchFacetSignatures.get(key) !== signature) {
    watchFacetSignatures.set(key, signature)
    noteFacetsChanged()
  }
  prunePlayEvents()
  guardedPersist(() => { runWatchProgressTx(profileId, videoId, position) })
  maybeAutoBackupDatabase()
}

export function persistWatch(profileId: string, videoId: string): void {
  const key = watchKey(profileId, videoId)
  const signature = watchFacetSignature(data.watchState[key] ?? null)
  if (watchFacetSignatures.get(key) !== signature) {
    watchFacetSignatures.set(key, signature)
    noteFacetsChanged()
  }
  guardedPersist(() => { writeWatchRow(profileId, videoId) })
  maybeAutoBackupDatabase()
}

export function clearWatchRows(): void {
  noteFacetsChanged()
  guardedPersist(() => {
    db.prepare('DELETE FROM watch_state').run()
    db.prepare('DELETE FROM play_events').run()
  })
  watchFacetSignatures.clear()
  maybeAutoBackupDatabase()
}

// --- Play events (per-session watch statistics) ---

// Reports keep extending the open session until a silence of this size, so a
// paused tab or a closed laptop starts a fresh row instead of inflating one.
const PLAY_SESSION_GAP_MS = 10 * 60 * 1000
// Position jumps beyond this are seeks, not watch time; backwards jumps
// (rewinds) simply credit nothing.
const PLAY_EVENT_MAX_CREDIT_S = 60
// The session log has no natural end: without a retention window it grows for
// as long as the library is used, and every statistics query scans it. One
// year keeps year-over-year comparisons possible while bounding the table.
const PLAY_EVENT_RETENTION_DAYS = 365
// Pruning is cheap (one indexed range delete) but not free; run it at most once
// per day instead of on every progress report.
const PLAY_EVENT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
let lastPlayEventPruneAt = 0

export function prunePlayEvents(now = Date.now()): void {
  if (now - lastPlayEventPruneAt < PLAY_EVENT_PRUNE_INTERVAL_MS) return
  lastPlayEventPruneAt = now
  guardedPersist(() => {
    db.prepare('DELETE FROM play_events WHERE started_at < ?')
      .run(now - PLAY_EVENT_RETENTION_DAYS * 86400000)
  })
}

// Clearing the log alone: the watch_state rows (progress and watched flags)
// stay, so statistics reset without losing resume positions. The history page
// offers this next to the destructive full clear.
export function clearPlayEvents(): number {
  let cleared = 0
  guardedPersist(() => {
    // Read the exact row count inside the same transaction: the caller reports
    // this number back to the UI, and a windowed statistics query only counts
    // the rows inside its date range.
    cleared = (db.prepare('SELECT COUNT(*) AS count FROM play_events').get() as { count: number }).count
    db.prepare('DELETE FROM play_events').run()
  })
  maybeAutoBackupDatabase()
  return cleared
}

// Records one progress report into the session log: extends the open session
// while reports keep arriving, otherwise opens a new one.
export function recordPlayEvent(profileId: string, videoId: string, position: number): void {
  prunePlayEvents()
  guardedPersist(() => { writePlayEventRow(profileId, videoId, position) })
  maybeAutoBackupDatabase()
}

// Watch statistics over the session log. `days` scopes the daily curve; the
// all-time total and the top list cover whatever the retention window kept.
// Statistics are per profile: the session rows carry the profile that played.
export function getPlayStats(days: number, profileId: string): PlayStats {
  const now = new Date()
  const dayKey = (ts: number) => {
    const d = new Date(ts)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const daily: PlayStats['daily'] = []
  const dayIndex = new Map<string, number>()
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(now.getTime() - i * 86400000)
    dayIndex.set(key, daily.length)
    daily.push({ day: key, seconds: 0, plays: 0 })
  }
  for (const row of db.prepare(
    'SELECT video_id, started_at, seconds_watched FROM play_events WHERE started_at >= ? AND profile_id = ?'
  ).all(now.getTime() - days * 86400000, profileId) as Array<{ video_id: string; started_at: number; seconds_watched: number }>) {
    const index = dayIndex.get(dayKey(row.started_at))
    if (index !== undefined) {
      daily[index].seconds += row.seconds_watched
      daily[index].plays += 1
    }
  }
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const weekStart = todayStart - ((now.getDay() + 6) % 7) * 86400000
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  // Each window is an indexed range query against play_events_started_at_idx
  // instead of one full-table pass whose cost grows with the whole log. The
  // all-time pair still reads the table, but retention keeps it bounded to one
  // year of sessions.
  const windowTotals = (since: number) => db.prepare(
    'SELECT COALESCE(SUM(seconds_watched), 0) AS seconds, COUNT(*) AS plays FROM play_events WHERE started_at >= ? AND profile_id = ?'
  ).get(since, profileId) as { seconds: number; plays: number }
  const todayTotals = windowTotals(todayStart)
  const weekTotals = windowTotals(weekStart)
  const monthTotals = windowTotals(monthStart)
  // The "all" figures are bounded by the retention window anyway; adding the
  // range predicate lets SQLite use play_events_started_at_idx instead of
  // scanning the whole table (which is what made stats slow down over months).
  const retentionStart = now.getTime() - PLAY_EVENT_RETENTION_DAYS * 86400000
  const allTotals = db.prepare(
    'SELECT COALESCE(SUM(seconds_watched), 0) AS seconds, COUNT(*) AS plays FROM play_events WHERE started_at >= ? AND profile_id = ?'
  ).get(retentionStart, profileId) as { seconds: number; plays: number }
  const today = todayTotals.seconds
  const week = weekTotals.seconds
  const month = monthTotals.seconds
  const all = allTotals.seconds
  const plays = allTotals.plays
  const top = (db.prepare(
    'SELECT video_id, SUM(seconds_watched) AS seconds, COUNT(*) AS plays FROM play_events WHERE started_at >= ? AND profile_id = ? GROUP BY video_id ORDER BY seconds DESC LIMIT 5'
  ).all(retentionStart, profileId) as Array<{ video_id: string; seconds: number; plays: number }>)
    .map(row => ({ videoId: row.video_id, seconds: row.seconds, plays: row.plays }))
  return { daily, totals: { today, week, month, all, plays }, top }
}
