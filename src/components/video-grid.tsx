import { useEffect, useRef, useState } from 'react'
import { useApp } from '@/lib/store'
import { SORT_OPTIONS } from '@/lib/types'
import type { SortField } from '@/lib/types'
import { VideoCard, VideoListItem } from './video-card'
import { Film, FolderPlus, ArrowUpDown, ArrowUp, ArrowDown } from 'lucide-react'
import { Button } from './ui/button'

const INITIAL_BATCH_SIZE = 24
const BATCH_SIZE = 24

export function VideoGrid() {
  const { filteredVideos, viewMode, loading, filters, tags, setShowSettings, scanPaths, sortField, sortDirection, setSortField, setSortDirection } = useApp()
  const [renderedCount, setRenderedCount] = useState(INITIAL_BATCH_SIZE)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef<HTMLDivElement>(null)
  const filteredVideoIds = filteredVideos.map(video => video.id).join('|')
  const renderedVideos = filteredVideos.slice(0, renderedCount)
  const hasMore = renderedCount < filteredVideos.length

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

  if (viewMode === 'list') {
    return (
      <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-3">
        {sortBar}
        <div className="space-y-1.5">
          {renderedVideos.map(video => (
            <VideoListItem key={video.id} video={video} />
          ))}
        </div>
        {hasMore && <div ref={loadMoreRef} className="h-px" aria-hidden="true" />}
      </div>
    )
  }

  return (
    <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-3">
      {sortBar}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-4">
        {renderedVideos.map(video => (
          <VideoCard key={video.id} video={video} />
        ))}
      </div>
      {hasMore && <div ref={loadMoreRef} className="h-px" aria-hidden="true" />}
    </div>
  )
}