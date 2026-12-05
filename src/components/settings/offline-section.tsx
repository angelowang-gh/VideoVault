import { useEffect, useState } from 'react'
import { toast } from '../ui/toast'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { getVideoStreamUrl } from '@/lib/api'
import { Download, Loader2, Trash2, ShieldAlert, X } from 'lucide-react'
import {
  listOfflineVideos, removeOfflineVideo, clearOfflineVideos, offlineStorageEstimate,
  detectOfflinePlaybackSupport, OFFLINE_PLAYBACK_UNSUPPORTED_HINT,
} from '@/lib/offline'
import { listDeviceDownloads, recordDeviceDownload, forgetDeviceDownload, type DeviceDownload } from '@/lib/device-downloads'

// Offline content management, in the two forms the player offers.
// "In-app offline copies" live in this browser's Cache API and play inside
// VideoVault with the network down — Chromium only, and the block says so
// everywhere else instead of letting a copy be saved that may not play.
// "Downloaded to device" is the plain file the browser put in the device's
// Downloads folder: any player opens it, but this app can neither see nor
// remove it, so the block keeps the notes of the downloads started here.
// Both render everywhere (they are per-browser state, not host state).
export function OfflineSection() {
  const [items, setItems] = useState<Awaited<ReturnType<typeof listOfflineVideos>> | null>(null)
  const [estimate, setEstimate] = useState<{ usageBytes: number; quotaBytes: number } | null>(null)
  const [downloads, setDownloads] = useState<DeviceDownload[]>(() => listDeviceDownloads())
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirm()
  // Saving works in every browser with a Cache API; playback does not. The
  // section states which case this device is in before the user goes looking
  // for a button that is not there.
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

  // The list re-reads the note after each change, the way the copy list
  // re-reads the registry: the player can add to it while this is open.
  const downloadAgain = (item: DeviceDownload) => {
    recordDeviceDownload({ id: item.videoId, name: item.name, size: item.size })
    setDownloads(listDeviceDownloads())
  }
  const forget = (videoId: string) => {
    forgetDeviceDownload(videoId)
    setDownloads(listDeviceDownloads())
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

      <div data-testid="offline-inapp">
        <h4 className="mb-1.5 text-xs font-semibold text-foreground">In-app offline copies (Chromium)</h4>
        <p className="mb-3 text-xs text-muted-foreground">
          Copies this browser keeps for itself: playable inside VideoVault with the network down, seekable, with
          offline subtitles and chapter times cached too. Copies live in <strong>this browser's Cache
          API</strong> — no server disk usage — and are <strong>visible to every member on this device</strong>
          (switching members does not isolate the offline list).
        </p>
        {!playback.supported && (
          <p className="mb-3 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span data-testid="offline-playback-unsupported">
              In-app offline copies are not offered in this browser. {OFFLINE_PLAYBACK_UNSUPPORTED_HINT} Use
              &quot;Download to device&quot; in the player instead.
            </span>
          </p>
        )}
        {items === null ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</div>
        ) : items.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {playback.supported
              ? 'No offline copies yet. Use "Save an offline copy" on the player page.'
              : 'No in-app copies on this browser.'}
          </p>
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
      </div>

      <div className="mt-5 border-t border-border pt-4" data-testid="offline-device">
        <h4 className="mb-1.5 text-xs font-semibold text-foreground">Downloaded to device</h4>
        <p className="mb-3 text-xs text-muted-foreground">
          &quot;Download to device&quot; in the player saves the file through the browser into this device&apos;s
          <strong> Downloads folder</strong>. Whatever player the device has can open it, with or without
          VideoVault. This app cannot see that folder — it cannot list, play or remove what is in it — so the
          notes below are only the downloads started from this browser.
        </p>
        {downloads.length === 0 ? (
          <p className="text-xs text-muted-foreground">No downloads noted yet. Use &quot;Download to device&quot; on the player page.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {downloads.map(item => (
              <li key={item.videoId} className="flex items-center gap-3 px-3 py-2 text-xs">
                <span className="min-w-0 flex-1 truncate text-foreground" title={item.name}>{item.name}</span>
                <span className="shrink-0 text-muted-foreground">{formatBytes(item.size)}</span>
                <a
                  href={getVideoStreamUrl(item.videoId)}
                  download={item.name}
                  onClick={() => downloadAgain(item)}
                  title={`Download ${item.name} again — the file goes to this device's Downloads folder`}
                  className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span className="sr-only">Download {item.name} again</span>
                </a>
                <button
                  onClick={() => forget(item.videoId)}
                  title="Forget this note — the file itself stays in the Downloads folder"
                  aria-label={`Forget ${item.name}`}
                  className="shrink-0 rounded p-1 text-muted-foreground hover:text-destructive"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
