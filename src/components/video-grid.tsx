import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, UIEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useCatalog, useDerived, useLibraryData, useSelection, useStoreActions, useViewPrefs } from '@/lib/store'
import { defaultFilters } from '@/lib/store/types'
import type { Filters } from '@/lib/store/types'
import { hasQueryCriteria } from '@/lib/filters-query'
import { useOpenSettings } from '@/lib/use-open-settings'
import { SORT_OPTIONS } from '@/lib/types'
import type { SortField, VideoFile } from '@/lib/types'
import { VideoCard, VideoListItem } from './video-card'
import { BatchActionBar } from './batch-bar'
import { FolderPicker } from './folder-picker'
import { toast } from './ui/toast'
import { Film, FolderPlus, ArrowUpDown, ArrowUp, ArrowDown, Calendar, ChevronDown, ChevronRight, CheckSquare, Square, Loader2 } from 'lucide-react'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'

const UNKNOWN_MONTH_KEY = 'unknown'

// The library's scroll position survives in-page navigation to the player and
// back (sessionStorage keeps it across a full reload too).
const LIBRARY_SCROLL_KEY = 'videovault-library-scroll'

function readSavedLibraryScroll(): number {
  try {
    const saved = Number(sessionStorage.getItem(LIBRARY_SCROLL_KEY))
    return Number.isFinite(saved) && saved > 0 ? saved : 0
  } catch { return 0 }
}

function saveLibraryScroll(top: number) {
  try { sessionStorage.setItem(LIBRARY_SCROLL_KEY, String(Math.round(top))) } catch { /* private mode */ }
}

// Mirrors the CSS the grid used to rely on: minmax(min(100%, 320px), 1fr) with gap-3.
const MIN_CARD_WIDTH = 320
const GRID_GAP = 12
const ROW_OVERSCAN = 5
// Rows before the end of the loaded window at which the next page is fetched.
const ROW_LOAD_AHEAD = 25

