import { useState, useEffect, useRef, useId, memo } from 'react'
import { Link } from 'react-router-dom'
import { useApp, useCatalog, useLibraryData } from '@/lib/store'
import { formatFileSize, cn } from '@/lib/utils'
import {
  RESOLUTION_OPTIONS, ORIENTATION_OPTIONS, DURATION_OPTIONS, ORIENTATION_LABELS, DURATION_LABELS,
  isLegacyCodec,
} from '@/lib/types'
import type { VideoFile, VideoClassification, VideoMeta } from '@/lib/types'
import {
  Play, Tag, Clock, HardDrive, Monitor, Smartphone, Timer, Images, FolderOpen, FolderSync, Pencil, Plus, X,
  Loader2, CircleCheck, Heart,
} from 'lucide-react'
import { TagBadge, ColorPicker, getTagColorStyle } from './tag-badge'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { api, isLocalClient } from '@/lib/api'
import { useVideoDevice } from '@/lib/device'
import { ShotsModal } from './shots-modal'
import { AddToCollectionButton } from './add-to-collection'
import { CorruptSourceBadge, DuplicateLinks, LegacyCodecBadge, MiniStars, SeriesChip } from './video-badges'
import { Thumbnail } from './video-thumbnail'
import { WatchProgressBar } from './watch-progress-bar'

// Moved to a module of its own; still exported here so every importer
// (and every test that mocks this module) keeps working unchanged.
export { Thumbnail } from './video-thumbnail'

export interface VideoCardProps {
  video: VideoFile
  // Selection mode puts a checkbox overlay on the card. The card's own links
  // must leave the tab order so Enter/Space select instead of opening the
  // player behind the overlay.
  nonInteractive?: boolean
}

// Opens the file's folder in Windows Explorer with the file selected (host
// machines only — a LAN device cannot browse the server's folders).
function RevealFolderButton({ videoId, videoName, variant }: { videoId: string; videoName: string; variant: 'card' | 'list' }) {
  const [opening, setOpening] = useState(false)
  if (!isLocalClient) return null
  const reveal = async () => {
    if (opening) return
    setOpening(true)
    try {
      await api.revealVideoFile(videoId)
    } catch (error) {
      toast(`Could not open the folder: ${(error as Error).message}`, 'error')
    } finally {
      setOpening(false)
    }
  }
  return (
    <button
      type="button"
      aria-label={`Open the folder of ${videoName} in Explorer`}
      title="Open this file's folder in Explorer"
      disabled={opening}
      onClick={event => { event.preventDefault(); event.stopPropagation(); void reveal() }}
      className={cn(
        'shrink-0 text-muted-foreground transition-smooth hover:text-foreground',
        variant === 'card' ? 'rounded-md p-1 hover:bg-surface-hover' : 'rounded-md p-2 hover:bg-surface',
      )}
    >
      {opening
        ? <Loader2 className={cn('animate-spin', variant === 'card' ? 'h-3.5 w-3.5' : 'h-4 w-4')} />
        : <FolderOpen className={variant === 'card' ? 'h-3.5 w-3.5' : 'h-4 w-4'} />}
    </button>
  )
}

