import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { Trash2, Image, RefreshCw, Loader2 } from 'lucide-react'
import { Button } from '../ui/button'
import { formatFileSize } from '@/lib/utils'
import { toast } from '../ui/toast'
import type { CacheRebuildProgress } from '@/lib/types'

// Derived-cache census + per-tier capacity limits (LRU eviction) + one-click
// rebuild of missing thumbnails and shots. Thumbnails are census-only: they
// are never evicted (tiny to keep, an ffmpeg pass each to rebuild).
const CACHE_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 5 * 1024 ** 3, label: '5 GB' },
  { value: 10 * 1024 ** 3, label: '10 GB' },
  { value: 20 * 1024 ** 3, label: '20 GB' },
  { value: 50 * 1024 ** 3, label: '50 GB' },
  { value: 100 * 1024 ** 3, label: '100 GB' },
  { value: 0, label: 'Unlimited' },
]

const SHOTS_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1 * 1024 ** 3, label: '1 GB' },
  { value: 2 * 1024 ** 3, label: '2 GB' },
  { value: 4 * 1024 ** 3, label: '4 GB' },
  { value: 10 * 1024 ** 3, label: '10 GB' },
  { value: 0, label: 'Unlimited' },
]

// A limit set outside these lists (API, older default) must still show up.
function withCurrentOption(options: Array<{ value: number; label: string }>, current: number) {
  if (options.some(option => option.value === current)) return options
  const regular = options.filter(option => option.value !== 0)
  const unlimited = options.find(option => option.value === 0)!
  return [...regular, { value: current, label: `${formatFileSize(current)} (current)` }, unlimited]
}

