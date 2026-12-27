import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useLibraryData, useMemberRevision, useStoreActions } from '@/lib/store'
import { api, isLocalClient } from '@/lib/api'
import { formatFileSize, formatDuration } from '@/lib/utils'
import type { VideoFile, PlayStats, WatchHistoryEntry } from '@/lib/types'
import { History, Trash2, X, Loader2, BarChart3, Download } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { saveManyOffline } from './player/offline-button'
import { detectOfflinePlaybackSupport } from '@/lib/offline'
import { Thumbnail } from './video-card'
import { cn } from '@/lib/utils'

function formatTotalDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} sec`
  const h = Math.floor(seconds / 3600)
  const m = Math.round((seconds % 3600) / 60)
  if (h > 0) return `${h} h ${m} min`
  return `${m} min`
}

export function HistoryPage() {
  // Library rows, the member revision and two write actions — each its own
  // subscription, so a tag edit or a selection toggle never re-renders this page.
  const { videos } = useLibraryData()
  const memberRevision = useMemberRevision()
  const { clearWatchHistory, setVideoWatched } = useStoreActions()
  const { confirm, dialog } = useConfirm()
  const [busy, setBusy] = useState(false)
  const [statsBusy, setStatsBusy] = useState(false)
  // Each refresh counts itself in and only the latest answer may write. The
  // requests are refired on a member switch and after every mutation, so
  // answers can land out of order: the previous member's slow answer must not
  // overwrite the current one's, and a refresh after a mutation must not be
  // undone by the request it superseded.
  const statsRequest = useRef(0)
  // An answer is kept with the member it was asked for. The store has already
  // replaced its rows by the time the revision changes, so these two answers
  // are the only thing left on the page that belongs to the previous member:
  // they stay off screen until the current member's own answer lands.
  const [statsAnswer, setStatsAnswer] = useState<{ revision: number; stats: PlayStats } | null>(null)
  const refreshStats = useCallback(() => {
    // Stats live in the server's play-event log; they change whenever a
    // history entry is removed, so refetch after every mutation too.
    const request = ++statsRequest.current
    const revision = memberRevision
    api.getWatchStats(30)
      .then(next => { if (request === statsRequest.current) setStatsAnswer({ revision, stats: next }) })
      .catch(() => {})
  }, [memberRevision])
  const stats = statsAnswer?.revision === memberRevision ? statsAnswer.stats : null
  // History itself must cover the whole library: the store only holds the
  // grid's paginated window, so deriving entries from it silently drops every
  // record beyond the first loaded page. null until the first fetch answers —
  // the window slice below is the fallback while loading or when it fails.
  const [historyAnswer, setHistoryAnswer] = useState<{ revision: number; entries: WatchHistoryEntry[] } | null>(null)
  // Same rule as the stats: the latest answer wins.
  const historyRequest = useRef(0)
  const refreshHistory = useCallback(() => {
    const request = ++historyRequest.current
    const revision = memberRevision
    api.getWatchHistory()
      .then(result => { if (request === historyRequest.current) setHistoryAnswer({ revision, entries: result.entries }) })
      // A superseded request failing says nothing about the member on screen.
      .catch(() => { if (request === historyRequest.current) setHistoryAnswer(null) })
  }, [memberRevision])
  const remoteEntries = historyAnswer?.revision === memberRevision ? historyAnswer.entries : null
  // Both answer for the current member, and both change with it.
  useEffect(() => { refreshStats() }, [refreshStats])
  useEffect(() => { refreshHistory() }, [refreshHistory])

  const loadedById = useMemo(() => new Map(videos.map(v => [v.id, v])), [videos])
  const entries = useMemo<WatchHistoryEntry[]>(() => {
    if (remoteEntries) return remoteEntries
    return videos
      .filter(v => v.watch !== null)
      .sort((a, b) => (b.watch?.lastPlayedAt ?? 0) - (a.watch?.lastPlayedAt ?? 0))
      .map(v => ({ id: v.id, name: v.name, size: v.size, watch: v.watch! }))
  }, [remoteEntries, videos])

  // The history covers the whole library, so it can be thousands of rows:
  // window the list instead of mounting every row's buttons and thumbnail.
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowVirtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 76,
    overscan: 8,
    getItemKey: index => entries[index].id,
  })

  // Recent-plays prefetch: download the 5 most recently played videos as
  // offline copies, one by one. It writes the same copies the player's "Save
  // an offline copy" does, so it is offered exactly where that button is.
  const [savingOffline, setSavingOffline] = useState<{ done: number; total: number } | null>(null)
  const offlinePlayback = detectOfflinePlaybackSupport()
  const handleSaveRecent = async () => {
    if (savingOffline) return
    const recent = entries.slice(0, 5).map(entry => ({ id: entry.id, name: entry.name, size: entry.size }))
    if (recent.length === 0) return
    setSavingOffline({ done: 0, total: recent.length })
    try {
      const result = await saveManyOffline(recent, (done, total) => setSavingOffline({ done, total }))
      const summary = 'Cached ' + result.saved + '/' + recent.length + ' recently played'
        + (result.failed.length > 0 ? ', ' + result.failed.length + ' failed' : '')
      toast(summary, result.failed.length > 0 ? 'error' : 'success')
    } finally {
      setSavingOffline(null)
    }
  }

  const handleClear = async () => {
    if (busy || entries.length === 0) return
    const ok = await confirm(`Clear all ${entries.length} history entries?\nEvery video's progress and watched flag will be removed. This cannot be undone.`)
    if (!ok) return
    setBusy(true)
    try {
      await clearWatchHistory()
      refreshStats()
      refreshHistory()
    } catch (err) {
      // Both clear endpoints are host-only, so a LAN client gets a 403. Without
      // this catch that became an unhandled rejection and the click did nothing
      // visible at all.
      toast(err instanceof Error ? `Couldn't clear history: ${err.message}` : "Couldn't clear history", 'error')
    } finally {
      setBusy(false)
    }
  }

  // The statistics log and the resume positions are separate datasets. This
  // clears only the log, so the bar chart and totals start over while every
  // video keeps its progress and watched flag.
  const handleClearStats = async () => {
    if (statsBusy) return
    const ok = await confirm('Clear the watch statistics log?\nThe daily chart and totals reset to zero. Video progress and watched flags are kept. This cannot be undone.')
    if (!ok) return
    setStatsBusy(true)
    try {
      const { cleared } = await api.clearWatchLog()
      toast(`${cleared} recorded session${cleared === 1 ? '' : 's'} removed`, 'info')
      refreshStats()
    } catch (err) {
      toast(err instanceof Error ? `Couldn't clear the log: ${err.message}` : "Couldn't clear the log", 'error')
    } finally {
      setStatsBusy(false)
    }
  }

  const removeEntry = async (video: WatchHistoryEntry) => {
    if (busy) return
    const ok = await confirm(`Remove "${video.name}" from history?\nIts watch progress and watched flag will be cleared.`)
    if (!ok) return
    setBusy(true)
    try {
      await setVideoWatched(video.id, false)
      refreshStats()
      refreshHistory()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">Play History</h2>
          <span className="text-xs text-muted-foreground">{entries.length} entries</span>
        </div>
        <div className="flex items-center gap-2">
          {offlinePlayback.supported && (
            <Button
              variant="ghost"
              size="sm"
              disabled={!!savingOffline || entries.length === 0}
              title="Download the 5 most recently played videos as offline copies"
              onClick={() => void handleSaveRecent()}
            >
              {savingOffline ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1 h-3.5 w-3.5" />}
              {savingOffline ? `Caching recent plays ${savingOffline.done}/${savingOffline.total}` : 'Cache recent plays'}
            </Button>
          )}
          {isLocalClient && (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={statsBusy || !stats || stats.totals.plays === 0}
                title="Reset the statistics log and keep every video's progress"
                onClick={() => void handleClearStats()}
              >
                {statsBusy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <BarChart3 className="mr-1 h-3.5 w-3.5" />}
                Clear stats only
              </Button>
              <Button
                variant={entries.length > 0 ? 'outline' : 'ghost'}
                size="sm"
                disabled={busy || entries.length === 0}
                onClick={handleClear}
              >
                {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
                Clear history
              </Button>
            </>
          )}
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {entries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <History className="h-8 w-8" />
            <p className="text-sm">No play history yet</p>
            <p className="text-xs text-muted-foreground">Played videos will appear here over time</p>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-6">
            {stats && <WatchStats stats={stats} videos={videos} history={entries} />}
            <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
              {rowVirtualizer.getVirtualItems().map(item => {
                const video = entries[item.index]
                return (
                  <div
                    key={video.id}
                    data-index={item.index}
                    ref={rowVirtualizer.measureElement}
                    className="pb-2"
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
                  >
                    <HistoryRow
                      video={video}
                      coverVersion={loadedById.get(video.id)?.meta.cover?.version}
                      busy={busy}
                      onRemove={() => removeEntry(video)}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
      {dialog}
    </div>
  )
}

// Overview aggregated from the server's play-event log: real watched time per
// day/week/month, plus the longest sessions. Falls back silently to nothing
// while the request is in flight.
function WatchStats({ stats, videos, history }: { stats: PlayStats; videos: VideoFile[]; history: WatchHistoryEntry[] }) {
  // Names come from the server-side history first (it covers videos the grid
  // window never loaded), with the loaded rows filling in anything the
  // snapshot join missed.
  const nameById = useMemo(() => {
    const map = new Map(history.map(entry => [entry.id, entry.name] as const))
    for (const video of videos) if (!map.has(video.id)) map.set(video.id, video.name)
    return map
  }, [history, videos])
  const top = stats.top.filter(entry => nameById.has(entry.videoId) && entry.seconds >= 1)
  const daily = stats.daily
  const maxSeconds = Math.max(1, ...daily.map(d => d.seconds))

  return (
    <section aria-label="Watch statistics" className="rounded-xl border border-border bg-card p-4">
      <div className="mb-3 flex items-center gap-2">
        <BarChart3 className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold text-foreground">Watch Statistics</h3>
      </div>
      <div className="grid grid-cols-4 gap-3">
        <StatCard label="This week" value={formatTotalDuration(stats.totals.week)} />
        <StatCard label="This month" value={formatTotalDuration(stats.totals.month)} />
        <StatCard label="All time" value={formatTotalDuration(stats.totals.all)} />
        <StatCard label="Sessions" value={String(stats.totals.plays)} hint="recorded plays" />
      </div>
      <div className="mt-4">
        <p className="mb-2 text-xs text-muted-foreground">Last {daily.length} days · actual watch time · sessions older than a year are pruned automatically</p>
        <div className="flex h-24 items-stretch gap-1">
          {daily.map((day, i) => {
            const label = day.day.slice(5).replace('-', '/')
            const active = i === daily.length - 1
            // Label every 7th bar plus today, so 30 bars stay readable.
            const showLabel = i % 7 === 0 || active
            return (
              <div key={day.day} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                <div className="flex h-20 w-full items-end">
                  <div
                    title={`${label}: ${formatTotalDuration(day.seconds)} · ${day.plays} ${day.plays === 1 ? 'play' : 'plays'}`}
                    className={cn('w-full rounded-t transition-smooth', day.seconds > 0 ? (active ? 'bg-primary' : 'bg-primary/50') : 'bg-surface')}
                    style={{ height: day.seconds > 0 ? `${Math.max(8, (day.seconds / maxSeconds) * 100)}%` : '4%' }}
                  />
                </div>
                <span className={cn('text-[10px] tabular-nums', active ? 'text-foreground' : 'text-muted-foreground')}>
                  {showLabel ? label : ''}
                </span>
              </div>
            )
          })}
        </div>
      </div>
      {top.length > 0 && (
        <div className="mt-4">
          <p className="mb-2 text-xs text-muted-foreground">Top {top.length} by watch time</p>
          <div className="space-y-1.5">
            {top.map(entry => {
              const loaded = videos.find(v => v.id === entry.videoId)
              const name = loaded?.name ?? nameById.get(entry.videoId)!
              return (
                <a
                  key={entry.videoId}
                  href={`/video/${entry.videoId}`}
                  className="flex items-center gap-3 rounded-lg border border-border bg-surface/50 p-1.5 transition-smooth hover:bg-surface-hover"
                >
                  <span className="relative block h-10 w-16 shrink-0 overflow-hidden rounded-md bg-surface">
                    <Thumbnail key={`${entry.videoId}:${loaded?.meta.cover?.version ?? 0}`} videoId={entry.videoId} coverVersion={loaded?.meta.cover?.version} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground" title={name}>{name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {formatTotalDuration(entry.seconds)} · {entry.plays}×
                  </span>
                </a>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface/50 px-3 py-2.5">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className="mt-0.5 truncate text-sm font-semibold text-foreground" title={value}>{value}</p>
      {hint && <p className="text-[10px] text-muted-foreground">{hint}</p>}
    </div>
  )
}

function HistoryRow({ video, coverVersion, busy, onRemove }: { video: WatchHistoryEntry; coverVersion?: number; busy: boolean; onRemove: () => void }) {
  const watch = video.watch
  const playerUrl = `/video/${video.id}`
  const pct = watch.duration > 0 ? Math.min(100, Math.round((watch.position / watch.duration) * 100)) : 0
  return (
    <div className="group flex items-center gap-4 rounded-xl border border-border bg-card p-3 transition-smooth hover:bg-surface-hover">
      <a href={playerUrl} className="relative block h-16 w-28 shrink-0 overflow-hidden rounded-lg bg-surface">
        <Thumbnail key={`${video.id}:${coverVersion ?? 0}`} videoId={video.id} coverVersion={coverVersion} />
        {watch.watched && (
          <span className="absolute bottom-1 left-1 z-10 rounded bg-primary/90 px-1 py-0.5 text-[8px] font-bold text-primary-foreground">
            Watched
          </span>
        )}
      </a>
      <div className="min-w-0 flex-1">
        <a
          href={playerUrl}
          title={video.name}
          className="block truncate text-sm font-medium text-foreground hover:text-primary transition-smooth"
        >
          {video.name}
        </a>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{new Date(watch.lastPlayedAt).toLocaleString()}</span>
          {watch.watched ? (
            <span className="text-primary">Watched</span>
          ) : (
            <span>
              Stopped at {formatDuration(watch.position)}
              {watch.duration > 0 ? ` / ${formatDuration(watch.duration)}（${pct}%）` : ''}
            </span>
          )}
          <span>{formatFileSize(video.size)}</span>
        </div>
        {!watch.watched && watch.duration > 0 && (
          <div className="mt-1.5 h-1 w-full max-w-64 overflow-hidden rounded-full bg-surface">
            <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <button
        onClick={onRemove}
        disabled={busy}
        title="Remove from history (clears progress and watched flag)"
        className={cn('shrink-0 rounded-md p-2 text-muted-foreground transition-smooth hover:bg-surface hover:text-foreground disabled:opacity-40')}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