export const VideoCard = memo(function VideoCard({ video, nonInteractive = false }: VideoCardProps) {
  // Narrow subscriptions: the card is rendered hundreds of times, so it reads
  // only its two domains — a selection toggle or an opened settings panel
  // must not re-render every card on the grid.
  const { tags } = useCatalog()
  const { seriesInfoByVideoId } = useLibraryData()
  const [showTagDialog, setShowTagDialog] = useState(false)
  const [showShots, setShowShots] = useState(false)
  const device = useVideoDevice(video)
  const videoTags = tags.filter(t => video.tagIds.includes(t.id))

  // Series episodes open with their context, so the player can chain to the
  // next episode when one ends.
  const seriesInfo = seriesInfoByVideoId.get(video.id)
  const playerUrl = seriesInfo
    ? `/video/${video.id}?series=${encodeURIComponent(seriesInfo.key)}`
    : `/video/${video.id}`

  return (
    <div className="group relative rounded-lg border border-border bg-card overflow-hidden shadow-card hover:shadow-card-hover transition-smooth animate-fade-in">
      {/* Thumbnail */}
      <div className="relative aspect-video">
        <Link
          to={playerUrl}
          tabIndex={nonInteractive ? -1 : undefined}
          className="absolute inset-0 block bg-surface cursor-pointer overflow-hidden"
        >
          <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} className="group-hover:scale-105" />

          {/* Play overlay — decorative only so hover reaches the thumbnail below for shot preview */}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/0 group-hover:bg-background/40 group-has-[.preview-active]:bg-background/10 transition-smooth">
            <div className="h-12 w-12 rounded-full gradient-primary flex items-center justify-center opacity-0 group-hover:opacity-100 scale-75 group-hover:scale-100 transition-smooth shadow-glow">
              <Play className="h-5 w-5 text-primary-foreground ml-0.5" />
            </div>
          </div>

          {/* Watch progress */}
          <WatchProgressBar video={video} />

          {/* Top badges row */}
          <div className="absolute top-2 left-2 right-2 flex items-start justify-between pointer-events-none">
            <div className="flex gap-1">
              {video.meta.resolution && (
                <span className="rounded-md bg-primary/90 px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground backdrop-blur-sm">
                  {video.meta.resolution}
                </span>
              )}
              {video.meta.orientation && (
                <span className="rounded-md bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground backdrop-blur-sm flex items-center gap-0.5">
                  {video.meta.orientation === 'portrait' ? (
                    <Smartphone className="h-2.5 w-2.5" />
                  ) : (
                    <Monitor className="h-2.5 w-2.5" />
                  )}
                  {ORIENTATION_LABELS[video.meta.orientation]}
                </span>
              )}
              {video.watch?.watched && (
                <span title="Watched" className="flex items-center gap-0.5 rounded-md bg-primary/90 px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground backdrop-blur-sm">
                  <CircleCheck className="h-2.5 w-2.5" />
                  Watched
                </span>
              )}
              <SeriesChip video={video} />
              {video.meta.favorite && (
                <span title="Favorite" className="flex items-center rounded-md bg-background/85 px-1.5 py-0.5 backdrop-blur-sm">
                  <Heart className="h-2.5 w-2.5 fill-destructive text-destructive" />
                </span>
              )}
            </div>
            {video.meta.undecodable ? (
              <CorruptSourceBadge video={video} variant="card" />
            ) : isLegacyCodec(video.meta.codec) ? (
              <LegacyCodecBadge video={video} variant="card" />
            ) : device ? (
              <span
                title={device}
                className="inline-block max-w-[160px] truncate rounded-md bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground backdrop-blur-sm"
              >
                {device}
              </span>
            ) : (
              <span className="rounded-md bg-background/80 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground backdrop-blur-sm">
                {video.extension}
              </span>
            )}
          </div>
        </Link>
        <div className="absolute bottom-2 left-2 right-2 flex items-end gap-2 pointer-events-none">
          <DuplicateLinks video={video} className="min-w-0 w-fit pointer-events-auto" />
          {video.meta.durationCategory && (
            <span className="ml-auto shrink-0 rounded-md bg-background/85 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground backdrop-blur-sm flex items-center gap-0.5">
              <Timer className="h-2.5 w-2.5" />
              {DURATION_LABELS[video.meta.durationCategory]}
            </span>
          )}
        </div>
      </div>

      {/* Info */}
      <div className="p-2">
        <div className="flex items-start justify-between gap-1">
          <Link
            to={playerUrl}
            tabIndex={nonInteractive ? -1 : undefined}
            className="block text-xs font-medium text-foreground line-clamp-1 cursor-pointer hover:text-primary transition-smooth"
            title={video.meta.title ? `${video.meta.title} (${video.name})` : video.name}
          >
            {video.meta.title?.trim() || video.name}
          </Link>
          <div className="flex items-center gap-0.5">
            <AddToCollectionButton videoIds={[video.id]} />
            <button
              type="button"
              aria-label={`Edit tags for ${video.name}`}
              title="Edit video tags"
              aria-haspopup="dialog"
              onClick={() => setShowTagDialog(true)}
              className="rounded-md p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
            >
              <Tag className="h-3.5 w-3.5" />
            </button>
          </div>
          {showTagDialog && (
            <VideoTagsDialog video={video} onClose={() => setShowTagDialog(false)} />
          )}
        </div>

        <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1">
            <HardDrive className="h-3 w-3" />
            {formatFileSize(video.size)}
          </span>
          <span className="flex items-center gap-1">
            <Clock className="h-3 w-3" />
            {new Date(video.lastModified).toLocaleDateString()}
          </span>
          {video.meta.year ? (
            <span title="Release year">{video.meta.year}</span>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <RevealFolderButton videoId={video.id} videoName={video.name} variant="card" />
            <button
              onClick={() => setShowShots(true)}
              className="flex items-center gap-1 transition-smooth hover:text-primary hover:underline underline-offset-2"
            >
              <Images className="h-3 w-3" />
              Shots
            </button>
          </div>
        </div>

        {/* Star rating */}
        {video.meta.rating > 0 && (
          <div className="mt-1">
            <MiniStars rating={video.meta.rating} inherited={video.meta.ratingSource === 'folder'} />
          </div>
        )}

        {/* Meta labels (country / scene / person) */}
        {(video.meta.country || video.meta.scene || video.meta.person) && (
          <div className="mt-1 flex flex-wrap gap-1">
            {video.meta.country && (
              <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted-foreground">
                {video.meta.country}
              </span>
            )}
            {video.meta.scene && (
              <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted-foreground">
                {video.meta.scene}
              </span>
            )}
            {video.meta.person && (
              <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted-foreground">
                {video.meta.person}
              </span>
            )}
          </div>
        )}

        {videoTags.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {videoTags.map(tag => (
              <TagBadge key={tag.id} name={tag.name} color={tag.color} size="sm" />
            ))}
          </div>
        )}
      </div>

      {showShots && <ShotsModal video={video} onClose={() => setShowShots(false)} />}
    </div>
  )
})

