import { useEffect, useState } from 'react'
import { toast } from '../ui/toast'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { Loader2, Trash2, ShieldAlert } from 'lucide-react'
import {
  listOfflineVideos, removeOfflineVideo, clearOfflineVideos, offlineStorageEstimate,
  detectOfflinePlaybackSupport, OFFLINE_PLAYBACK_UNSUPPORTED_HINT,
} from '@/lib/offline'

// Offline content management: the list of downloaded copies with sizes, the
// origin storage estimate and one-click removal. This section renders
// everywhere (it is per-browser state, not host state).
export function OfflineSection() {
  const [items, setItems] = useState<Awaited<ReturnType<typeof listOfflineVideos>> | null>(null)
  const [estimate, setEstimate] = useState<{ usageBytes: number; quotaBytes: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirm()
  // Saving works in every browser with a Cache API; playback does not. The
  // section states which case this device is in before the user spends an hour
  // downloading, not after.
  const playback = detectOfflinePlaybackSupport()

  const load = () => {
    listOfflineVideos().then(setItems).catch(() => setItems([]))
    offlineStorageEstimate().then(setEstimate)
  }

  useEffect(() => { load() }, [])

  const remove = async (videoId: string, name: string) => {
    const ok = await confirm(`Remove the offline copy of "${name}"?`)
    if (!ok) return
    setBusy(true)
    try {
      await removeOfflineVideo(videoId)
      toast('Offline copy removed', 'success')
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Removal failed', 'error')
    } finally {
      setBusy(false)
    }
  }

  const clearAll = async () => {
    const ok = await confirm('Remove every offline copy on this device?')
    if (!ok) return
    setBusy(true)
    try {
      await clearOfflineVideos()
      toast('All offline copies removed', 'success')
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Clearing failed', 'error')
    } finally {
      setBusy(false)
    }
  }

  const formatBytes = (value: number) => {
    if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
    return `${Math.round(value / 1024)} KB`
  }

  return (
    <section>
      {dialog}
      <h3 className="mb-2 text-sm font-semibold text-foreground">Offline Content</h3>
      <p className="mb-3 text-xs text-muted-foreground">
        Offline video copies saved by this device (downloaded in chunks, playable without the network and
        seekable offline; offline subtitles and chapter times are cached too). Copies live in <strong>this
        browser's Cache API</strong> — no server disk usage — and are <strong>visible to every member on this
        device</strong> (switching members does not isolate the offline list).
      </p>
      {!playback.supported && (
        <p className="mb-3 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span data-testid="offline-playback-unsupported">{OFFLINE_PLAYBACK_UNSUPPORTED_HINT}</span>
        </p>
      )}
      {items === null ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</div>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">No offline copies yet. Use "Save offline" on the player page.</p>
      ) : (
        <>
          <ul className="divide-y divide-border rounded-md border border-border">
            {items.map(item => (
              <li key={item.videoId} className="flex items-center gap-3 px-3 py-2 text-xs">
                <span className="min-w-0 flex-1 truncate text-foreground" title={item.name}>{item.name}</span>
                <span className="shrink-0 text-muted-foreground">{formatBytes(item.size)}</span>
                {!item.present && <span className="shrink-0 text-destructive">evicted</span>}
                <button
                  onClick={() => void remove(item.videoId, item.name)}
                  disabled={busy}
                  title="Remove the offline copy"
                  aria-label={`Remove ${item.name}`}
                  className="shrink-0 rounded p-1 text-muted-foreground hover:text-destructive disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex items-center justify-between">
            <span className="text-xs text-muted-foreground">
              {estimate ? `Browser storage used ${formatBytes(estimate.usageBytes)} / quota ≈ ${formatBytes(estimate.quotaBytes)}` : ''}
            </span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void clearAll()}>
              Remove all
            </Button>
          </div>
        </>
      )}
    </section>
  )
}