// Deviating from defaults in any field means the view is a server query: the
// grid holds the matching window, not the whole library. duplicateYear is
// excluded there (a result-level client sub-filter); the shared
// hasQueryCriteria in filters-query.ts is the single source of truth.
function filterValueEquals(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
  }
  return a === b
}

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
function groupVideosByMonth(videos: VideoFile[]): MonthGroup[] {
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

// Flat windowing rows: the sort bar, one header per month, then either card
// chunks of `cols` (grid) or single items (list). Only rows near the viewport
// are mounted, so a ten-thousand-video library costs about a screenful of cards.
type GridRow =
  | { kind: 'sortbar'; key: string }
  | { kind: 'header'; key: string; groupKey: string; label: string; collapsed: boolean; total: number }
  | { kind: 'cards'; key: string; label: string; videos: VideoFile[] }
  | { kind: 'item'; key: string; label: string; video: VideoFile }

function rowLabel(row: GridRow): string | null {
  return row.kind === 'header' || row.kind === 'cards' || row.kind === 'item' ? row.label : null
}

function estimateRowSize(row: GridRow, cols: number, listWidth: number): number {
  switch (row.kind) {
    case 'sortbar': return 44
    case 'header': return 40
    case 'item': return 94
    case 'cards': {
      const cardWidth = listWidth > 0 ? (listWidth - (cols - 1) * GRID_GAP) / cols : MIN_CARD_WIDTH
      return Math.round((cardWidth * 9) / 16) + 108
    }
  }
}

export function VideoGrid() {
  // Every domain the grid renders from, each its own subscription: a watch
  // write moves the library atom (new row objects) but not the view; a
  // selection toggle moves neither the rows nor the filters.
  const { filteredVideos, monthCounts } = useDerived()
  const { filters, viewMode, sortField, sortDirection, groupByMonth, shuffleSeed } = useViewPrefs()
  const { tags, scanPaths } = useCatalog()
  const { selectionMode, selectedVideoIds } = useSelection()
  const { loading, videosFullyLoaded } = useLibraryData()
  const {
    setSortField, setSortDirection, setGroupByMonth, setSelectedVideoIds, loadMoreVideos, addScanPath,
  } = useStoreActions()
  const [collapsedMonths, setCollapsedMonths] = useState<Set<string>>(new Set())
  const [listWidth, setListWidth] = useState(0)
  const openSettings = useOpenSettings()
  // First-run onboarding: folder picker + visible scan feedback, so an empty
  // library never dead-ends in the settings page.
  const [pickingFolder, setPickingFolder] = useState(false)
  const [scanningPath, setScanningPath] = useState<string | null>(null)
  const [scanSeconds, setScanSeconds] = useState(0)
  useEffect(() => {
    if (!scanningPath) return
    setScanSeconds(0)
    const timer = setInterval(() => setScanSeconds(s => s + 1), 1000)
    return () => clearInterval(timer)
  }, [scanningPath])
  const startScan = async (folder: string) => {
    setPickingFolder(false)
    setScanningPath(folder)
    try {
      // Registers the path and rescans the library in one call; the grid
      // takes over as soon as the videos land.
      await addScanPath(folder)
    } catch (err) {
      toast(`Could not add folder: ${(err as Error).message}`, 'error')
    } finally {
      setScanningPath(null)
    }
  }
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const resizeObserverRef = useRef<ResizeObserver | null>(null)
  const anchorIdRef = useRef<string | null>(null)

  // Restore the position the library was left at when the user navigated to
  // the player. The scroll div only mounts once videos are loaded, so the
  // restore lives in its ref callback rather than a mount effect.
  const restoreScrollRef = useRef(readSavedLibraryScroll())
  const attachScroll = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el
    if (el && restoreScrollRef.current > 0) {
      el.scrollTop = restoreScrollRef.current
      restoreScrollRef.current = 0
    }
  }, [])
  // Save on scroll (throttled) and once more on unmount for the trailing gap.
  const lastScrollSaveRef = useRef(0)
  const handleLibraryScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const now = Date.now()
    if (now - lastScrollSaveRef.current < 150) return
    lastScrollSaveRef.current = now
    saveLibraryScroll(e.currentTarget.scrollTop)
  }, [])
  useEffect(() => () => {
    const el = scrollRef.current
    if (el) saveLibraryScroll(el.scrollTop)
  }, [])

  // Display order: month groups newest-first; within a month the active sort
  // applies. Grouping is only applied when it cannot contradict the order the
  // user asked for: a size/rating/duration sort or the random shuffle are
  // global orders, and bucketing the result by month would silently undo
  // them (the sort would only ever reorder inside a month). Those two modes
  // therefore fall back to one flat list, and the toggle says why.
  const shuffleActive = shuffleSeed !== null
  const sortKeepsGroups = sortField === 'default' || sortField === 'date'
  const groupingActive = groupByMonth && sortKeepsGroups && !shuffleActive
  const groupingBlockedReason = shuffleActive
    ? 'Month grouping is off while Surprise me is on'
    : sortKeepsGroups ? '' : `Month grouping is off while sorting by ${SORT_OPTIONS.find(o => o.value === sortField)?.label ?? sortField}`
  const displayGroups = useMemo<MonthGroup[]>(
    () => (groupingActive
      ? groupVideosByMonth(filteredVideos)
      // One flat group without a header: same rows, no month buckets.
      : [{ key: 'flat', label: '', videos: filteredVideos }]),
    [groupingActive, filteredVideos],
  )
  // Filters and any explicit sort need the full library to be correct; don't
  // wait for scroll boundaries in that case, pull every page up front.
  const activeFilters = useMemo(() => hasQueryCriteria(filters, sortField, shuffleSeed), [filters, sortField, shuffleSeed])
  // Header totals describe the whole month, not the rows that happen to be
  // loaded: the first page is 500 rows, so an unfiltered October would read
  // "21 videos" while 400 more wait on the server. With a filter active the
  // grid pulls every page anyway, so the local count is the right one there.
  const groupTotal = useCallback((key: string, loaded: number) =>
    activeFilters ? loaded : (monthCounts[key] ?? loaded), [activeFilters, monthCounts])
  const fullCountMap = useMemo(() => new Map(displayGroups.map(g => [g.key, g.videos.length])), [displayGroups])
  const displayVideos = useMemo(() => displayGroups.flatMap(g => g.videos), [displayGroups])

  // "Select all" covers the whole current scope, not just the pages the scroll
  // has pulled so far: with pages still on the server, finish loading first
  // (the grid is virtualized, so the extra rows cost nothing to render), then
  // select every row. Both reads below go through ref mirrors — the closure's
  // state and memo values would stay stale across the loading awaits.
  const videosFullyLoadedRef = useRef(videosFullyLoaded)
  videosFullyLoadedRef.current = videosFullyLoaded
  const displayVideosRef = useRef(displayVideos)
  displayVideosRef.current = displayVideos
  const [selectAllBusy, setSelectAllBusy] = useState(false)
  const selectAll = async () => {
    if (selectAllBusy) return
    if (!videosFullyLoadedRef.current) {
      setSelectAllBusy(true)
      try {
        // The guard bounds a pathological server that keeps handing out cursors.
        for (let page = 0; page < 200 && !videosFullyLoadedRef.current; page++) {
          await loadMoreVideos()
        }
      } catch { /* partial loading still selects what arrived */ } finally {
        setSelectAllBusy(false)
      }
    }
    setSelectedVideoIds(displayVideosRef.current.map(v => v.id))
  }

  const cols = listWidth > 0
    ? Math.max(1, Math.floor((listWidth + GRID_GAP) / (MIN_CARD_WIDTH + GRID_GAP)))
    : 1

  const rows = useMemo<GridRow[]>(() => {
    const out: GridRow[] = [{ kind: 'sortbar', key: 'sortbar' }]
    for (const group of displayGroups) {
      if (groupingActive) {
        const collapsed = collapsedMonths.has(group.key)
        out.push({
          kind: 'header',
          key: `h:${group.key}`,
          groupKey: group.key,
          label: group.label,
          collapsed,
          total: groupTotal(group.key, fullCountMap.get(group.key) ?? group.videos.length),
        })
        if (collapsed) continue
      }
      if (viewMode === 'list') {
        for (const video of group.videos) {
          out.push({ kind: 'item', key: `i:${video.id}`, label: group.label, video })
        }
      } else {
        for (let i = 0; i < group.videos.length; i += cols) {
          out.push({ kind: 'cards', key: `r:${group.key}:${i}`, label: group.label, videos: group.videos.slice(i, i + cols) })
        }
      }
    }
    return out
  }, [displayGroups, groupingActive, fullCountMap, groupTotal, collapsedMonths, viewMode, cols])

  // Measure the windowed content area (width drives the card column count).
  const attachList = useCallback((el: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect()
    resizeObserverRef.current = null
    if (!el) return
    setListWidth(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? el.clientWidth
      setListWidth(Math.round(width))
    })
    observer.observe(el)
    resizeObserverRef.current = observer
  }, [])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: index => estimateRowSize(rows[index], cols, listWidth),
    getItemKey: index => rows[index].key,
    overscan: ROW_OVERSCAN,
  })

  // Windowed loading: approaching the end of the loaded rows with more pages
  // on the server pulls the next window, so libraries larger than one page
  // still start with a fast first screen. In query mode the same prefetch
  // walks the matching window (loadMoreVideos carries the query).
  const visibleRowItems = virtualizer.getVirtualItems()
  const lastVisibleRowIndex = visibleRowItems.length > 0 ? visibleRowItems[visibleRowItems.length - 1].index : -1
  useEffect(() => {
    if (videosFullyLoaded) return
    if (rows.length === 0) return
    if (lastVisibleRowIndex < rows.length - ROW_LOAD_AHEAD) return
    void loadMoreVideos()
  }, [videosFullyLoaded, rows.length, lastVisibleRowIndex, loadMoreVideos])

  // Background refreshes recreate filters without changing their values.
  const previousFiltersRef = useRef(filters)
  useEffect(() => {
    const changed = (Object.keys(defaultFilters) as Array<keyof Filters>).some(
      key => !filterValueEquals(previousFiltersRef.current[key], filters[key]),
    )
    previousFiltersRef.current = filters
    if (!changed) return
    restoreScrollRef.current = 0
    saveLibraryScroll(0)
    virtualizer.scrollToOffset(0)
  }, [filters, virtualizer])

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
      ? <VideoListItem key={video.id} video={video} nonInteractive={selectionMode} />
      : <VideoCard key={video.id} video={video} nonInteractive={selectionMode} />
    if (!selectionMode) {
      // `contents` keeps the grid layout while giving the keyboard navigator one
      // element per card (a card contains several links itself).
      return <div key={video.id} data-video-card={video.id} className="contents">{card}</div>
    }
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

  // Empty state - no scan paths: onboarding card (pick folder → scan → done).
  if (scanPaths.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <div className="w-full max-w-lg text-center animate-fade-in">
          <img
            src="/images/empty-state.png"
            alt="VideoVault illustration"
            className="mx-auto mb-8 w-64 h-48 object-cover rounded-2xl opacity-80"
          />
          <h2 className="text-2xl font-bold text-foreground mb-3">Welcome to VideoVault</h2>
          <p className="text-sm text-muted-foreground mb-6 leading-relaxed max-w-sm mx-auto">
            Pick the folder where your videos live. Everything playable gets discovered automatically — no typing paths.
          </p>
          {scanningPath ? (
            <div className="mx-auto max-w-sm rounded-xl border border-border bg-card p-4 text-left">
              <div className="flex items-center gap-2 text-sm text-foreground">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                <span>
                  Scanning <span className="font-medium">{scanningPath.split(/[\\/]/).filter(Boolean).pop() || scanningPath}</span>…
                </span>
              </div>
              <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface">
                <div className="h-full w-full gradient-primary animate-pulse" />
              </div>
              <p className="mt-2 truncate text-[11px] text-muted-foreground" title={scanningPath}>
                {scanningPath} · {scanSeconds}s · the first scan indexes every file
              </p>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-center gap-3">
              <Button className="h-11 px-6" onClick={() => setPickingFolder(true)}>
                <FolderPlus className="h-4 w-4 mr-2" />
                Choose folder…
              </Button>
              <Button variant="ghost" className="h-11" onClick={() => openSettings('folders')}>
                Advanced: add by path
              </Button>
            </div>
          )}
        </div>
        <FolderPicker
          open={pickingFolder}
          title="Choose a video folder"
          onClose={() => setPickingFolder(false)}
          onPick={folder => void startScan(folder)}
        />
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
      <span className="text-xs text-muted-foreground">
        {filteredVideos.length} video{filteredVideos.length !== 1 ? 's' : ''}
      </span>
      {selectionMode && (
        <span className="flex items-center gap-1">
          <button
            onClick={() => void selectAll()}
            disabled={selectAllBusy}
            className="flex items-center gap-1 rounded-md bg-primary/15 px-2 py-1 text-[11px] font-medium text-primary transition-smooth hover:bg-primary/25 disabled:opacity-60"
          >
            {selectAllBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckSquare className="h-3 w-3" />}
            {selectAllBusy ? 'Loading all…' : `Select all ${displayVideos.length}`}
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
      {/* Month grouping is a presentation choice that can contradict a global
          order, so the toggle explains itself when it is temporarily off. */}
      <button
        onClick={() => setGroupByMonth(!groupByMonth)}
        disabled={!sortKeepsGroups || shuffleActive}
        aria-pressed={groupingActive}
        title={groupingBlockedReason || (groupingActive ? 'Turn month grouping off' : 'Group videos by month')}
        className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] transition-smooth ${
          groupingActive
            ? 'bg-primary/15 text-primary font-medium'
            : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground'
        } disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent`}
      >
        <Calendar className="h-3 w-3" />
        Group by month
      </button>
    </div>
  )

  const renderRowContent = (row: GridRow) => {
    switch (row.kind) {
      case 'sortbar':
        return sortBar
      case 'header': {
        const collapsed = row.collapsed
        return (
          <div className="pb-1 pt-1.5">
            <button
              type="button"
              onClick={() => toggleMonth(row.groupKey)}
              className="-mx-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 transition-smooth hover:bg-surface-hover"
            >
              {collapsed
                ? <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                : <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />}
              <Calendar className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="text-sm font-semibold text-foreground">{row.label}</span>
              <span className="text-xs text-muted-foreground">
                {row.total} video{row.total !== 1 ? 's' : ''}
              </span>
            </button>
          </div>
        )
      }
      case 'cards':
        return (
          <div className="pb-3">
            <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
              {row.videos.map(video => renderVideo(video))}
            </div>
          </div>
        )
      case 'item':
        return <div className="pb-1.5">{renderVideo(row.video)}</div>
    }
  }

  // The month a scroll position sits in, shown as a floating chip once the
  // in-flow header has scrolled away (absolute rows cannot be position:sticky).
  const virtualItems = virtualizer.getVirtualItems()
  const firstVisible = virtualItems[0]
  const chipRow = firstVisible && firstVisible.index > 0 ? rows[firstVisible.index] : null
  const chipLabel = chipRow && chipRow.kind !== 'header' ? rowLabel(chipRow) : null

  // Arrow keys move focus card to card, Enter follows the focused link. Only
  // mounted rows exist (the grid is virtualized), so at a boundary the
  // container scrolls to mount the next row and the following press continues.
  const handleKeyboardNav = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const active = document.activeElement as HTMLElement | null
    const card = active?.closest('[data-video-card]') as HTMLElement | null
    if (!card || !event.currentTarget.contains(card)) return
    const cards = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-video-card]'))
    const index = cards.indexOf(card)
    if (index < 0) return
    const top = cards[0].getBoundingClientRect().top
    const columns = Math.max(1, cards.filter(el => Math.abs(el.getBoundingClientRect().top - top) < 4).length)
    const nextIndex = event.key === 'ArrowLeft' ? index - 1
      : event.key === 'ArrowRight' ? index + 1
        : event.key === 'ArrowUp' ? index - columns
          : index + columns
    event.preventDefault()
    const nextCard = cards[nextIndex]
    if (!nextCard) {
      event.currentTarget.scrollBy({ top: event.key === 'ArrowUp' ? -240 : 240 })
      return
    }
    const link = nextCard.querySelector<HTMLElement>('a[href]')
    ;(link ?? nextCard).focus()
    nextCard.scrollIntoView({ block: 'nearest' })
  }

  return (
    <div className="relative min-h-0 flex-1">
      {/* Off-screen rows are not mounted, so keyboard users reach them by
          scrolling: the focused region scrolls with arrow/PageUp/Down, and Tab
          then moves into the cards that just mounted. */}
      <div
        ref={attachScroll}
        onScroll={handleLibraryScroll}
        onKeyDown={handleKeyboardNav}
        tabIndex={0}
        role="region"
        aria-label="Video library"
        className="h-full overflow-y-auto scrollbar-thin p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <div
          ref={attachList}
          style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}
        >
          {virtualItems.map(virtualRow => (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {renderRowContent(rows[virtualRow.index])}
            </div>
          ))}
        </div>
        <BatchActionBar />
      </div>
      {chipLabel && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 top-2 z-20 -translate-x-1/2 rounded-full border border-border bg-background/90 px-3 py-1 text-xs font-medium text-foreground shadow-card backdrop-blur-sm animate-fade-in"
        >
          {chipLabel}
        </div>
      )}
    </div>
  )
}
