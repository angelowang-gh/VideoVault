import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { cn } from '@/lib/utils'
import type { FaceEngineStatus } from '@/lib/types'
import { Pause, Play, Moon, RefreshCw, ScanFace, Download } from 'lucide-react'

// Live status of the server-side face pipeline: model download, queue
// progress, pause/resume and the whole-library re-analysis escape hatch.
// The pipeline itself never depends on this component (or on any browser) —
// this is a window into it.
export function FaceEnginePanel({ className }: { className?: string }) {
  const { confirm, dialog } = useConfirm()
  const [status, setStatus] = useState<FaceEngineStatus | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await api.getFaceEngineStatus()
        if (!cancelled) setStatus(next)
      } catch { /* transient; keep the last snapshot */ }
      if (!cancelled) timer = setTimeout(poll, 5000)
    }
    void poll()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [])

  const setPaused = async (paused: boolean) => {
    setBusy(true)
    try {
      setStatus(await api.setFaceEnginePaused(paused))
    } catch (err) {
      toast(`Could not ${paused ? 'pause' : 'resume'} the pipeline: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  // Night-only confines the pipeline to a nightly window (default 22:00–07:00
  // server time); outside it the queue holds and resumes by itself. The
  // manually paused state must ride along unchanged — the endpoint requires it.
  const setNightOnly = async (nightOnly: boolean) => {
    setBusy(true)
    try {
      setStatus(await api.setFaceEngineConfig({
        paused: status?.paused ?? false,
        nightOnly,
        nightStart: status?.nightWindow.start,
        nightEnd: status?.nightWindow.end,
      }))
    } catch (err) {
      toast(`Could not ${nightOnly ? 'enable' : 'disable'} the night schedule: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  // The model is ~280 MB and comes from GitHub: the download is an explicit,
  // confirmed action here instead of a side effect of adding a scan folder.
  const downloadModel = async () => {
    const ok = await confirm(
      'Download the face recognition model (about 280 MB) from GitHub now?\nThe pipeline stays idle until the weights are on disk. Proxy settings are read from HTTPS_PROXY / HTTP_PROXY.'
    )
    if (!ok) return
    setBusy(true)
    try {
      setStatus(await api.downloadFaceModel())
      toast('Model download started — progress appears in this panel', 'success')
    } catch (err) {
      toast(`Could not start the model download: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const reanalyzeAll = async () => {
    const ok = await confirm(
      'Re-analyze every video with the server engine?\nExisting faces are rebuilt (named people keep their names); faces you marked as false positives stay removed. Large libraries take a while — the queue keeps draining in the background.'
    )
    if (!ok) return
    setBusy(true)
    try {
      const result = await api.reanalyzeFaces()
      toast(`${result.queued} video(s) queued for re-analysis`, 'success')
    } catch (err) {
      toast(`Could not queue re-analysis: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const model = status?.model
  const modelLabel = !model ? 'checking…'
    : model.state === 'ready' ? 'model ready'
    : model.state === 'downloading' ? `downloading model (${model.totalBytes ? Math.round(model.receivedBytes / model.totalBytes * 100) : Math.round(model.receivedBytes / (1024 * 1024)) + ' MB'})`
    : model.state === 'error' ? `model download failed${model.error ? `: ${model.error}` : ''}`
    : model.state === 'disabled' ? 'model disabled'
    : 'model not downloaded'

  const windowLabel = status
    ? `${String(status.nightWindow.start).padStart(2, '0')}:00–${String(status.nightWindow.end).padStart(2, '0')}:00`
    : ''
  const queueLabel = !status ? '' 
    : status.running ? 'processing…'
    : status.paused ? 'paused'
    : status.scheduledHold ? `waiting for night window (${windowLabel})`
    : status.pendingCount > 0 ? `${status.pendingCount} pending`
    : 'idle'

  return (
    <section aria-label="Face recognition engine" className={cn('rounded-xl border border-border bg-card p-4', className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <ScanFace className="h-5 w-5 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">Face Recognition Engine</h3>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant={status?.nightOnly ? 'default' : 'outline'}
            size="sm"
            disabled={busy || !status}
            title={`Run the face pipeline only inside the nightly window (${windowLabel}, server time)`}
            onClick={() => void setNightOnly(!status?.nightOnly)}
          >
            <Moon className="mr-1 h-3.5 w-3.5" />
            Night only
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !status}
            onClick={() => void setPaused(!status?.paused)}
          >
            {status?.paused ? <><Play className="mr-1 h-3.5 w-3.5" />Resume</> : <><Pause className="mr-1 h-3.5 w-3.5" />Pause</>}
          </Button>
          {(model?.state === 'missing' || model?.state === 'error') && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              title="Download the buffalo_l weights (about 280 MB) from GitHub"
              onClick={() => void downloadModel()}
            >
              <Download className="mr-1 h-3.5 w-3.5" />
              Download model
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void reanalyzeAll()}>
            <RefreshCw className={cn('mr-1 h-3.5 w-3.5', busy && 'animate-spin')} />
            Re-analyze all
          </Button>
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        Detection runs on the server and keeps going with every browser closed. Opening or watching videos never pauses it — only the pause button does. Night only suspends it outside the nightly window and resumes by itself; inference reserves half the CPU cores for interactive use.
      </p>
      {status && (
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground">Model</dt>
            <dd className={cn('font-medium', model?.state === 'ready' ? 'text-green-600' : model?.state === 'error' || model?.state === 'missing' ? 'text-amber-600' : 'text-foreground')}>
              {modelLabel}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Queue</dt>
            <dd className={cn('font-medium', status?.scheduledHold ? 'text-amber-600' : 'text-foreground')}>
              {queueLabel}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Processed</dt>
            <dd className="font-medium text-foreground">{status.processedCount} video(s)</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Suppressed false positives</dt>
            <dd className="font-medium text-foreground">{status.suppressedCount}</dd>
          </div>
          {status.lastError && (
            <div className="col-span-2 sm:col-span-3">
              <dt className="text-muted-foreground">Last error</dt>
              <dd className="break-words text-destructive">{status.lastError}</dd>
            </div>
          )}
        </dl>
      )}
      {dialog}
    </section>
  )
}
