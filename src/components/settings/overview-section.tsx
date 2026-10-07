import { useMemo } from 'react'
import { useApp } from '@/lib/store'
import { BarChart3 } from 'lucide-react'
import { formatFileSize } from '@/lib/utils'

export function StatsSection() {
  const { videos } = useApp()
  const stats = useMemo(() => {
    let totalDuration = 0
    let unknownDuration = 0
    let totalSize = 0
    let watched = 0
    let inProgress = 0
    const ratings: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
    for (const video of videos) {
      totalSize += video.size
      if (video.meta.duration && video.meta.duration > 0) totalDuration += video.meta.duration
      else unknownDuration++
      const watch = video.watch
      if (watch?.watched) watched++
      else if (watch && watch.position > 0) inProgress++
      ratings[video.meta.rating] = (ratings[video.meta.rating] || 0) + 1
    }
    const hours = Math.floor(totalDuration / 3600)
    const minutes = Math.round((totalDuration % 3600) / 60)
    return {
      total: videos.length,
      durationText: `${hours} h ${minutes} min`,
      unknownDuration,
      totalSize,
      watched,
      watchedPct: videos.length ? Math.round((watched / videos.length) * 100) : 0,
      inProgress,
      ratings,
    }
  }, [videos])

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <BarChart3 className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Library Overview</h3>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Total videos" value={String(stats.total)} />
        <StatTile
          label="Total duration"
          value={stats.durationText}
          sub={stats.unknownDuration > 0 ? `${stats.unknownDuration} video(s) without a probed duration` : undefined}
        />
        <StatTile label="Total size" value={formatFileSize(stats.totalSize)} />
        <StatTile
          label="Watched"
          value={String(stats.watched)}
          sub={`${stats.watchedPct}% · ${stats.inProgress} in progress`}
        />
      </div>
      <div className="mt-3 rounded-lg border border-border p-3">
        <p className="mb-2 text-xs text-muted-foreground">Rating distribution</p>
        <div className="space-y-1.5">
          {[5, 4, 3, 2, 1, 0].map(rating => {
            const count = stats.ratings[rating] || 0
            const pct = stats.total ? Math.round((count / stats.total) * 100) : 0
            return (
              <div key={rating} className="flex items-center gap-2 text-xs">
                <span className="w-14 shrink-0 text-muted-foreground">
                  {rating === 0 ? 'Unrated' : '★'.repeat(rating)}
                </span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface">
                  <div
                    className="h-full rounded-full bg-primary/70 transition-smooth"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="w-14 shrink-0 text-right text-muted-foreground">
                  {count} · {pct}%
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}

function StatTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold text-foreground">{value}</p>
      {sub && <p className="mt-0.5 text-[10px] text-muted-foreground">{sub}</p>}
    </div>
  )
}
