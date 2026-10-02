import { useEffect, useRef, useState } from 'react'
import { api } from '@/lib/api'
import { Loader2, MonitorPlay, TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'

// Floating pill shown while the background transcode queue is working: the
// video currently converting with its progress, plus how many are still
// waiting. Polls quietly and disappears when the queue drains.
export function ConvertQueueIndicator() {
  const [state, setState] = useState<{ running: boolean; pendingCount: number; name: string | null; percent: number; speed: number | null; error: string | null }>({ running: false, pendingCount: 0, name: null, percent: 0, speed: null, error: null })
  const wasActiveRef = useRef(false)

  useEffect(() => {
    let stopped = false
    const poll = () => {
      api.getConvertQueue().then(queue => {
        if (stopped) return
        const active = queue.running || queue.pending.length > 0
        const next = {
          running: queue.running,
          pendingCount: queue.pending.length,
          name: queue.current?.name ?? null,
          percent: queue.current?.percent ?? 0,
          speed: queue.current?.speed ?? null,
          error: queue.current?.error ?? null,
        }
        if (wasActiveRef.current && !active) {
          // The queue just drained; keep the pill for a moment via the error
          // state only when the last video failed, otherwise disappear.
          if (next.error) setState(next)
          else setState({ running: false, pendingCount: 0, name: null, percent: 0, speed: null, error: null })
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

  const active = state.running || state.pendingCount > 0
  if (!active) return null

  return (
    <div className="fixed bottom-4 right-4 z-40 flex max-w-sm items-center gap-2.5 rounded-xl border border-border bg-card/95 px-4 py-2.5 shadow-card-hover backdrop-blur-sm animate-fade-in">
      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
      <MonitorPlay className="h-4 w-4 shrink-0 text-primary" />
      <div className="min-w-0">
        <p className="truncate text-xs font-medium text-foreground">
          Converting {state.pendingCount > 0 ? `(${state.pendingCount} queued) ` : ''}
          <span className="text-muted-foreground">{state.name}</span>
        </p>
        <p className={cn('text-[11px] tabular-nums', state.error ? 'text-destructive' : 'text-muted-foreground')}>
          {state.error
            ? <span className="inline-flex items-center gap-1"><TriangleAlert className="h-3 w-3" />{state.error}</span>
            : `${state.percent}%${state.speed ? ` · ${state.speed}x` : ''}`}
        </p>
      </div>
    </div>
  )
}
