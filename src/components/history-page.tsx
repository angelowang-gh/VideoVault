import { useMemo, useState } from 'react'
import { useApp } from '@/lib/store'
import { formatFileSize, formatDuration } from '@/lib/utils'
import type { VideoFile, WatchState } from '@/lib/types'
import { History, Trash2, X, Loader2, BarChart3 } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { Thumbnail } from './video-card'
import { cn } from '@/lib/utils'

// Watch time credited to a record: finished videos count their full duration,
// unfinished ones only the position reached.
function watchSeconds(watch: WatchState): number {
  if (watch.watched && watch.duration > 0) return watch.duration
  return watch.position
}

function formatTotalDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} sec`
  const h = Math.floor(seconds / 3600)
  const m = Math.round((seconds % 3600) / 60)
  if (h > 0) return `${h} h ${m} min`
  return `${m} min`
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

export function HistoryPage() {
  const { videos, clearWatchHistory, setVideoWatched } = useApp()
  const { confirm, dialog } = useConfirm()
  const [busy, setBusy] = useState(false)

  const entries = useMemo(
    () => videos
      .filter(v => v.watch !== null)
      .sort((a, b) => (b.watch?.lastPlayedAt ?? 0) - (a.watch?.lastPlayedAt ?? 0)),
    [videos],
  )

  const handleClear = async () => {
    if (busy || entries.length === 0) return
    const ok = await confirm(`Clear all ${entries.length} history entries?\nEvery video's progress and watched flag will be removed. This cannot be undone.`)
    if (!ok) return
    setBusy(true)
    try {
      await clearWatchHistory()
    } finally {
      setBusy(false)
    }
  }

  const removeEntry = async (video: VideoFile) => {
    if (busy) return
    setBusy(true)
    try {
      await setVideoWatched(video.id, false)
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
        <Button
          variant={entries.length > 0 ? 'outline' : 'ghost'}
          size="sm"
          disabled={busy || entries.length === 0}
          onClick={handleClear}
        >
          {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
          Clear history
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {entries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <History className="h-8 w-8" />
            <p className="text-sm">No play history yet</p>
            <p className="text-xs text-muted-foreground">Played videos will appear here over time</p>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-6">
            <WatchStats entries={entries} />
            <div className="space-y-2">
              {entries.map(video => (
                <HistoryRow key={video.id} video={video} busy={busy} onRemove={() => removeEntry(video)} />
              ))}
            </div>
          </div>
        )}
      </div>
      {dialog}
    </div>
  )
}

// Overview derived from the same watch records shown below: totals, a weekly
// trend of when videos were played, and the longest watches.
function WatchStats({ entries }: { entries: VideoFile[] }) {
  const stats = useMemo(() => {
    let totalSeconds = 0
    let watchedCount = 0
    // 8 buckets ending with the current week (weeks start on Monday).
    const now = new Date()
    const mondayOffset = (now.getDay() + 6) % 7
    const currentWeekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - mondayOffset).getTime()
    const weeks = Array.from({ length: 8 }, (_, i) => ({
      start: currentWeekStart - (7 - i) * WEEK_MS,
      count: 0,
    }))
    const firstWeekStart = weeks[0].start
    for (const video of entries) {
      const watch = video.watch!
      totalSeconds += watchSeconds(watch)
      if (watch.watched) watchedCount++
      if (watch.lastPlayedAt >= firstWeekStart) {
        const index = Math.min(7, Math.floor((watch.lastPlayedAt - firstWeekStart) / WEEK_MS))
        weeks[index].count++
      }
    }
    const top = [...entries]
      .sort((a, b) => watchSeconds(b.watch!) - watchSeconds(a.watch!))
      .filter((video, i, all) => watchSeconds(video.watch!) > 0
        && (i === 0 || watchSeconds(video.watch!) !== watchSeconds(all[i - 1].watch!)))
      .slice(0, 5)
    return { totalSeconds, watchedCount, weeks, top }
  }, [entries])

  const maxCount = Math.max(1, ...stats.weeks.map(week => week.count))

  return (
    <section aria-label="Watch statistics" className="rounded-xl border border-border bg-card p-4">
      <div className="mb-3 flex items-center gap-2">
        <BarChart3 className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold text-foreground">Watch Statistics</h3>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <StatCard label="Total watch time" value={formatTotalDuration(stats.totalSeconds)} />
        <StatCard label="Watched" value={String(stats.watchedCount)} hint={`of ${entries.length} played`} />
        <StatCard label="This week" value={String(stats.weeks[7].count)} />
      </div>
      <div className="mt-4">
        <p className="mb-2 text-xs text-muted-foreground">Last 8 weeks</p>
        <div className="flex h-24 items-stretch gap-2">
          {stats.weeks.map((week, i) => {
            const date = new Date(week.start)
            const label = `${date.getMonth() + 1}/${date.getDate()}`
            const active = i === 7
            return (
              <div key={week.start} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                <div className="flex h-20 w-full items-end">
                  <div
                    title={`${label}: ${week.count} played`}
                    className={cn('w-full rounded-t transition-smooth', week.count > 0 ? (active ? 'bg-primary' : 'bg-primary/50') : 'bg-surface')}
                    style={{ height: week.count > 0 ? `${Math.max(8, (week.count / maxCount) * 100)}%` : '4%' }}
                  />
                </div>
                <span className={cn('text-[10px] tabular-nums', active ? 'text-foreground' : 'text-muted-foreground')}>{label}</span>
              </div>
            )
          })}
        </div>
      </div>
      {stats.top.length > 0 && (
        <div className="mt-4">
          <p className="mb-2 text-xs text-muted-foreground">Top 5 by watch time</p>
          <div className="space-y-1.5">
            {stats.top.map(video => (
              <a
                key={video.id}
                href={`/video/${video.id}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-3 rounded-lg border border-border bg-surface/50 p-1.5 transition-smooth hover:bg-surface-hover"
              >
                <span className="relative block h-10 w-16 shrink-0 overflow-hidden rounded-md bg-surface">
                  <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} />
                </span>
                <span className="min-w-0 flex-1 truncate text-xs text-foreground" title={video.name}>{video.name}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatDuration(watchSeconds(video.watch!))}</span>
              </a>
            ))}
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

function HistoryRow({ video, busy, onRemove }: { video: VideoFile; busy: boolean; onRemove: () => void }) {
  const watch = video.watch!
  const playerUrl = `/video/${video.id}`
  const pct = watch.duration > 0 ? Math.min(100, Math.round((watch.position / watch.duration) * 100)) : 0
  return (
    <div className="group flex items-center gap-4 rounded-xl border border-border bg-card p-3 transition-smooth hover:bg-surface-hover">
      <a href={playerUrl} target="_blank" rel="noopener noreferrer" className="relative block h-16 w-28 shrink-0 overflow-hidden rounded-lg bg-surface">
        <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} />
        {watch.watched && (
          <span className="absolute bottom-1 left-1 z-10 rounded bg-primary/90 px-1 py-0.5 text-[8px] font-bold text-primary-foreground">
            Watched
          </span>
        )}
      </a>
      <div className="min-w-0 flex-1">
        <a
          href={playerUrl}
          target="_blank"
          rel="noopener noreferrer"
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
