import { useState, useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { useApp, useLibraryData } from '@/lib/store'
import type { VideoFile } from '@/lib/types'
import { Star, Copy, FolderOpen, Loader2, Trash2, AlertTriangle } from 'lucide-react'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { cn } from '@/lib/utils'
import { api, isLocalClient } from '@/lib/api'
import { resetRemuxProgress, subscribeRemuxProgress } from '@/lib/remux-progress'
import type { VideoCardProps } from './video-card'

// "S1·E2" chip when the filename carries season/episode markers.
export function SeriesChip({ video }: { video: VideoFile }) {
  const { seriesInfoByVideoId } = useLibraryData()
  const info = seriesInfoByVideoId.get(video.id)
  if (!info) return null
  return (
    <span title={`Series "${info.name}" — season ${info.season}, episode ${info.episode}`} className="flex items-center gap-0.5 rounded-md bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-foreground backdrop-blur-sm">
      S{info.season}·E{info.episode}
    </span>
  )
}

export function MiniStars({ rating, inherited }: { rating: number; inherited?: boolean }) {
  if (rating === 0) return null
  return (
    <div
      role="img"
      aria-label={`${rating} of 5 stars, ${inherited ? 'inherited from the folder default' : 'rated by hand'}`}
      title={inherited ? 'Rating inherited from the folder default' : undefined}
      className="flex items-center gap-px"
    >
      {[1, 2, 3, 4, 5].map(i => (
        <Star
          key={i}
          className={cn(
            "h-3 w-3",
            // Folder-default stars are both dimmed and dashed; the dashed
            // outline is the non-colour cue, so the source stays readable for
            // colour-blind users.
            i <= rating
              ? inherited
                ? "fill-yellow-400/40 text-yellow-400/60 [stroke-dasharray:1.5_1.5]"
                : "fill-yellow-400 text-yellow-400"
              : "text-muted-foreground/30"
          )}
        />
      ))}
    </div>
  )
}

export function DuplicateLinks({ video, className }: VideoCardProps & { className?: string }) {
  const { duplicatesByVideoId, deleteVideos } = useApp()
  const { confirm, dialog } = useConfirm()
  const copies = duplicatesByVideoId[video.id]?.filter(copy => copy.id !== video.id) ?? []
  const opening = useRef(false)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const openCopy = async (copy: VideoFile) => {
    if (opening.current) return
    opening.current = true
    setOpeningId(copy.id)
    setError('')
    try {
      await api.revealVideoFile(copy.id)
    } catch (error) {
      setError(`Could not open file location: ${(error as Error).message}`)
    } finally {
      opening.current = false
      setOpeningId(null)
    }
  }
  // Close the loop on a duplicate group: this file is the keeper, every other
  // copy goes to the recycle bin. The store drops deleted videos immediately,
  // so the badges on all remaining cards disappear without a rescan.
  const keepThisDeleteRest = async () => {
    if (deleting || !copies.length) return
    const ok = await confirm(
      `Keep this file and delete the other ${copies.length} duplicate copy(ies)?\nMoving to the recycle bin:\n${copies.map(copy => copy.path).join('\n')}`
    )
    if (!ok) return
    setDeleting(true)
    setError('')
    try {
      const { deleted, kept } = await deleteVideos(copies.map(copy => copy.id))
      if (kept.length > 0) {
        setError(`${kept.length} copy(ies) could not be deleted: ${kept[0].error}${kept.length > 1 ? ' …' : ''} — try again later`)
      } else if (deleted.length < copies.length) {
        setError(`${copies.length - deleted.length} copy(ies) could not be deleted (locked or already gone) — try again later`)
      }
    } catch (err) {
      setError(`Delete failed: ${(err as Error).message}`)
    } finally {
      setDeleting(false)
    }
  }
  // Both actions are host-only on the server (Explorer reveal, recycle-bin
  // delete); the badges alone would be dead weight on a LAN device.
  if (!isLocalClient || !copies.length) return null
  return (
    <div className={cn('flex max-h-20 flex-wrap items-center gap-x-2 gap-y-1 overflow-y-auto rounded-md bg-black/80 px-2 py-1 text-[11px] text-amber-200 backdrop-blur-sm scrollbar-thin', className)}>
      <span className="flex items-center gap-1" title="Identical SHA-256 checksums; nothing is deleted or merged automatically">
        <Copy className="h-3 w-3" />Duplicates
      </span>
      <button
        type="button"
        disabled={deleting || openingId !== null}
        title={`Keep this file and move the other ${copies.length} copy(ies) to the recycle bin`}
        onClick={event => { event.preventDefault(); event.stopPropagation(); void keepThisDeleteRest() }}
        className="inline-flex items-center gap-1 rounded-sm bg-red-500/20 px-1.5 py-0.5 text-red-200 underline decoration-red-300/50 underline-offset-2 hover:bg-red-500/40 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60"
      >
        <Trash2 className="h-3 w-3" />
        {deleting ? 'Deleting…' : copies.length === 1 ? 'Keep this one' : 'Keep this, delete rest'}
      </button>
      {copies.map((copy, index) => (
        <button
          key={copy.id}
          type="button"
          disabled={deleting || openingId !== null}
          aria-label={`Locate the duplicate file in Explorer: ${copy.path}`}
          title={`Open the duplicate's folder: ${copy.path}`}
          onClick={event => { event.preventDefault(); event.stopPropagation(); void openCopy(copy) }}
          className="inline-flex items-center gap-1 rounded-sm underline decoration-amber-200/50 underline-offset-2 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60"
        >
          <FolderOpen className="h-3 w-3" />
          {openingId === copy.id ? 'Opening…' : copies.length === 1 ? 'Open copy' : `Copy ${index + 1}`}
        </button>
      ))}
      {error && <span role="alert" className="basis-full break-all text-red-300">{error}</span>}
      {dialog}
    </div>
  )
}

// The amber format badge on legacy-codec files doubles as the convert button:
// clicking it writes a browser-playable H.264 copy ("<name> (web).mp4") next
// to the source file. The transcode runs server-side and can outlive this
// component (scrolling away, reload) — the badge re-adopts a running job and
// polls progress until it settles.
export function LegacyCodecBadge({ video, variant }: { video: VideoFile; variant: 'card' | 'list' }) {
  const { refreshVideos } = useApp()
  const { confirm, dialog } = useConfirm()
  const codec = video.meta.codec!.toUpperCase()
  const [converting, setConverting] = useState(false)
  const [progress, setProgress] = useState<{ percent: number; speed: number | null } | null>(null)

  // Adopt a conversion that is already running server-side.
  useEffect(() => {
    let stopped = false
    api.getRemuxProgress(video.id).then(p => {
      if (!stopped && p.running && !stopped) setConverting(true)
    }).catch(() => {})
    return () => { stopped = true }
  }, [video.id])

  // Poll while converting; settle on done/error. The subscription shares one
  // timer/request stream with every other converting card (see lib/remux-progress).
  useEffect(() => {
    if (!converting) return
    return subscribeRemuxProgress(video.id, p => {
      setProgress({ percent: p.percent, speed: p.speed })
      if (!p.running) {
        setConverting(false)
        if (p.error) {
          toast(`Conversion failed: ${p.error}`, 'error')
        } else {
          toast(`Converted "${video.name}" — the (web).mp4 copy is ready`, 'success')
          void refreshVideos()
        }
      }
    })
  }, [converting, video.id])

  const convert = async (e: ReactMouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (converting) return
    const target = `${video.name.replace(/\.[^.]+$/, '')} (web).mp4`
    const ok = await confirm(`Convert "${video.name}" to a browser-playable H.264 copy?\nThe copy "${target}" will be written next to the original file. Long videos can take several minutes.`)
    if (!ok) return
    try {
      await api.convertVideo(video.id)
      // Drop any settled snapshot from an earlier run before subscribing, or a
      // concurrent subscriber's cached {running:false} would settle this card
      // instantly and announce a conversion that has only just started.
      resetRemuxProgress(video.id)
      setConverting(true)
    } catch (err) {
      toast(`Conversion failed: ${(err as Error).message}`, 'error')
    }
  }

  const label = converting
    ? `${progress ? `${progress.percent}%` : codec}`
    : `${video.extension}·${codec}`

  return (
    <>
      <button
        type="button"
        onClick={e => { void convert(e) }}
        disabled={converting}
        title={converting
          ? `Converting to a browser-playable copy — ${progress ? `${progress.percent}%${progress.speed ? ` · ${progress.speed}x` : ''}` : 'starting…'}`
          : `Legacy codec ${codec} — click to convert into a browser-playable H.264 copy next to this file`}
        className={cn(
          'inline-block truncate rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider backdrop-blur-sm transition-smooth',
          variant === 'card'
            ? 'max-w-[160px] pointer-events-auto'
            : 'absolute top-1 right-1 max-w-[110px] px-1 py-0.5 text-[9px]',
          converting
            ? 'bg-amber-400/90 text-black cursor-progress'
            : 'bg-amber-500/90 text-black hover:bg-amber-400 cursor-pointer',
        )}
      >
        {converting && <Loader2 className="mr-0.5 inline h-2.5 w-2.5 animate-spin" />}
        <AlertTriangle className="mr-0.5 inline h-2.5 w-2.5" />
        {label}
      </button>
      {dialog}
    </>
  )
}

// Red badge for sources ffmpeg cannot decode at all — the file is damaged
// beyond any player, remux or transcode. Static by design: converting cannot
// help, so unlike the legacy-codec badge it is not a button.
export function CorruptSourceBadge({ video, variant }: { video: VideoFile; variant: 'card' | 'list' }) {
  return (
    <span
      title={`ffmpeg cannot decode this file — the source is damaged. No player can play it and live transcoding fails too. Replace or remove the file.${video.meta.codec ? ` (Detected codec: ${video.meta.codec.toUpperCase()})` : ''}`}
      className={cn(
        'inline-flex max-w-[160px] items-center gap-0.5 truncate rounded-md bg-destructive/90 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white backdrop-blur-sm',
        variant === 'list' && 'absolute top-1 right-1 max-w-[110px] px-1 py-0.5 text-[9px]',
      )}
    >
      <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
      {video.extension}·CORRUPT
    </span>
  )
}
