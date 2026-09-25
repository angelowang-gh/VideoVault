import { useState, useEffect, useRef } from 'react'
import { useApp } from '@/lib/store'
import { formatFileSize } from '@/lib/utils'
import type { VideoFile } from '@/lib/types'
import { ORIENTATION_LABELS, DURATION_LABELS } from '@/lib/types'
import { Play, Tag, Clock, HardDrive, FileVideo, Star, Monitor, Smartphone, Timer, Images, Copy, FolderOpen } from 'lucide-react'
import { TagBadge } from './tag-badge'
import { cn } from '@/lib/utils'
import { api, getThumbnailUrl } from '@/lib/api'
import { maybeProcessFaces } from '@/lib/thumbnail'
import { useVideoDevice } from '@/lib/device'
import { ShotsModal } from './shots-modal'

interface VideoCardProps {
  video: VideoFile
}

// Cache failures by URL so a newly selected cover can still load.
const failedThumbUrls = new Set<string>()

export function Thumbnail({ videoId, coverVersion, className }: { videoId: string; coverVersion?: number; className?: string }) {
  const { registerVisibleDuplicateVideo } = useApp()
  const thumbnailUrl = getThumbnailUrl(videoId, coverVersion)
  const [inView, setInView] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(() => failedThumbUrls.has(thumbnailUrl))
  const containerRef = useRef<HTMLDivElement>(null)

  // Check actual visibility even for failed images; without an observer, require manual checks.
  useEffect(() => {
    const el = containerRef.current
    if (!el || !('IntersectionObserver' in window)) return
    let unregister: (() => void) | undefined
    let disposed = false
    const observer = new IntersectionObserver(([entry]) => {
      if (disposed) return
      if (entry.isIntersecting && entry.intersectionRatio > 0) {
        if (!unregister) unregister = registerVisibleDuplicateVideo(videoId)
      } else {
        unregister?.()
        unregister = undefined
      }
    }, { rootMargin: '0px', threshold: [0, 0.001] })
    observer.observe(el)
    return () => {
      disposed = true
      observer.disconnect()
      unregister?.()
    }
  }, [videoId, registerVisibleDuplicateVideo])

  // Mount the <img> only near the viewport and unmount it when scrolled away,
  // so decoded bitmaps are freed instead of accumulating across the library.
  useEffect(() => {
    if (failed) return

    if (!('IntersectionObserver' in window)) {
      setInView(true)
      return
    }

    const el = containerRef.current
    if (!el) return

    const observer = new IntersectionObserver(([entry]) => {
      setInView(entry.isIntersecting)
    }, { rootMargin: '300px 0px' })

    observer.observe(el)
    return () => observer.disconnect()
  }, [failed])

  // Kick off background face detection once the thumbnail is near the viewport
  useEffect(() => {
    if (inView && !failed) maybeProcessFaces(videoId)
  }, [inView, failed, videoId])

  if (failed) {
    return (
      <div ref={containerRef} className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-surface to-background">
        <FileVideo className="h-10 w-10 text-muted-foreground/30" />
      </div>
    )
  }

  return (
    <div ref={containerRef} className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-surface to-background">
      {inView && (
        <img
          src={thumbnailUrl}
          alt=""
          onLoad={() => setLoaded(true)}
          onError={() => { failedThumbUrls.add(thumbnailUrl); setFailed(true) }}
          className={cn(
            "absolute inset-0 h-full w-full object-cover transition-smooth",
            loaded ? "opacity-100" : "opacity-0",
            className,
          )}
        />
      )}
      {(!inView || !loaded) && <div className="h-6 w-6 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />}
    </div>
  )
}

function MiniStars({ rating }: { rating: number }) {
  if (rating === 0) return null
  return (
    <div className="flex items-center gap-px">
      {[1, 2, 3, 4, 5].map(i => (
        <Star
          key={i}
          className={cn(
            "h-3 w-3",
            i <= rating ? "fill-yellow-400 text-yellow-400" : "text-muted-foreground/30"
          )}
        />
      ))}
    </div>
  )
}

function DuplicateLinks({ video, className }: VideoCardProps & { className?: string }) {
  const { duplicatesByVideoId } = useApp()
  const copies = duplicatesByVideoId[video.id]?.filter(copy => copy.id !== video.id) ?? []
  const opening = useRef(false)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const openCopy = async (copy: VideoFile) => {
    if (opening.current) return
    opening.current = true
    setOpeningId(copy.id)
    setError('')
    try {
      await api.revealVideoFile(copy.id)
    } catch (error) {
      setError(`无法打开文件位置：${(error as Error).message}`)
    } finally {
      opening.current = false
      setOpeningId(null)
    }
  }
  if (!copies.length) return null
  return (
    <div className={cn('flex max-h-20 flex-wrap items-center gap-x-2 gap-y-1 overflow-y-auto rounded-md bg-black/80 px-2 py-1 text-[11px] text-amber-200 backdrop-blur-sm scrollbar-thin', className)}>
      <span className="flex items-center gap-1" title="完整文件 SHA-256 相同，不会自动删除或合并">
        <Copy className="h-3 w-3" />重复文件
      </span>
      {copies.map((copy, index) => (
        <button
          key={copy.id}
          type="button"
          disabled={openingId !== null}
          aria-label={`在资源管理器中定位重复文件：${copy.path}`}
          title={`打开副本所在文件夹：${copy.path}`}
          onClick={event => { event.preventDefault(); event.stopPropagation(); void openCopy(copy) }}
          className="inline-flex items-center gap-1 rounded-sm underline decoration-amber-200/50 underline-offset-2 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60"
        >
          <FolderOpen className="h-3 w-3" />
          {openingId === copy.id ? '正在打开…' : copies.length === 1 ? '打开副本' : `副本 ${index + 1}`}
        </button>
      ))}
      {error && <span role="alert" className="basis-full break-all text-red-300">{error}</span>}
    </div>
  )
}

export function VideoCard({ video }: VideoCardProps) {
  const { tags } = useApp()
  const [showTagMenu, setShowTagMenu] = useState(false)
  const [showShots, setShowShots] = useState(false)
  const device = useVideoDevice(video)
  const videoTags = tags.filter(t => video.tagIds.includes(t.id))

  const playerUrl = `/video/${video.id}`

  return (
    <div className="group relative rounded-lg border border-border bg-card overflow-hidden shadow-card hover:shadow-card-hover transition-smooth animate-fade-in">
      {/* Thumbnail */}
      <div className="relative aspect-video">
        <a
          href={playerUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="absolute inset-0 block bg-surface cursor-pointer overflow-hidden"
        >
          <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} className="group-hover:scale-105" />

          {/* Play overlay */}
          <div className="absolute inset-0 flex items-center justify-center bg-background/0 group-hover:bg-background/40 transition-smooth">
            <div className="h-12 w-12 rounded-full gradient-primary flex items-center justify-center opacity-0 group-hover:opacity-100 scale-75 group-hover:scale-100 transition-smooth shadow-glow">
              <Play className="h-5 w-5 text-primary-foreground ml-0.5" />
            </div>
          </div>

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
            </div>
            {device ? (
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
        </a>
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
          <a
            href={playerUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs font-medium text-foreground line-clamp-1 cursor-pointer hover:text-primary transition-smooth"
            title={video.name}
          >
            {video.name}
          </a>
          <div className="relative">
            <button
              onClick={() => setShowTagMenu(!showTagMenu)}
              className="rounded-md p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
            >
              <Tag className="h-3.5 w-3.5" />
            </button>
            {showTagMenu && (
              <TagDropdown video={video} onClose={() => setShowTagMenu(false)} />
            )}
          </div>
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
          <button
            onClick={() => setShowShots(true)}
            className="ml-auto flex items-center gap-1 transition-smooth hover:text-primary hover:underline underline-offset-2"
          >
            <Images className="h-3 w-3" />
            Shots
          </button>
        </div>

        {/* Star rating */}
        {video.meta.rating > 0 && (
          <div className="mt-1">
            <MiniStars rating={video.meta.rating} />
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
}

export function VideoListItem({ video }: VideoCardProps) {
  const { tags } = useApp()
  const [showTagMenu, setShowTagMenu] = useState(false)
  const [showShots, setShowShots] = useState(false)
  const device = useVideoDevice(video)
  const videoTags = tags.filter(t => video.tagIds.includes(t.id))

  const playerUrl = `/video/${video.id}`

  return (
    <div className="group flex items-center gap-4 rounded-xl border border-border bg-card p-3 hover:bg-surface-hover transition-smooth animate-fade-in">
      {/* Mini thumbnail */}
      <a
        href={playerUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="relative block h-16 w-28 shrink-0 rounded-lg bg-surface overflow-hidden cursor-pointer"
      >
        <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} />
        <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-smooth bg-background/30">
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
        <div
          title={device || undefined}
          className={cn(
            'absolute top-1 right-1 max-w-[110px] truncate rounded bg-background/80 px-1 py-0.5 text-[9px] text-muted-foreground backdrop-blur-sm',
            device ? 'font-medium' : 'font-bold uppercase',
          )}
        >
          {device || video.extension}
        </div>
      </a>

      {/* Info */}
      <div className="flex-1 min-w-0">
        <a
          href={playerUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm font-medium text-foreground line-clamp-1 cursor-pointer hover:text-primary transition-smooth block"
        >
          {video.name}
        </a>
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
          <button
            onClick={() => setShowShots(true)}
            className="ml-auto flex items-center gap-1 transition-smooth hover:text-primary hover:underline underline-offset-2"
          >
            <Images className="h-3 w-3" />
            Shots
          </button>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <MiniStars rating={video.meta.rating} />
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
      <div className="relative shrink-0">
        <button
          onClick={() => setShowTagMenu(!showTagMenu)}
          className="rounded-md p-2 text-muted-foreground hover:bg-surface hover:text-foreground transition-smooth"
        >
          <Tag className="h-4 w-4" />
        </button>
        {showTagMenu && (
          <TagDropdown video={video} onClose={() => setShowTagMenu(false)} />
        )}
      </div>

      {showShots && <ShotsModal video={video} onClose={() => setShowShots(false)} />}
    </div>
  )
}

function TagDropdown({ video, onClose }: { video: VideoFile; onClose: () => void }) {
  const { tags, updateVideoTags } = useApp()

  const handleToggleTag = async (tagId: string) => {
    const newTagIds = video.tagIds.includes(tagId)
      ? video.tagIds.filter(id => id !== tagId)
      : [...video.tagIds, tagId]
    await updateVideoTags(video.id, newTagIds)
  }

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div className="absolute right-0 top-full z-50 mt-1 w-48 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
        <p className="px-2 py-1.5 text-xs font-medium text-muted-foreground">Assign Tags</p>
        {tags.map(tag => (
          <button
            key={tag.id}
            onClick={() => handleToggleTag(tag.id)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-surface-hover transition-smooth"
          >
            <div className={cn(
              "h-4 w-4 rounded border-2 flex items-center justify-center transition-smooth",
              video.tagIds.includes(tag.id) ? "border-primary bg-primary" : "border-muted-foreground"
            )}>
              {video.tagIds.includes(tag.id) && (
                <svg className="h-3 w-3 text-primary-foreground" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              )}
            </div>
            <TagBadge name={tag.name} color={tag.color} size="sm" />
          </button>
        ))}
        {tags.length === 0 && (
          <p className="px-2 py-3 text-xs text-muted-foreground text-center">No tags created yet</p>
        )}
      </div>
    </>
  )
}
