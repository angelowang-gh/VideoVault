import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useApp } from '@/lib/store'
import { SORT_OPTIONS } from '@/lib/types'
import type { SortField, VideoFile } from '@/lib/types'
import { VideoCard, VideoListItem } from './video-card'
import { BatchActionBar } from './batch-bar'
import { Film, FolderPlus, ArrowUpDown, ArrowUp, ArrowDown, Calendar, ChevronDown, ChevronRight, CheckSquare, Square } from 'lucide-react'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'

const INITIAL_BATCH_SIZE = 24
const BATCH_SIZE = 24

const UNKNOWN_MONTH_KEY = 'unknown'

interface MonthGroup {
  key: string
  label: string
  videos: VideoFile[]
}

function monthKeyOf(timestamp: number): string | null {
  if (!timestamp || !isFinite(timestamp)) return null
  const d = new Date(timestamp)
  if (isNaN(d.getTime())) return null
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return `${d.getFullYear()}-${m}`
}

// Group videos by month of lastModified; newest month first, unknown dates last.
// Videos within a group keep their input order (i.e. the active sort).
function groupByMonth(videos: VideoFile[]): MonthGroup[] {
  const map = new Map<string, VideoFile[]>()
  for (const video of videos) {
    const key = monthKeyOf(video.lastModified) ?? UNKNOWN_MONTH_KEY
    const existing = map.get(key)
    if (existing) existing.push(video)
    else map.set(key, [video])
  }
  return [...map.entries()]
    .map(([key, groupVideos]) => ({
      key,
      label: key === UNKNOWN_MONTH_KEY ? 'Unknown Date' : key,
      videos: groupVideos,
    }))
    .sort((a, b) => {
      if (a.key === UNKNOWN_MONTH_KEY) return 1
      if (b.key === UNKNOWN_MONTH_KEY) return -1
      return b.key.localeCompare(a.key)
    })
}

