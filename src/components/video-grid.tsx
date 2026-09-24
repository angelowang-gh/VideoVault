import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useApp } from '@/lib/store'
import { SORT_OPTIONS } from '@/lib/types'
import type { SortField, VideoFile } from '@/lib/types'
import { VideoCard, VideoListItem } from './video-card'
import { Film, FolderPlus, ArrowUpDown, ArrowUp, ArrowDown, Calendar, ChevronDown, ChevronRight } from 'lucide-react'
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
  const { filteredVideos, viewMode, loading, filters, tags, setShowSettings, scanPaths, sortField, sortDirection, setSortField, setSortDirection, duplicateScan, duplicateError, duplicateControlBusy, duplicateControlError, setDuplicateScanPaused } = useApp()
  const [renderedCount, setRenderedCount] = useState(INITIAL_BATCH_SIZE)
  const [collapsedMonths, setCollapsedMonths] = useState<Set<string>>(new Set())
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef<HTMLDivElement>(null)
  const filteredVideoIds = filteredVideos.map(video => video.id).join('|')

  // Display order: month groups newest-first; within a month the active sort applies.
  const fullGroups = groupByMonth(filteredVideos)
  const displayVideos = fullGroups.flatMap(g => g.videos)
  const renderedVideos = displayVideos.slice(0, renderedCount)
  const renderedGroups = groupByMonth(renderedVideos)
  const fullCountMap = new Map(fullGroups.map(g => [g.key, g.videos.length]))
  const hasMore = renderedCount < displayVideos.length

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

  // Empty state - no results
  if (filteredVideos.length === 0) {
    const activeFilterTags = tags.filter(t => filters.selectedTagIds.includes(t.id))
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-center max-w-sm animate-fade-in">
          <div className="mx-auto mb-4 h-16 w-16 rounded-2xl bg-surface flex items-center justify-center">
            <Film className="h-8 w-8 text-muted-foreground/40" />
          </div>
          <h3 className="text-base font-medium text-foreground mb-1">No videos found</h3>
          <p className="text-sm text-muted-foreground">
            {filters.searchQuery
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
      </span>
      {duplicateScan?.paused ? (
        <span role="status" className="text-xs text-muted-foreground">重复检查已暂停 {duplicateScan.processed}/{duplicateScan.total}</span>
      ) : duplicateScan?.running ? (
        <span role="status" className="text-xs text-muted-foreground">后台检查重复文件 {duplicateScan.processed}/{duplicateScan.total}</span>
      ) : duplicateScan && duplicateScan.failed > 0 ? (
        <span role="status" className="text-xs text-amber-300">{duplicateScan.failed} 个文件未能完成重复检查</span>
      ) : null}
      {duplicateScan && (duplicateScan.paused || duplicateScan.running) && (
        <button
          type="button"
          disabled={duplicateControlBusy}
          aria-busy={duplicateControlBusy}
          onClick={() => void setDuplicateScanPaused(!duplicateScan.paused)}
          className="rounded-md bg-primary/15 px-2 py-1 text-[11px] font-medium text-primary transition-smooth hover:bg-primary/25 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {duplicateScan.paused ? '继续检查' : '暂停检查'}
        </button>
      )}
      {duplicateControlError && (
        <span role="alert" className="text-xs text-amber-300">{duplicateControlError}</span>
      )}
      {duplicateError && (
        <span role="status" className="text-xs text-amber-300" title={duplicateError}>重复检查状态获取失败，将自动重试</span>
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
        {renderMonthGroups('space-y-1.5', video => <VideoListItem key={video.id} video={video} />)}
        {hasMore && <div ref={loadMoreRef} className="h-px" aria-hidden="true" />}
      </div>
    )
  }

  return (
    <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-3">
      {sortBar}
      {renderMonthGroups('grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-3', video => <VideoCard key={video.id} video={video} />)}
      {hasMore && <div ref={loadMoreRef} className="h-px" aria-hidden="true" />}
    </div>
  )
}