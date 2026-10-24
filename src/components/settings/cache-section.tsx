import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { Trash2, Image, RefreshCw, Loader2 } from 'lucide-react'
import { Button } from '../ui/button'
import { formatFileSize } from '@/lib/utils'
import { toast } from '../ui/toast'
import type { CacheRebuildProgress } from '@/lib/types'

// Derived-cache census + capacity limit for the transcode caches (LRU
// eviction) + one-click rebuild of missing thumbnails and shots.
const CACHE_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 5 * 1024 ** 3, label: '5 GB' },
  { value: 10 * 1024 ** 3, label: '10 GB' },
  { value: 20 * 1024 ** 3, label: '20 GB' },
  { value: 50 * 1024 ** 3, label: '50 GB' },
  { value: 100 * 1024 ** 3, label: '100 GB' },
  { value: 0, label: 'Unlimited' },
]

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

  const setLimit = async (limitBytes: number) => {
    try {
      await api.updateCacheLimit(limitBytes)
      setStats(prev => prev ? { ...prev, cacheLimitBytes: limitBytes } : prev)
      toast(limitBytes === 0
        ? 'Cache limit removed — nothing is evicted automatically'
        : 'Cache limit updated — the oldest derived caches (HLS, remuxed, screenshots, thumbnails) evict automatically beyond it', 'success')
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
  // Everything the LRU eviction actually manages; face crops stay out (they
  // have no cheap re-derivation path).
  const evictableBytes = stats
    ? (stats.caches.hls?.bytes ?? 0) + (stats.caches.remuxed?.bytes ?? 0)
      + (stats.caches.shots?.bytes ?? 0) + (stats.caches.thumbnails?.bytes ?? 0)
    : 0
  const overLimit = !!stats && stats.cacheLimitBytes > 0 && evictableBytes > stats.cacheLimitBytes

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
            <span className="text-xs text-muted-foreground">Derived cache limit (HLS, remuxed, screenshots, thumbnails — least-recently-used goes first)</span>
            <select
              value={String(stats.cacheLimitBytes)}
              onChange={e => void setLimit(Number(e.target.value))}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              {CACHE_LIMIT_OPTIONS.map(option => (
                <option key={option.value} value={String(option.value)}>{option.label}</option>
              ))}
            </select>
            <Button variant="outline" size="sm" disabled={evicting} onClick={() => void evictNow()}>
              {evicting ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
              Clean now
            </Button>
          </div>
          <p className={`mt-1.5 text-[11px] tabular-nums ${overLimit ? 'text-destructive' : 'text-muted-foreground'}`}>
            Managed caches currently use {formatFileSize(evictableBytes)}
            {stats.cacheLimitBytes > 0
              ? ` of ${formatFileSize(stats.cacheLimitBytes)}`
              : ' (no limit)'}
            {overLimit ? ' — over the limit, the oldest entries go on the next playback or cleanup pass' : ''}
          </p>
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