export function VideoGrid() {
  const {
    filteredVideos, viewMode, loading, filters, tags, setShowSettings, scanPaths,
    sortField, sortDirection, setSortField, setSortDirection,
    selectionMode, selectedVideoIds, setSelectedVideoIds,
  } = useApp()
  const [renderedCount, setRenderedCount] = useState(INITIAL_BATCH_SIZE)
  const [collapsedMonths, setCollapsedMonths] = useState<Set<string>>(new Set())
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef<HTMLDivElement>(null)
  const anchorIdRef = useRef<string | null>(null)
  const filteredVideoIds = filteredVideos.map(video => video.id).join('|')

  // Display order: month groups newest-first; within a month the active sort applies.
  const fullGroups = groupByMonth(filteredVideos)
  const displayVideos = fullGroups.flatMap(g => g.videos)
  const renderedVideos = displayVideos.slice(0, renderedCount)
  const renderedGroups = groupByMonth(renderedVideos)
  const fullCountMap = new Map(fullGroups.map(g => [g.key, g.videos.length]))
  const hasMore = renderedCount < displayVideos.length

  const handleSelectClick = (id: string, shift: boolean) => {
    // Shift selects the visible range from the last clicked card (month-group order).
    if (shift && anchorIdRef.current && anchorIdRef.current !== id) {
      const order = displayVideos.map(v => v.id)
      const a = order.indexOf(anchorIdRef.current)
      const b = order.indexOf(id)
      if (a >= 0 && b >= 0) {
        const [from, to] = a < b ? [a, b] : [b, a]
        const merged = new Set([...selectedVideoIds, ...order.slice(from, to + 1)])
        setSelectedVideoIds([...merged])
        return
      }
    }
    setSelectedVideoIds(
      selectedVideoIds.includes(id)
        ? selectedVideoIds.filter(x => x !== id)
        : [...selectedVideoIds, id],
    )
    anchorIdRef.current = id
  }

  const renderVideo = (video: VideoFile) => {
    const card = viewMode === 'list'
      ? <VideoListItem key={video.id} video={video} />
      : <VideoCard key={video.id} video={video} />
    if (!selectionMode) return card
    const selected = selectedVideoIds.includes(video.id)
    return (
      <div key={video.id} className={cn('relative rounded-lg', selected && 'ring-2 ring-primary ring-offset-2 ring-offset-background')}>
        {card}
        <div
          role="checkbox"
          aria-checked={selected}
          aria-label={`Select ${video.name}`}
          tabIndex={0}
          onClick={e => { e.preventDefault(); handleSelectClick(video.id, e.shiftKey) }}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelectClick(video.id, e.shiftKey) } }}
          className="absolute inset-0 z-30 cursor-pointer transition-smooth"
        >
          <span className={cn(
            'absolute left-2 top-2 flex h-6 w-6 items-center justify-center rounded-md border-2 transition-smooth',
            selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background/80 text-transparent hover:border-primary',
          )}>
            <CheckSquare className="h-4 w-4" />
          </span>
        </div>
      </div>
    )
  }

  const toggleMonth = (key: string) => {
    setCollapsedMonths(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  useEffect(() => {
    setRenderedCount(INITIAL_BATCH_SIZE)
  }, [filteredVideoIds, viewMode])

  useEffect(() => {
    if (!hasMore) return

    const container = scrollContainerRef.current
    const trigger = loadMoreRef.current
    if (!container || !trigger) return

    if (!('IntersectionObserver' in window)) {
      setRenderedCount(filteredVideos.length)
      return
    }

    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setRenderedCount(count => Math.min(count + BATCH_SIZE, filteredVideos.length))
      }
    }, { root: container, rootMargin: '600px 0px' })

    observer.observe(trigger)
    return () => observer.disconnect()
  }, [filteredVideos.length, hasMore, renderedCount, viewMode])

  const handleSortChange = (field: SortField) => {
    if (field === sortField && field !== 'default') {
      setSortDirection(sortDirection === 'desc' ? 'asc' : 'desc')
    } else {
      setSortField(field)
      setSortDirection('desc')
    }
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-center animate-fade-in">
          <div className="mx-auto mb-4 h-10 w-10 rounded-full gradient-primary animate-pulse" />
          <p className="text-sm text-muted-foreground">Loading videos...</p>
        </div>
      </div>
    )
  }

  // Empty state - no scan paths
  if (scanPaths.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-center max-w-lg animate-fade-in">
          <img
            src="/images/empty-state.png"
            alt="VideoVault illustration"
            className="mx-auto mb-8 w-64 h-48 object-cover rounded-2xl opacity-80"
          />
          <h2 className="text-2xl font-bold text-foreground mb-3">Welcome to VideoVault</h2>
          <p className="text-sm text-muted-foreground mb-8 leading-relaxed max-w-sm mx-auto">
            Add a video folder to start managing your collection. All supported video formats will be automatically discovered.
          </p>
          <Button onClick={() => setShowSettings(true)} className="h-11 px-6">
            <FolderPlus className="h-4 w-4 mr-2" />
            Add Video Folder
          </Button>
        </div>
      </div>
    )
  }

  if (filteredVideos.length === 0) {
    const activeFilterTags = tags.filter(t => filters.selectedTagIds.includes(t.id))
    return (
      <div className="flex flex-1 flex-col p-3">
        <div className="m-auto text-center max-w-sm animate-fade-in">
          <div className="mx-auto mb-4 h-16 w-16 rounded-2xl bg-surface flex items-center justify-center">
            <Film className="h-8 w-8 text-muted-foreground/40" />
          </div>
          <h3 className="text-base font-medium text-foreground mb-1">No videos found</h3>
          <p className="text-sm text-muted-foreground">
            {filters.duplicateYear !== null
              ? 'No confirmed duplicate videos match this year and the current filters.'
              : filters.searchQuery
                ? `No results for "${filters.searchQuery}"`
                : activeFilterTags.length > 0
                  ? 'No videos match the selected tags'
                  : 'No videos found in the scanned folders'}
          </p>
        </div>
      </div>
    )
  }

  const sortBar = (
    <div className="mb-2 flex items-center gap-3 flex-wrap">
      <span className="text-xs text-muted-foreground shrink-0">
        {filteredVideos.length} video{filteredVideos.length !== 1 ? 's' : ''}
        {hasMore && (
          <span className="ml-1" title="Scroll down to load more">
            (showing {renderedCount} — scroll for more)
          </span>
        )}
      </span>
      {selectionMode && (
        <span className="flex items-center gap-1">
          <button
            onClick={() => setSelectedVideoIds(displayVideos.map(v => v.id))}
            className="flex items-center gap-1 rounded-md bg-primary/15 px-2 py-1 text-[11px] font-medium text-primary transition-smooth hover:bg-primary/25"
          >
            <CheckSquare className="h-3 w-3" />
            Select all {displayVideos.length}
          </button>
          <button
            onClick={() => setSelectedVideoIds([])}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
          >
            <Square className="h-3 w-3" />
            Clear
          </button>
        </span>
      )}
      <div className="flex items-center gap-1">
        <ArrowUpDown className="h-3 w-3 text-muted-foreground" />
        {SORT_OPTIONS.map(opt => (
          <button
            key={opt.value}
            onClick={() => handleSortChange(opt.value)}
            className={`flex items-center gap-0.5 rounded-md px-2 py-1 text-[11px] transition-smooth ${
              sortField === opt.value
                ? 'bg-primary/15 text-primary font-medium'
                : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground'
            }`}
          >
            {opt.label}
            {sortField === opt.value && opt.value !== 'default' && (
              sortDirection === 'desc'
                ? <ArrowDown className="h-3 w-3" />
                : <ArrowUp className="h-3 w-3" />
            )}
          </button>
        ))}
      </div>
    </div>
  )

  const renderMonthGroups = (childrenClassName: string, renderVideo: (video: VideoFile) => ReactNode) => (
    <div className="space-y-3">
      {renderedGroups.map(group => {
        const collapsed = collapsedMonths.has(group.key)
        const total = fullCountMap.get(group.key) ?? group.videos.length
        return (
          <section key={group.key}>
            <button
              type="button"
              onClick={() => toggleMonth(group.key)}
              className="sticky top-0 z-10 -mx-1 flex w-full items-center gap-2 rounded-md bg-background/95 px-2 py-1.5 backdrop-blur-sm transition-smooth hover:bg-surface-hover"
            >
              {collapsed
                ? <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                : <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />}
              <Calendar className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="text-sm font-semibold text-foreground">{group.label}</span>
              <span className="text-xs text-muted-foreground">
                {total} video{total !== 1 ? 's' : ''}
              </span>
            </button>
            {!collapsed && (
              <div className={cn('mt-2', childrenClassName)}>
                {group.videos.map(video => renderVideo(video))}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )

  if (viewMode === 'list') {
    return (
      <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-3">
        {sortBar}
        {renderMonthGroups('space-y-1.5', renderVideo)}
        {hasMore && <div ref={loadMoreRef} className="h-px" aria-hidden="true" />}
        <BatchActionBar />
      </div>
    )
  }

  return (
    <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-3">
      {sortBar}
      {renderMonthGroups('grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-3', renderVideo)}
      {hasMore && <div ref={loadMoreRef} className="h-px" aria-hidden="true" />}
      <BatchActionBar />
    </div>
  )
}