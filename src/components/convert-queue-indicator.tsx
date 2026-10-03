import { useEffect, useRef, useState } from 'react'
import { api } from '@/lib/api'
import { Loader2, MonitorPlay, RotateCcw, TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'

interface QueuePoll {
  running: boolean
  pendingCount: number
  name: string | null
  percent: number
  speed: number | null
  error: string | null
  failed: Array<{ videoId: string; name: string; reason: string }>
}

// Floating pill shown while the background transcode queue is working: the
// video currently converting with its progress, plus how many are still
// waiting. Failed conversions stay listed with a one-click retry until a
// retry succeeds; polls quietly and disappears when nothing remains.
export function ConvertQueueIndicator() {
  const [state, setState] = useState<QueuePoll>({ running: false, pendingCount: 0, name: null, percent: 0, speed: null, error: null, failed: [] })
  const [retrying, setRetrying] = useState<string | null>(null)
  const wasActiveRef = useRef(false)

  useEffect(() => {
    let stopped = false
    const poll = () => {
      api.getConvertQueue().then(queue => {
        if (stopped) return
        const failed = (queue.failed ?? []).map(({ videoId, name, reason }) => ({ videoId, name, reason }))
        const active = queue.running || queue.pending.length > 0 || failed.length > 0
        const next: QueuePoll = {
          running: queue.running,
          pendingCount: queue.pending.length,
          name: queue.current?.name ?? null,
          percent: queue.current?.percent ?? 0,
          speed: queue.current?.speed ?? null,
          error: queue.current?.error ?? null,
          failed,
        }
        if (wasActiveRef.current && !active) {
          // The queue just drained; keep the pill for a moment via the error
          // state only when the last video failed, otherwise disappear.
          if (next.error || next.failed.length) setState(next)
          else setState({ running: false, pendingCount: 0, name: null, percent: 0, speed: null, error: null, failed: [] })
        } else {
          setState(next)
        }
        wasActiveRef.current = active
      }).catch(() => { /* server unreachable; retry on the next tick */ })
    }
    poll()
    const timer = setInterval(poll, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [])

  const handleRetry = async (videoId: string) => {
    setRetrying(videoId)
    try {
      await api.convertVideo(videoId)
    } catch (err) {
      // The server refuses with a reason (e.g. the copy now exists); surface it briefly.
      setState(prev => ({ ...prev, error: (err as Error).message }))
    } finally {
      setRetrying(null)
    }
  }

  const active = state.running || state.pendingCount > 0 || state.failed.length > 0
  if (!active) return null

  return (
    <div className="fixed bottom-4 right-4 z-40 w-80 rounded-xl border border-border bg-card/95 px-4 py-2.5 shadow-card-hover backdrop-blur-sm animate-fade-in">
      <div className="flex items-center gap-2.5">
        <Loader2 className={cn('h-4 w-4 shrink-0 text-primary', !state.running && 'hidden')} />
        {state.running && <MonitorPlay className="h-4 w-4 shrink-0 text-primary" />}
        <div className="min-w-0 flex-1">
          {state.running ? (
            <>
              <p className="truncate text-xs font-medium text-foreground">
                Converting {state.pendingCount > 0 ? `(${state.pendingCount} queued) ` : ''}
                <span className="text-muted-foreground">{state.name}</span>
              </p>
              <p className={cn('text-[11px] tabular-nums', state.error ? 'text-destructive' : 'text-muted-foreground')}>
                {state.error
                  ? <span className="inline-flex items-center gap-1"><TriangleAlert className="h-3 w-3" />{state.error}</span>
                  : `${state.percent}%${state.speed ? ` · ${state.speed}x` : ''}`}
              </p>
            </>
          ) : (
            <p className="text-xs font-medium text-foreground">Transcode queue idle</p>
          )}
        </div>
      </div>
      {state.failed.length > 0 && (
        <div className="mt-2 space-y-1.5 border-t border-border pt-2">
          {state.failed.map(entry => (
            <div key={entry.videoId} className="flex min-w-0 items-center gap-2">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[11px] font-medium text-foreground" title={entry.name}>{entry.name}</p>
                <p className="truncate text-[10px] text-muted-foreground" title={entry.reason}>{entry.reason}</p>
              </div>
              <button
                onClick={() => void handleRetry(entry.videoId)}
                disabled={retrying !== null}
                title="Retry the conversion"
                className="flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-1 text-[10px] text-muted-foreground transition-smooth hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
              >
                {retrying === entry.videoId
                  ? <Loader2 className="h-3 w-3 animate-spin" />
                  : <RotateCcw className="h-3 w-3" />}
                Retry
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
