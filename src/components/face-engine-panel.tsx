import { useState } from 'react'
import { api } from '@/lib/api'
import { usePoll } from '@/lib/use-poll'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { cn } from '@/lib/utils'
import type { FaceEngineStatus } from '@/lib/types'
import { Pause, Play, Moon, RefreshCw, ScanFace, Download, Archive } from 'lucide-react'
import { FolderPicker } from './folder-picker'

// Uncontrolled numeric field that commits on blur/Enter: polling every 5 s
// must not overwrite what the user is typing, so the value is re-synced by
// remounting only when the server value actually changes.
function NumberField({ label, title, value, min, max, step, disabled, onCommit }: {
  label: string
  title: string
  value: number
  min: number
  max: number
  step: number
  disabled: boolean
  onCommit: (next: number) => void
}) {
  return (
    <label className="flex flex-col gap-0.5" title={title}>
      <span className="text-muted-foreground">{label}</span>
      <input
        key={value}
        type="number"
        defaultValue={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onBlur={event => {
          const next = Number(event.target.value)
          if (Number.isFinite(next) && next >= min && next <= max && next !== value) onCommit(next)
        }}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
        className="h-7 w-full rounded-md border border-border bg-surface px-1.5 text-foreground tabular-nums focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40"
      />
    </label>
  )
}

// Live status of the server-side face pipeline: model download, queue
// progress, pause/resume and the whole-library re-analysis escape hatch.
// The pipeline itself never depends on this component (or on any browser) —
// this is a window into it.
export function FaceEnginePanel({ className }: { className?: string }) {
  const { confirm, dialog } = useConfirm()
  const [status, setStatus] = useState<FaceEngineStatus | null>(null)
  const [busy, setBusy] = useState(false)

  const poll = async () => {
    try {
      const next = await api.getFaceEngineStatus()
      setStatus(next)
    } catch { /* transient; keep the last snapshot */ }
  }
  usePoll(poll, 5000)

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

  // Clustering bars, night window and the inference cap share the pause
  // endpoint; `paused` and `nightOnly` ride along so a settings tweak never
  // flips the manual pause state.
  const saveConfig = async (patch: {
    nightStart?: number
    nightEnd?: number
    joinSimilarity?: number
    anchorJoinSimilarity?: number
    reclusterSimilarity?: number
    threads?: number | null
  }) => {
    setBusy(true)
    try {
      setStatus(await api.setFaceEngineConfig({
        paused: status?.paused ?? false,
        nightOnly: status?.nightOnly ?? false,
        nightStart: status?.nightWindow.start,
        nightEnd: status?.nightWindow.end,
        ...patch,
      }))
      toast('Face engine settings saved', 'success')
    } catch (err) {
      toast(`Could not save face engine settings: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  // The model is ~263 MB and comes from GitHub: the download is an explicit,
  // confirmed action here instead of a side effect of adding a scan folder.
  const downloadModel = async () => {
    const ok = await confirm(
      'Download the face recognition model (about 263 MB) from GitHub now?\nThe pipeline stays idle until the weights are on disk. Proxy settings are read from HTTPS_PROXY / HTTP_PROXY; if no mirror is reachable, use Import zip instead.'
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

  // buffalo_l.zip fetched outside this machine (a mirror, another machine).
  // The picker browses the server's disks for the archive, and the server
  // runs the same checks on it as on a download.
  const [importPickerOpen, setImportPickerOpen] = useState(false)
  const importModel = async (zipPath: string) => {
    setImportPickerOpen(false)
    setBusy(true)
    try {
      setStatus(await api.importFaceModel(zipPath))
      toast('Model archive imported — the pipeline can start now', 'success')
    } catch (err) {
      toast(`Could not import the model archive: ${(err as Error).message}`, 'error')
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
    // The known-total branch reports a percentage (with the sign — a bare "25"
    // reads like megabytes next to the "MB" fallback below).
    : model.state === 'downloading' ? `downloading model (${model.totalBytes ? Math.round(model.receivedBytes / model.totalBytes * 100) + '%' : Math.round(model.receivedBytes / (1024 * 1024)) + ' MB'})`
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
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                title="Download the buffalo_l weights (about 263 MB) from GitHub"
                onClick={() => void downloadModel()}
              >
                <Download className="mr-1 h-3.5 w-3.5" />
                Download model
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                title="Import buffalo_l.zip from this machine's disks (downloaded elsewhere, or a mirror)"
                onClick={() => setImportPickerOpen(true)}
              >
                <Archive className="mr-1 h-3.5 w-3.5" />
                Import zip
              </Button>
            </>
          )}
          <Button variant="outline" size="sm" disabled={busy || status?.reanalysis?.running} onClick={() => void reanalyzeAll()}>
            <RefreshCw className={cn('mr-1 h-3.5 w-3.5', busy && 'animate-spin')} />
            Re-analyze all
          </Button>
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        Detection runs on the server and keeps going with every browser closed. Opening or watching videos never pauses it — only the pause button does. Night only suspends it outside the nightly window and resumes by itself; inference runs on {status ? `${status.threads} thread(s)` : 'a capped thread pool'} so browsing stays responsive. Raise the clustering bars when different people get merged together, lower them when one person keeps splitting into new clusters.
      </p>
      {status && (
        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
          <NumberField
            label="Night start (hour)"
            title="Hour the nightly window opens, server local time (0–23)"
            value={status.nightWindow.start}
            min={0} max={23} step={1}
            disabled={busy}
            onCommit={nightStart => void saveConfig({ nightStart })}
          />
          <NumberField
            label="Night end (hour)"
            title="Hour the nightly window closes, server local time (0–23). Same start and end means always inside the window."
            value={status.nightWindow.end}
            min={0} max={23} step={1}
            disabled={busy}
            onCommit={nightEnd => void saveConfig({ nightEnd })}
          />
          <label className="flex flex-col gap-0.5" title="Inference threads. Leave empty for auto: half the logical cores.">
            <span className="text-muted-foreground">Inference threads</span>
            <input
              key={status.threads}
              type="number"
              defaultValue={status.threads}
              min={1}
              max={64}
              step={1}
              disabled={busy}
              onBlur={event => {
                const raw = event.target.value.trim()
                if (raw === '') { void saveConfig({ threads: null }); return }
                const next = Number(raw)
                if (Number.isInteger(next) && next >= 1 && next <= 64 && next !== status.threads) void saveConfig({ threads: next })
              }}
              onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
              className="h-7 w-full rounded-md border border-border bg-surface px-1.5 text-foreground tabular-nums focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40"
            />
          </label>
          <NumberField
            label="Auto-join similarity"
            title="Minimum similarity for a new face to join an existing person. Raise it if different people are merged; lower it if one person splits into many clusters."
            value={status.thresholds.joinSimilarity}
            min={0.2} max={0.9} step={0.01}
            disabled={busy}
            onCommit={joinSimilarity => void saveConfig({ joinSimilarity })}
          />
          <NumberField
            label="Confirmed-person join"
            title="Bar for joining a person you confirmed by name. Usually slightly above the auto-join bar."
            value={status.thresholds.anchorJoinSimilarity}
            min={0.2} max={0.9} step={0.01}
            disabled={busy}
            onCommit={anchorJoinSimilarity => void saveConfig({ anchorJoinSimilarity })}
          />
          <NumberField
            label="Auto-merge similarity"
            title="Average-linkage bar for the periodic whole-library merge pass. Raise it to keep clusters apart."
            value={status.thresholds.reclusterSimilarity}
            min={0.2} max={0.9} step={0.01}
            disabled={busy}
            onCommit={reclusterSimilarity => void saveConfig({ reclusterSimilarity })}
          />
        </div>
      )}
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
          {status.reanalysis && (
            <div>
              <dt className="text-muted-foreground">Re-analysis</dt>
              <dd className="font-medium text-foreground">
                {status.reanalysis.completed}/{status.reanalysis.total} video(s)
                {status.reanalysis.failed > 0 ? ` · ${status.reanalysis.failed} failed` : ''}
                {status.reanalysis.running ? ' · running' : ' · done'}
              </dd>
            </div>
          )}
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
      <FolderPicker
        open={importPickerOpen}
        title="Import the model archive (buffalo_l.zip)"
        select="model-zip"
        onClose={() => setImportPickerOpen(false)}
        onPick={zipPath => void importModel(zipPath)}
      />
    </section>
  )
}