export function CacheSection() {
  const [stats, setStats] = useState<Awaited<ReturnType<typeof api.getCacheStats>> | null>(null)
  const [progress, setProgress] = useState<CacheRebuildProgress | null>(null)
  const [starting, setStarting] = useState(false)
  const [evicting, setEvicting] = useState(false)

  useEffect(() => {
    let stopped = false
    const loadStats = () => api.getCacheStats().then(data => { if (!stopped) setStats(data) }).catch(() => {})
    void loadStats()
    const timer = setInterval(() => {
      api.getCacheRebuildProgress().then(data => {
        if (stopped) return
        setProgress(data)
        if (!data.running) loadStats()
      }).catch(() => {})
    }, 1500)
    return () => { stopped = true; clearInterval(timer) }
  }, [])

  const start = async () => {
    setStarting(true)
    try {
      await api.startCacheRebuild()
      toast('Cache rebuild started — missing thumbnails and shots regenerate in the background', 'success')
    } catch (err) {
      toast(`Rebuild failed to start: ${(err as Error).message}`, 'error')
    } finally {
      setStarting(false)
    }
  }

  const setLimits = async (limits: { limitBytes?: number; shotsLimitBytes?: number }) => {
    try {
      const next = await api.updateCacheLimit(limits)
      setStats(prev => prev ? { ...prev, cacheLimitBytes: next.limitBytes, shotsCacheLimitBytes: next.shotsLimitBytes } : prev)
      const tier = limits.limitBytes !== undefined ? 'Transcode cache' : 'Screenshot cache'
      const value = limits.limitBytes !== undefined ? next.limitBytes : next.shotsLimitBytes
      toast(value === 0
        ? `${tier} limit removed — nothing is evicted automatically`
        : `${tier} limit updated — its least-recently-used entries evict automatically beyond it`, 'success')
    } catch (err) {
      toast(`Failed to update the limit: ${(err as Error).message}`, 'error')
    }
  }

  const evictNow = async () => {
    setEvicting(true)
    try {
      const result = await api.evictCaches()
      toast(result.freedBytes > 0
        ? `Freed ${formatFileSize(result.freedBytes)} from ${result.evicted.length} cache ${result.evicted.length === 1 ? 'entry' : 'entries'}`
        : 'Caches are already within the limit — nothing to clean', 'success')
      api.getCacheStats().then(setStats).catch(() => {})
    } catch (err) {
      toast(`Cache cleanup failed: ${(err as Error).message}`, 'error')
    } finally {
      setEvicting(false)
    }
  }

  const entries = stats ? Object.entries(stats.caches) : []
  const pct = progress && progress.total > 0 ? Math.round(progress.done / progress.total * 100) : 0
  // Each quota governs its own tier only; face crops and thumbnails stay out
  // (they have no cheap re-derivation path / are tiny to keep).
  const transcodeBytes = stats
    ? (stats.caches.hls?.bytes ?? 0) + (stats.caches.remuxed?.bytes ?? 0)
    : 0
  const shotsBytes = stats ? (stats.caches.shots?.bytes ?? 0) : 0
  const overTranscode = !!stats && stats.cacheLimitBytes > 0 && transcodeBytes > stats.cacheLimitBytes
  const overShots = !!stats && stats.shotsCacheLimitBytes > 0 && shotsBytes > stats.shotsCacheLimitBytes

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Image className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Derived caches</h3>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        Thumbnails, screenshots, remux twins, HLS streams and face crops regenerate automatically when missing. The database backup carries a manifest of what existed when it was taken.
      </p>
      {stats && (
        <div className="mb-3 grid grid-cols-2 gap-2 lg:grid-cols-5">
          {entries.map(([name, entry]) => (
            <div key={name} className="rounded-lg border border-border px-2.5 py-2">
              <p className="text-[11px] capitalize text-muted-foreground">{name}</p>
              <p className="text-xs font-medium tabular-nums text-foreground">{entry.files} · {formatFileSize(entry.bytes)}</p>
            </div>
          ))}
        </div>
      )}
      {stats && (
        <div className="mb-3 rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Transcode cache limit (HLS runs + remuxed twins — least-recently-used goes first)</span>
            <select
              value={String(stats.cacheLimitBytes)}
              onChange={e => void setLimits({ limitBytes: Number(e.target.value) })}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              {withCurrentOption(CACHE_LIMIT_OPTIONS, stats.cacheLimitBytes).map(option => (
                <option key={option.value} value={String(option.value)}>{option.label}</option>
              ))}
            </select>
          </div>
          <p className={`mt-1.5 text-[11px] tabular-nums ${overTranscode ? 'text-destructive' : 'text-muted-foreground'}`}>
            HLS + remuxed currently use {formatFileSize(transcodeBytes)}
            {stats.cacheLimitBytes > 0
              ? ` of ${formatFileSize(stats.cacheLimitBytes)}`
              : ' (no limit)'}
            {overTranscode ? ' — over the limit, the oldest entries go on the next playback or cleanup pass' : ''}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Screenshot cache limit (chapter shots only — thumbnails are never evicted)</span>
            <select
              value={String(stats.shotsCacheLimitBytes)}
              onChange={e => void setLimits({ shotsLimitBytes: Number(e.target.value) })}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              {withCurrentOption(SHOTS_LIMIT_OPTIONS, stats.shotsCacheLimitBytes).map(option => (
                <option key={option.value} value={String(option.value)}>{option.label}</option>
              ))}
            </select>
          </div>
          <p className={`mt-1.5 text-[11px] tabular-nums ${overShots ? 'text-destructive' : 'text-muted-foreground'}`}>
            Screenshots currently use {formatFileSize(shotsBytes)}
            {stats.shotsCacheLimitBytes > 0
              ? ` of ${formatFileSize(stats.shotsCacheLimitBytes)}`
              : ' (no limit)'}
            {overShots ? ' — over the limit, the least-recently-browsed shots regenerate on demand when evicted' : ''}
          </p>
          <div className="mt-3">
            <Button variant="outline" size="sm" disabled={evicting} onClick={() => void evictNow()}>
              {evicting ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
              Clean now
            </Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" disabled={!!progress?.running || starting} onClick={() => void start()}>
          <RefreshCw className="mr-1 h-3.5 w-3.5" />
          Rebuild missing thumbnails &amp; shots
        </Button>
        {progress?.running && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {progress.done}/{progress.total} videos ({pct}%){progress.failed > 0 ? ` · ${progress.failed} failed` : ''}
          </span>
        )}
        {progress && !progress.running && progress.finishedAt ? (
          <span className="text-xs text-muted-foreground">Last rebuild finished</span>
        ) : null}
      </div>
    </section>
  )
}
