import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { cn, formatDuration } from '@/lib/utils'
import type { VideoFile, VideoShot } from '@/lib/types'
import { X, RefreshCw } from 'lucide-react'

interface ShotsModalProps {
  video: VideoFile
  onClose: () => void
}

// Dialog showing 12 screenshots taken at random points of the video.
// The first open generates (and disk-caches) them server-side via ffmpeg;
// "Regenerate" discards the cache and samples fresh random timestamps.
export function ShotsModal({ video, onClose }: ShotsModalProps) {
  const [shots, setShots] = useState<VideoShot[] | null>(null)
  const [version, setVersion] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [regenerating, setRegenerating] = useState(false)

  useEffect(() => {
    let cancelled = false
    setShots(null)
    setError(null)
    api.getVideoShots(video.id)
      .then(data => { if (!cancelled) { setShots(data.shots); setVersion(data.version) } })
      .catch(err => { if (!cancelled) setError((err as Error).message) })
    return () => { cancelled = true }
  }, [video.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const handleRegenerate = async () => {
    if (regenerating) return
    setRegenerating(true)
    try {
      const data = await api.regenerateVideoShots(video.id)
      setShots(data.shots)
      setVersion(data.version)
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setRegenerating(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm p-4 animate-fade-in" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-xl border border-border bg-card shadow-card-hover animate-scale-in"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">Random Screenshots</h3>
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={video.name}>{video.name}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              onClick={handleRegenerate}
              disabled={regenerating || (!shots && !error)}
              className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth disabled:pointer-events-none disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', regenerating && 'animate-spin')} />
              Regenerate
            </button>
            <button
              onClick={onClose}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="overflow-y-auto scrollbar-thin p-4">
          {error ? (
            <div className="flex flex-col items-center gap-3 py-10">
              <p className="text-sm text-muted-foreground">{error}</p>
              <button onClick={handleRegenerate} className="text-xs text-primary hover:underline underline-offset-2">
                Try again
              </button>
            </div>
          ) : !shots ? (
            <div className="flex flex-col items-center justify-center gap-3 py-10">
              <div className="h-6 w-6 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              <p className="text-xs text-muted-foreground">Generating 12 screenshots…</p>
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-2">
              {shots.map(shot => (
                <div key={shot.url} className="relative overflow-hidden rounded-lg border border-border bg-surface">
                  <img
                    src={`${shot.url}?v=${version}`}
                    alt={`Screenshot at ${formatDuration(shot.time)}`}
                    loading="lazy"
                    className="aspect-video w-full object-cover"
                  />
                  <span className="absolute bottom-1 right-1 rounded bg-background/80 px-1 py-0.5 text-[10px] font-medium text-muted-foreground backdrop-blur-sm">
                    {formatDuration(shot.time)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
