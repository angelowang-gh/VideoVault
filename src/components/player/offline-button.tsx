import { useEffect, useState } from 'react'
import { toast } from '../ui/toast'
import { Download, Check, Loader2 } from 'lucide-react'
import {
  registryHas, downloadVideoOffline, downloadOfflineExtras, progressFraction,
  OFFLINE_MAX_FILE_BYTES, detectOfflinePlaybackSupport,
} from '@/lib/offline'

// "Save offline": streams the full file into the Cache API so the video
// plays without the network (the player falls back to the cached copy when
// the stream fails). Progress is per-download; the saved state reads the
// localStorage registry.
//
// The button exists only where a saved copy is known to play, which today is
// Chromium (see detectOfflinePlaybackSupport in src/lib/offline.ts for the
// evidence). Every other engine is not offered a copy with a warning
// attached — it gets the player header's "Download to device" instead, a
// plain file for the device that promises nothing about playing offline.
export function OfflineSaveButton({ video }: {
  video: { id: string; name: string; size: number; meta?: { codec?: string; undecodable?: boolean }; extension?: string }
}) {
  const playback = detectOfflinePlaybackSupport()
  const [saved, setSaved] = useState(() => registryHas(video.id))
  const [progress, setProgress] = useState<number | null>(null)

  // Another view (history bulk save, settings) may have changed the state.
  useEffect(() => {
    const sync = () => setSaved(registryHas(video.id))
    const interval = setInterval(sync, 1500)
    return () => clearInterval(interval)
  }, [video.id])

  const start = async () => {
    if (progress !== null) return
    if (video.size > OFFLINE_MAX_FILE_BYTES) {
      toast(`This file exceeds the offline limit (${Math.round(OFFLINE_MAX_FILE_BYTES / 1024 / 1024)} MB)`, 'error')
      return
    }
    setProgress(0)
    try {
      await downloadVideoOffline(
        { id: video.id, name: video.name, size: video.size, meta: video.meta, extension: video.extension },
        {
          onProgress: downloaded => setProgress(progressFraction(downloaded, video.size)),
          onTranscodeFallback: reason => toast(`Transcode failed — the original file was saved instead (${reason}). This device may not play it directly.`, 'error'),
        },
      )
      // Best effort: subtitles and chapter times ride along when the server
      // is reachable at save time.
      await downloadOfflineExtras(video.id).catch(() => {})
      setSaved(true)
      toast('Offline copy saved', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Saving the offline copy failed', 'error')
    } finally {
      setProgress(null)
    }
  }

  if (!playback.supported) return null

  if (saved) {
    return (
      <button
        title="Offline copy saved (manage it in Settings)"
        aria-label="Offline copy saved"
        className="rounded-md bg-background/70 p-1.5 text-primary transition-smooth hover:text-foreground"
      >
        <Check className="h-4 w-4" />
      </button>
    )
  }

  if (progress !== null) {
    return (
      <span
        title={`Downloading the offline copy ${Math.round(progress * 100)}%`}
        aria-label="Downloading the offline copy"
        className="relative rounded-md bg-background/70 p-1.5 text-muted-foreground"
      >
        <Download className="h-4 w-4" />
        <span className="absolute inset-x-1 bottom-0.5 h-0.5 overflow-hidden rounded bg-surface-hover">
          <span className="block h-full bg-primary" style={{ width: `${Math.round(progress * 100)}%` }} />
        </span>
      </span>
    )
  }

  return (
    <button
      onClick={() => void start()}
      title="Save an offline copy (downloads in chunks, seekable without the network; cached on this device, visible to every member here)"
      aria-label="Save an offline copy"
      className="relative rounded-md bg-background/70 p-1.5 text-muted-foreground transition-smooth hover:text-foreground"
    >
      <Download className="h-4 w-4" />
    </button>
  )
}

// Convenience export for the history bulk action: sequential downloads with
// per-item progress reporting.
export async function saveManyOffline(videos: Array<{ id: string; name: string; size: number }>, onItemDone: (done: number, total: number, name: string) => void): Promise<{ saved: number; failed: Array<{ name: string; error: string }> }> {
  const failed: Array<{ name: string; error: string }> = []
  let saved = 0
  for (let index = 0; index < videos.length; index++) {
    const video = videos[index]
    try {
      await downloadVideoOffline(video)
      saved++
      onItemDone(saved, videos.length, video.name)
    } catch (err) {
      failed.push({ name: video.name, error: err instanceof Error ? err.message : 'failed' })
    }
  }
  return { saved, failed }
}

export { Loader2 as OfflineLoaderIcon }
