import { useEffect, useState } from 'react'
import { toast } from '../ui/toast'
import { cn } from '@/lib/utils'
import { Download, Check, Loader2, ShieldAlert } from 'lucide-react'
import {
  registryHas, downloadVideoOffline, downloadOfflineExtras, progressFraction,
  OFFLINE_MAX_FILE_BYTES, detectOfflinePlaybackSupport, OFFLINE_PLAYBACK_UNSUPPORTED_HINT,
} from '@/lib/offline'

// "Save offline": streams the full file into the Cache API so the video
// plays without the network (the player falls back to the cached copy when
// the stream fails). Progress is per-download; the saved state reads the
// localStorage registry.
//
// Saving stays available everywhere the Cache API exists (a copy is still a
// copy), but a browser that cannot decode one says so before the download and
// again afterwards — never silently, and never after the user has waited an
// hour for a file that would not play. See detectOfflinePlaybackSupport in
// src/lib/offline.ts for the evidence behind the browser list.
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
      // Saving still told the truth; say it again at the moment the user is
      // most likely to try playing the copy.
      toast(playback.supported
        ? 'Offline copy saved'
        : 'Offline copy saved — this browser may not play it offline. Chrome, Edge or another Chromium browser can.', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Saving the offline copy failed', 'error')
    } finally {
      setProgress(null)
    }
  }

  if (saved) {
    return (
      <button
        title={playback.supported
          ? 'Offline copy saved (manage it in Settings)'
          : `${OFFLINE_PLAYBACK_UNSUPPORTED_HINT} (manage it in Settings)`}
        aria-label="Offline copy saved"
        className={cn('rounded-md bg-background/70 p-1.5 text-primary transition-smooth hover:text-foreground')}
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
        className={cn('relative rounded-md bg-background/70 p-1.5 text-muted-foreground')}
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
      title={playback.supported
        ? 'Save an offline copy (downloads in chunks, seekable without the network; cached on this device, visible to every member here)'
        : `${OFFLINE_PLAYBACK_UNSUPPORTED_HINT} You can still download it here, but it may not play offline.`}
      // The label carries the caveat, so a screen reader hears the limitation
      // before activating the control rather than after a failed download.
      aria-label={playback.supported
        ? 'Save an offline copy'
        : 'Save an offline copy (may not play offline in this browser)'}
      className={cn(
        'relative rounded-md bg-background/70 p-1.5 transition-smooth',
        playback.supported
          ? 'text-muted-foreground hover:text-foreground'
          : 'text-amber-300 hover:text-amber-200',
      )}
    >
      <Download className="h-4 w-4" />
      {!playback.supported && (
        <ShieldAlert
          aria-hidden="true"
          className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-background text-amber-300"
        />
      )}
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