export const VideoListItem = memo(function VideoListItem({ video, nonInteractive = false }: VideoCardProps) {
  const { tags } = useCatalog()
  const { seriesInfoByVideoId } = useLibraryData()
  const [showTagDialog, setShowTagDialog] = useState(false)
  const [showShots, setShowShots] = useState(false)
  const device = useVideoDevice(video)
  const videoTags = tags.filter(t => video.tagIds.includes(t.id))

  const seriesInfo = seriesInfoByVideoId.get(video.id)
  const playerUrl = seriesInfo
    ? `/video/${video.id}?series=${encodeURIComponent(seriesInfo.key)}`
    : `/video/${video.id}`

  return (
    <div className="group flex items-center gap-4 rounded-xl border border-border bg-card p-3 hover:bg-surface-hover transition-smooth animate-fade-in">
      {/* Mini thumbnail */}
      <Link
        to={playerUrl}
        tabIndex={nonInteractive ? -1 : undefined}
        className="relative block h-16 w-28 shrink-0 rounded-lg bg-surface overflow-hidden cursor-pointer"
      >
        <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} />
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-smooth bg-background/30">
          <div className="h-8 w-8 rounded-full gradient-primary flex items-center justify-center shadow-glow">
            <Play className="h-3.5 w-3.5 text-primary-foreground ml-0.5" />
          </div>
        </div>
        {/* Badges inside thumbnail */}
        {video.meta.resolution && (
          <div className="absolute top-1 left-1 rounded bg-primary/90 px-1 py-0.5 text-[8px] font-bold text-primary-foreground backdrop-blur-sm">
            {video.meta.resolution}
          </div>
        )}
        {video.meta.undecodable ? (
          <CorruptSourceBadge video={video} variant="list" />
        ) : isLegacyCodec(video.meta.codec) ? (
          <LegacyCodecBadge video={video} variant="list" />
        ) : (
          <div
            title={device || undefined}
            className={cn(
              'absolute top-1 right-1 max-w-[110px] truncate rounded bg-background/80 px-1 py-0.5 text-[9px] text-muted-foreground backdrop-blur-sm',
              device ? 'font-medium' : 'font-bold uppercase',
            )}
          >
            {device || video.extension}
          </div>
        )}
        {video.watch?.watched && (
          <div title="Watched" className="absolute bottom-1 left-1 z-10 flex items-center gap-0.5 rounded bg-primary/90 px-1 py-0.5 text-[8px] font-bold text-primary-foreground backdrop-blur-sm">
            <CircleCheck className="h-2 w-2" />
            Watched
          </div>
        )}
        <WatchProgressBar video={video} />
      </Link>

      {/* Info */}
      <div className="flex-1 min-w-0">
        <Link
          to={playerUrl}
          tabIndex={nonInteractive ? -1 : undefined}
          className="text-sm font-medium text-foreground line-clamp-1 cursor-pointer hover:text-primary transition-smooth block"
        >
          {video.name}
        </Link>
        <DuplicateLinks video={video} className="mt-1 w-fit max-w-full" />
        <div className="mt-1 flex items-center gap-3 text-xs text-muted-foreground">
          <span>{formatFileSize(video.size)}</span>
          <span>{new Date(video.lastModified).toLocaleDateString()}</span>
          {video.meta.orientation && (
            <span className="flex items-center gap-0.5">
              {video.meta.orientation === 'portrait' ? (
                <Smartphone className="h-3 w-3" />
              ) : (
                <Monitor className="h-3 w-3" />
              )}
              {ORIENTATION_LABELS[video.meta.orientation]}
            </span>
          )}
          {video.meta.country && <span>{video.meta.country}</span>}
          {video.meta.scene && <span>{video.meta.scene}</span>}
          {video.meta.person && <span>{video.meta.person}</span>}
          {video.meta.durationCategory && (
            <span className="flex items-center gap-0.5">
              <Timer className="h-3 w-3" />
              {DURATION_LABELS[video.meta.durationCategory]}
            </span>
          )}
          <SeriesChip video={video} />
          <button
            onClick={() => setShowShots(true)}
            className="ml-auto flex items-center gap-1 transition-smooth hover:text-primary hover:underline underline-offset-2"
          >
            <Images className="h-3 w-3" />
            Shots
          </button>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <MiniStars rating={video.meta.rating} inherited={video.meta.ratingSource === 'folder'} />
          {videoTags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {videoTags.map(tag => (
                <TagBadge key={tag.id} name={tag.name} color={tag.color} size="sm" />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Actions */}
      <div className="flex shrink-0 items-center gap-0.5">
        <RevealFolderButton videoId={video.id} videoName={video.name} variant="list" />
        <AddToCollectionButton videoIds={[video.id]} />
        <button
          type="button"
          aria-label={`Edit tags for ${video.name}`}
          title="Edit video tags"
          aria-haspopup="dialog"
          onClick={() => setShowTagDialog(true)}
          className="rounded-md p-2 text-muted-foreground hover:bg-surface hover:text-foreground transition-smooth"
        >
          <Tag className="h-4 w-4" />
        </button>
        {showTagDialog && (
          <VideoTagsDialog video={video} onClose={() => setShowTagDialog(false)} />
        )}
      </div>

      {showShots && <ShotsModal video={video} onClose={() => setShowShots(false)} />}
    </div>
  )
})

function VideoTagsDialog({ video, onClose }: { video: VideoFile; onClose: () => void }) {
  const { tags, countries, scenes, persons, faceClusters, duplicatesByVideoId, addTag, updateTag, updateVideoClassification, updateVideoMeta, batchUpdateMeta, batchUpdateTags } = useApp()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const titleId = useId()
  const nameId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const submitting = useRef(false)
  const [selectedIds, setSelectedIds] = useState(video.tagIds)
  // The tag list this dialog opened with. Saves travel as increments against
  // it, so tags another client added meanwhile are never erased by this tab's
  // older snapshot.
  const initialTagIds = useRef(video.tagIds)
  const [metaDraft, setMetaDraft] = useState<Partial<VideoClassification>>({})
  const [titleDraft, setTitleDraft] = useState(video.meta.title ?? '')
  const [yearDraft, setYearDraft] = useState(video.meta.year ? String(video.meta.year) : '')
  const [tagQuery, setTagQuery] = useState('')
  const [editor, setEditor] = useState<{ id: string | null; name: string; color: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [folderBusy, setFolderBusy] = useState(false)
  const [error, setError] = useState('')
  const metaPatch = Object.fromEntries(Object.entries(metaDraft).filter(([key, value]) => value !== video.meta[key as keyof VideoClassification])) as Partial<VideoClassification>
  const nextTitle = titleDraft.trim()
  const nextYear = yearDraft.trim() ? Number(yearDraft) : null
  // Nulls clear a stored value; the server merge accepts extra JSON keys.
  const titleYearPatch: Record<string, string | number | null> = {}
  if (nextTitle !== (video.meta.title ?? '')) titleYearPatch.title = nextTitle || null
  if (nextYear !== (video.meta.year ?? null)) {
    if (nextYear !== null && Number.isFinite(nextYear) && nextYear >= 1900 && nextYear <= 2100) titleYearPatch.year = nextYear
    else if (nextYear === null) titleYearPatch.year = null
  }
  const tagChanges = {
    addedTagIds: selectedIds.filter(id => !initialTagIds.current.includes(id)),
    removedTagIds: initialTagIds.current.filter(id => !selectedIds.includes(id)),
  }
  const changed = tagChanges.addedTagIds.length > 0 || tagChanges.removedTagIds.length > 0 || Object.keys(metaPatch).length > 0 || Object.keys(titleYearPatch).length > 0
  const currentMeta = { ...video.meta, ...metaDraft }
  const filteredTags = tags.filter(tag => tag.name.toLocaleLowerCase().includes(tagQuery.trim().toLocaleLowerCase()))
  const fields: Array<{ key: keyof VideoClassification; label: string; options: string[]; labels?: Record<string, string> }> = [
    { key: 'country', label: 'Country', options: countries },
    { key: 'scene', label: 'Scene', options: scenes },
    { key: 'person', label: 'Person (text label)', options: [...new Set([...persons, ...faceClusters.map(cluster => cluster.name)])] },
    { key: 'resolution', label: 'Resolution', options: RESOLUTION_OPTIONS },
    { key: 'orientation', label: 'Orientation', options: ORIENTATION_OPTIONS, labels: ORIENTATION_LABELS },
    { key: 'durationCategory', label: 'Duration category', options: DURATION_OPTIONS, labels: DURATION_LABELS },
    { key: 'rating', label: 'Rating', options: ['0', '1', '2', '3', '4', '5'], labels: { '0': 'Unrated', '1': '1 star', '2': '2 stars', '3': '3 stars', '4': '4 stars', '5': '5 stars' } },
  ]
  const modifiedYear = new Date(video.lastModified).getFullYear()
  const duplicateCount = duplicatesByVideoId[video.id]?.length ?? 0

  useEffect(() => {
    const dialog = dialogRef.current!
    const opener = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => {
      dialog.close()
      opener?.focus()
    }
  }, [])

  const close = () => {
    if (!submitting.current && !folderBusy) onClose()
  }

  const saveTag = async () => {
    if (submitting.current || !editor?.name.trim()) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      if (editor.id === null) {
        const tag = await addTag(editor.name.trim(), editor.color)
        setSelectedIds(ids => [...ids, tag.id])
        setTagQuery('')
      } else {
        await updateTag(editor.id, editor.name.trim(), editor.color)
      }
      setEditor(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save tag. Please try again.')
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  const persistCurrent = async () => {
    await updateVideoClassification(video.id, tagChanges, metaPatch)
    if (Object.keys(titleYearPatch).length > 0) await updateVideoMeta(video.id, titleYearPatch as Partial<VideoMeta>)
  }

  const saveSelection = async () => {
    if (submitting.current || editor || !changed) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await persistCurrent()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save video details. Please try again.')
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  // Applies this video's edits to every sibling in the same folder. Only the
  // fields the user actually changed travel; tags are added on top of each
  // sibling's own tags, never replaced. Clearing a description/year (null)
  // stays local to this video on purpose.
  const applyToFolder = async () => {
    if (submitting.current || folderBusy || editor || !changed) return
    const folderPatch: Partial<VideoMeta> = { ...metaPatch }
    if (typeof titleYearPatch.title === 'string') folderPatch.title = titleYearPatch.title
    if (typeof titleYearPatch.year === 'number') folderPatch.year = titleYearPatch.year
    const addedTagIds = tagChanges.addedTagIds
    if (Object.keys(folderPatch).length === 0 && addedTagIds.length === 0) {
      toast('No changes to apply yet — edit the fields or tags first', 'info')
      return
    }
    setFolderBusy(true)
    setError('')
    try {
      const folder = video.path.replace(/[\\/][^\\/]*$/, '')
      // The char right after the folder is the separator this path actually
      // uses; the server's selectedPath filter is a raw starts-with, so the
      // separator must be part of the prefix — `C:\Foo\` must not also match
      // `C:\FooBar\`. Siblings still come out of a paged fetch (500 a page,
      // like the library window) instead of the whole-library legacy payload;
      // the strict dirname equality keeps the direct-children-only semantics.
      const folderPrefix = folder.length < video.path.length ? video.path.slice(0, folder.length + 1) : undefined
      const siblings: VideoFile[] = []
      let cursor: string | undefined
      for (let guard = 0; guard < 40; guard++) {
        const { videos, nextCursor } = await api.getVideos({
          cursor,
          limit: 500,
          query: folderPrefix ? { selectedPath: folderPrefix } : undefined,
        })
        for (const item of videos) {
          if (item.id !== video.id && item.path.replace(/[\\/][^\\/]*$/, '') === folder) siblings.push(item)
        }
        if (!nextCursor) break
        cursor = nextCursor
      }
      if (siblings.length === 0) {
        toast('No other videos in this folder', 'info')
        return
      }
      const summary = [
        ...Object.keys(folderPatch).map(key => key === 'title' ? 'description' : key),
        addedTagIds.length > 0 ? `${addedTagIds.length} tag(s)` : null,
      ].filter(Boolean).join(', ')
      const ok = await confirm(`Apply ${summary}\nto the ${siblings.length} other video(s) in this folder?\nEach field is set to this video's value; tags are added on top, never replaced.`)
      if (!ok) return
      submitting.current = true
      await persistCurrent()
      const siblingIds = siblings.map(item => item.id)
      if (Object.keys(folderPatch).length > 0) {
        for (let index = 0; index < siblingIds.length; index += 5000) {
          const updates: Record<string, Partial<VideoMeta>> = {}
          for (const id of siblingIds.slice(index, index + 5000)) updates[id] = folderPatch
          await batchUpdateMeta(updates)
        }
      }
      if (addedTagIds.length > 0) await batchUpdateTags(siblingIds, 'add', addedTagIds)
      toast(`Applied to this video and ${siblings.length} other(s) in the folder`, 'success')
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply to the folder. Please try again.')
    } finally {
      submitting.current = false
      setFolderBusy(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }}
      onKeyDown={event => event.stopPropagation()}
      onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) close() }}
      className="m-auto w-[calc(100%-2rem)] max-w-3xl overflow-hidden rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="flex max-h-[90dvh] flex-col">
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border p-3 sm:px-4">
          <div className="min-w-0">
            <h2 id={titleId} className="flex items-center gap-2 text-sm font-semibold">
              <Tag className="h-4 w-4 text-primary" />Assign tags & categories
            </h2>
            <p className="mt-1 truncate text-[11px] text-muted-foreground" title={video.name}>{video.name}</p>
          </div>
          <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Close tag dialog" disabled={busy} onClick={close}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="min-h-0 space-y-3 overflow-y-auto p-3 sm:p-4 scrollbar-thin">
          <fieldset disabled={busy || folderBusy || editor !== null} className="min-w-0">
            <legend className="mb-2 text-xs font-medium">Description (search only; never changes the displayed filename)</legend>
            <div className="grid grid-cols-[1fr_120px] gap-2">
              <label className="min-w-0 space-y-1">
                <span className="block text-[11px] text-muted-foreground">Description / alias (search only)</span>
                <input
                  type="text"
                  value={titleDraft}
                  onChange={event => setTitleDraft(event.target.value)}
                  className="h-8 w-full min-w-0 rounded-md border border-border bg-surface px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                />
              </label>
              <label className="min-w-0 space-y-1">
                <span className="block text-[11px] text-muted-foreground">Year</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={yearDraft}
                  onChange={event => setYearDraft(event.target.value.replace(/[^\d]/g, ''))}
                  className="h-8 w-full min-w-0 rounded-md border border-border bg-surface px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                />
              </label>
            </div>
          </fieldset>
          <fieldset disabled={busy || folderBusy || editor !== null} className="min-w-0">
            <legend className="mb-2 text-xs font-medium">Video categories</legend>
            <div className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
              {fields.map(field => {
                const value = String(currentMeta[field.key] ?? '')
                const options = [...new Set([...field.options, ...(value ? [value] : [])])]
                const optionalLabel = ['country', 'scene', 'person'].includes(field.key)
                return (
                  <label key={field.key} className="min-w-0 space-y-1">
                    <span className="block text-[11px] text-muted-foreground">{field.label}</span>
                    <select
                      value={value}
                      onChange={event => setMetaDraft(draft => ({ ...draft, [field.key]: field.key === 'rating' ? Number(event.target.value) : event.target.value }))}
                      className="h-8 w-full min-w-0 rounded-md border border-border bg-surface px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                    >
                      {field.key !== 'rating' && <option value="" disabled={!optionalLabel}>{optionalLabel ? 'None' : 'Not detected'}</option>}
                      {options.filter(Boolean).map(option => <option key={option} value={option}>{field.labels?.[option] ?? option}</option>)}
                    </select>
                  </label>
                )
              })}
            </div>
            <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">Categories determine where this video appears in filters. Source files and face albums stay unchanged.</p>
          </fieldset>

          <details className="rounded-md border border-border px-2.5 py-2 text-[11px] text-muted-foreground">
            <summary className="cursor-pointer">File properties (read-only)</summary>
            <dl className="mt-2 space-y-1">
              <div><dt className="inline font-medium">Folder: </dt><dd className="inline break-all">{video.path.replace(/[\\/][^\\/]*$/, '')}</dd></div>
              <div><dt className="inline font-medium">File modified year: </dt><dd className="inline">{video.lastModified && Number.isFinite(modifiedYear) ? modifiedYear : 'Unknown Date'}</dd></div>
              <div><dt className="inline font-medium">Duplicates: </dt><dd className="inline">{duplicateCount > 1 ? `${duplicateCount} confirmed copies` : 'No confirmed result'}</dd></div>
            </dl>
          </details>

          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium">Tags <span className="text-muted-foreground">({tags.length})</span></h3>
            <Button variant="outline" size="sm" className="h-7 px-2 text-[11px]" disabled={busy || editor !== null} onClick={() => { setEditor({ id: null, name: '', color: 'blue' }); setError('') }}>
              <Plus className="mr-1 h-3 w-3" />New tag
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="search"
              aria-label="Search tags"
              placeholder="Search tags…"
              value={tagQuery}
              disabled={busy}
              onChange={event => setTagQuery(event.target.value)}
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-surface px-2.5 text-xs focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
            />
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{filteredTags.length}/{tags.length}</span>
          </div>

          {editor && (
            <form onSubmit={event => { event.preventDefault(); void saveTag() }} className="rounded-md border border-primary/30 bg-surface p-2.5">
              <fieldset disabled={busy || folderBusy} className="min-w-0 space-y-2">
                <legend className="mb-2 text-xs font-medium">{editor.id === null ? 'Create a custom tag' : 'Edit tag'}</legend>
                <div>
                  <label htmlFor={nameId} className="mb-1 block text-xs text-muted-foreground">Tag name</label>
                  <input
                    id={nameId}
                    value={editor.name}
                    onChange={event => setEditor({ ...editor, name: event.target.value })}
                    autoFocus
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                  />
                </div>
                <div role="group" aria-label="Tag color">
                  <p className="mb-2 text-xs text-muted-foreground">Color</p>
                  <ColorPicker value={editor.color} onChange={color => setEditor({ ...editor, color })} />
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {editor.id === null
                    ? 'Creating saves the tag to your library and selects it here. Use Save changes below to apply it to this video.'
                    : 'Name and color changes are saved to the library immediately and affect every video using this tag.'}
                </p>
                <div className="flex gap-2">
                  <Button type="submit" size="sm" disabled={busy || !editor.name.trim()}>
                    {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                    {editor.id === null ? 'Create tag' : 'Save tag changes'}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => { setEditor(null); setError('') }}>Cancel edit</Button>
                </div>
              </fieldset>
            </form>
          )}

          <fieldset disabled={busy || folderBusy || editor !== null} className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,130px),1fr))] gap-1.5 sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))]">
            <legend className="sr-only">Tags for this video</legend>
            {filteredTags.map(tag => (
              <div key={tag.id} className={cn('flex min-w-0 items-center rounded-md border px-1', selectedIds.includes(tag.id) ? 'border-primary/40 bg-primary/5' : 'border-border bg-surface')}>
                <label className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-1">
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(tag.id)}
                    onChange={() => setSelectedIds(ids => ids.includes(tag.id) ? ids.filter(id => id !== tag.id) : [...ids, tag.id])}
                    className="h-3 w-3 shrink-0 accent-primary"
                  />
                  <span className="min-w-0 truncate rounded border px-1.5 py-0.5 text-[11px] font-medium" style={getTagColorStyle(tag.color)} title={tag.name}>
                    {tag.name}
                  </span>
                </label>
                <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" aria-label={`Edit tag ${tag.name}`} title="Edit tag name and color" onClick={() => { setEditor({ ...tag }); setError('') }}>
                  <Pencil className="h-3 w-3" />
                </Button>
              </div>
            ))}
            {filteredTags.length === 0 && <p className="col-span-full rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">{tags.length === 0 ? 'No tags yet. Create your first custom tag above.' : 'No matching tags. Try another search.'}</p>}
          </fieldset>
        </div>

        <div className="shrink-0 space-y-2 border-t border-border px-3 py-2 sm:px-4">
          {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground" aria-live="polite">{selectedIds.length} selected</span>
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" className="h-8 px-3 text-xs" disabled={busy || folderBusy} onClick={close}>Cancel</Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-3 text-xs"
                disabled={busy || folderBusy || editor !== null || !changed}
                title="Save these changes and apply them to every other video in the same folder"
                onClick={() => void applyToFolder()}
              >
                {(busy || folderBusy) && !editor ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <FolderSync className="mr-1 h-3.5 w-3.5" />}
                Apply to folder…
              </Button>
              <Button size="sm" className="h-8 px-3 text-xs" disabled={busy || folderBusy || editor !== null || !changed} onClick={() => void saveSelection()}>
                {busy && !editor && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}Save changes
              </Button>
            </div>
          </div>
        </div>
      </div>
      {confirmDialog}
    </dialog>
  )
}
