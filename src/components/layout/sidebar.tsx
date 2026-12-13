import { useState, useRef, useEffect, useCallback } from 'react'
import { useCatalog, useDerived, useStoreActions, useViewPrefs, type Filters } from '@/lib/store'
import { RESOLUTION_OPTIONS, ORIENTATION_LABELS, DURATION_OPTIONS, DURATION_LABELS, type Orientation } from '@/lib/types'
import { Film, FolderOpen, Settings, Monitor, Smartphone, Star, Globe, Clapperboard, Timer, Users,
  ChevronDown, X, Tag, Calendar, Copy, History, Clock, ScanFace, ListVideo, Tv, Heart, PanelLeftClose } from 'lucide-react'
import { Button } from '../ui/button'
import { getTagColorStyle } from '../tag-badge'
import { SmartFiltersSection, SaveSmartFilterButton } from '../smart-filters'
import { SidebarDirTree } from '../sidebar-dir-tree'
import { cn } from '@/lib/utils'
import type { SidebarNav } from './use-sidebar-nav'

// --- Collapsible sidebar section ---
function SidebarSection({ title, icon: Icon, children, defaultOpen = true }: {
  title: string; icon: React.ElementType; children: React.ReactNode; defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="px-3 pb-1">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        data-keep-drawer
        className="flex w-full items-center gap-2 px-2 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground transition-smooth"
      >
        <Icon className="h-3.5 w-3.5" />
        <span className="flex-1 text-left">{title}</span>
        <ChevronDown className={cn("h-3 w-3 transition-smooth", open ? "" : "-rotate-90")} />
      </button>
      {open && <div className="flex flex-col gap-0.5 pb-2">{children}</div>}
    </div>
  )
}

function FilterItem({ label, count, active, onClick }: {
  label: string; count?: number; active: boolean; onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex items-center justify-between rounded-md px-3 py-1.5 text-sm transition-smooth text-left",
        active ? "bg-surface text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      )}
    >
      <span className="truncate">{label}</span>
      {count !== undefined && count > 0 && (
        <span className="ml-2 text-xs text-muted-foreground">{count}</span>
      )}
    </button>
  )
}

function StarRating({ value, size = 14 }: { value: number; size?: number }) {
  return (
    <span className="inline-flex gap-0.5">
      {[1, 2, 3, 4, 5].map(i => (
        <Star
          key={i}
          className={cn("transition-smooth", i <= value ? "text-[hsl(var(--tag-yellow))] fill-[hsl(var(--tag-yellow))]" : "text-muted-foreground/30")}
          style={{ width: size, height: size }}
        />
      ))}
    </span>
  )
}

// --- Sidebar ---
export function Sidebar({ nav, onNavigateToVideos }: { nav?: SidebarNav; onNavigateToVideos?: () => void }) {
  // The census (derived), the reference lists (catalog), the filter set (view)
  // and the setters (stable actions) — each its own subscription. The sidebar
  // re-renders when the data behind a facet moves, and not on selection or
  // settings changes.
  const viewPrefs = useViewPrefs()
  const catalogData = useCatalog()
  const derived = useDerived()
  const { setFilter: setFilterOnly, clearFilters: clearFiltersOnly, setShowSettings } = useStoreActions()
  const { filters } = viewPrefs
  const { scanPaths, faceClusters, tags, collections } = catalogData
  const {
    tagCounts, collectionCounts, seriesNavGroups,
    resolutionCounts, orientationCounts, ratingCounts,
    durationCounts, countryCounts, sceneCounts, personCounts, yearCounts, yearDuplicateCounts,
    continueCount, recentCount, codecCounts, favoriteCount, totalCount,
  } = derived
  const { mobileOpen, closeMobile } = nav ?? {}

  // Every sidebar filter narrows the VIDEO grid. On other tabs the old code
  // only called setFilter, so the drawer closed with no visible change (very
  // confusing on mobile). Shadow the store setters so all of them switch back.
  const setFilter = useCallback(<K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilterOnly(key, value)
    onNavigateToVideos?.()
  }, [setFilterOnly, onNavigateToVideos])
  const clearFilters = useCallback(() => {
    clearFiltersOnly()
    onNavigateToVideos?.()
  }, [clearFiltersOnly, onNavigateToVideos])

  // A mobile drawer translated off-screen is still in the tab order and the
  // accessibility tree. `inert` removes both; it must NOT apply on desktop,
  // where the sidebar stays visible when mobileOpen is false.
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches)
  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)')
    const onChange = () => setIsMobile(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  const sidebarRef = useRef<HTMLElement>(null)
  const drawerHidden = !!nav && isMobile && !nav.mobileOpen
  useEffect(() => {
    const el = sidebarRef.current
    if (!el) return
    if (drawerHidden) el.setAttribute('inert', '')
    else el.removeAttribute('inert')
  }, [drawerHidden])

  // Esc dismisses the mobile drawer.
  useEffect(() => {
    if (!mobileOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeMobile?.() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mobileOpen, closeMobile])

  const years = Object.keys(yearCounts).sort((a, b) => {
    if (a === 'unknown') return 1
    if (b === 'unknown') return -1
    return Number(b) - Number(a)
  })
  // Everything that narrows the list counts, including the three the panel used
  // to forget: a search-only or codec-only view did not offer "clear filters".
  const hasActiveFilters = filters.searchQuery.trim() !== '' ||
    filters.selectedTagIds.length > 0 ||
    filters.selectedPath || filters.year || filters.duplicateYear || filters.watchFilter || filters.resolution || filters.orientation ||
    filters.rating !== null || filters.duration || filters.country ||
    filters.scene || filters.person || filters.faceClusterId ||
    filters.collectionId || filters.seriesKey || filters.codec || filters.favorite !== null

  return (
    <>
      {/* Mobile backdrop; the drawer slides over the content instead of pushing it */}
      {nav?.mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm md:hidden"
          onClick={nav.closeMobile}
          aria-hidden="true"
        />
      )}
      <aside
        ref={sidebarRef}
        aria-hidden={drawerHidden || undefined}
        className={cn(
          'flex h-full w-64 shrink-0 flex-col border-r border-border bg-sidebar',
          nav && 'fixed inset-y-0 left-0 z-50 transition-transform duration-200 ease-in-out md:static md:z-auto md:transition-[width] md:duration-200',
          nav && (nav.mobileOpen ? 'translate-x-0 shadow-card-hover' : '-translate-x-full md:translate-x-0 md:shadow-none'),
          nav?.collapsed && 'md:w-0 md:overflow-hidden md:border-r-0',
        )}
        onClick={e => {
          // Tapping any navigation action on mobile reads the result in the
          // grid, so the drawer gets out of the way; section toggles and the
          // header keep it open.
          const target = e.target as HTMLElement
          if (nav?.mobileOpen && target.closest('button, a, select') && !target.closest('[data-keep-drawer]')) nav.closeMobile()
        }}
      >
        <div className="flex h-full w-64 shrink-0 flex-col">
      {/* Logo */}
      <div className="flex items-center gap-3 px-5 py-4" data-keep-drawer>
        <div className="flex h-9 w-9 items-center justify-center rounded-lg gradient-primary shadow-glow">
          <Film className="h-5 w-5 text-primary-foreground" />
        </div>
        <div>
          <h1 className="text-base font-bold text-foreground tracking-tight">VideoVault</h1>
          <p className="text-xs text-muted-foreground">{totalCount} videos</p>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={closeMobile}
            aria-label="Close navigation"
            title="Close navigation"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth md:hidden"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={nav?.toggleCollapsed}
            aria-label="Collapse navigation"
            aria-expanded={!(nav?.collapsed ?? false)}
            title="Collapse sidebar"
            className="hidden rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth md:inline-flex"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="mx-4 h-px bg-border" />

      {/* All Videos + watch views + Clear */}
      <nav className="flex flex-col gap-1 px-3 pt-3 pb-1">
        <button
          onClick={clearFilters}
          className={cn(
            "flex items-center justify-between rounded-lg px-3 py-2 text-sm transition-smooth",
            !hasActiveFilters
              ? "bg-surface text-foreground"
              : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          )}
        >
          <span className="flex items-center gap-2">
            <FolderOpen className="h-4 w-4" />
            All Videos
          </span>
          <span className="text-xs text-muted-foreground">{totalCount}</span>
        </button>
        {continueCount > 0 && (
          <button
            onClick={() => setFilter('watchFilter', filters.watchFilter === 'continue' ? null : 'continue')}
            title="Videos you did not finish, most recently played first"
            className={cn(
              "flex items-center justify-between rounded-lg px-3 py-2 text-sm transition-smooth",
              filters.watchFilter === 'continue'
                ? "bg-surface text-foreground"
                : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            <span className="flex items-center gap-2">
              <History className="h-4 w-4" />
              Continue Watching
            </span>
            <span className="text-xs text-muted-foreground">{continueCount}</span>
          </button>
        )}
        {recentCount > 0 && (
          <button
            onClick={() => setFilter('watchFilter', filters.watchFilter === 'recent' ? null : 'recent')}
            title="Recently played videos (including finished)"
            className={cn(
              "flex items-center justify-between rounded-lg px-3 py-2 text-sm transition-smooth",
              filters.watchFilter === 'recent'
                ? "bg-surface text-foreground"
                : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            <span className="flex items-center gap-2">
              <Clock className="h-4 w-4" />
              Recently Played
            </span>
            <span className="text-xs text-muted-foreground">{recentCount}</span>
          </button>
        )}
        {favoriteCount > 0 && (
          <button
            onClick={() => setFilter('favorite', filters.favorite ? null : true)}
            title="Videos you marked with the heart"
            className={cn(
              "flex items-center justify-between rounded-lg px-3 py-2 text-sm transition-smooth",
              filters.favorite
                ? "bg-surface text-foreground"
                : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            <span className="flex items-center gap-2">
              <Heart className={cn('h-4 w-4', filters.favorite && 'fill-destructive text-destructive')} />
              Favorites
            </span>
            <span className="text-xs text-muted-foreground">{favoriteCount}</span>
          </button>
        )}
      </nav>

      {/* Scrollable filters */}
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {/* Collections: ordered manual lists */}
        {collections.length > 0 && (
          <SidebarSection title="Collections" icon={ListVideo}>
            {collections.map(collection => {
              const active = filters.collectionId === collection.id
              return (
                <FilterItem
                  key={collection.id}
                  label={collection.name}
                  count={collectionCounts[collection.id] ?? 0}
                  active={active}
                  onClick={() => {
                    setFilter('seriesKey', null)
                    setFilter('collectionId', active ? null : collection.id)
                  }}
                />
              )
            })}
          </SidebarSection>
        )}

        {/* Saved searches: dynamic membership, applied with one click. */}
        <SmartFiltersSection />

        {/* Series derived from filenames (S01E02 etc), >= 2 episodes. The
            source switches with the view: server census in query mode, local
            index while browsing. */}
        {seriesNavGroups.length > 0 && (
          <SidebarSection title="Series" icon={Tv} defaultOpen={false}>
            {seriesNavGroups.map(group => {
              const active = filters.seriesKey === group.key
              return (
                <FilterItem
                  key={group.key}
                  label={group.name}
                  count={group.count}
                  active={active}
                  onClick={() => {
                    setFilter('collectionId', null)
                    setFilter('seriesKey', active ? null : group.key)
                  }}
                />
              )
            })}
          </SidebarSection>
        )}

        {/* Scan Paths: expandable tree over the library snapshot. */}
        {scanPaths.length > 0 && (
          <SidebarSection title="Folders" icon={FolderOpen}>
            <SidebarDirTree
              selectedPath={filters.selectedPath ?? null}
              onSelect={path => setFilter('selectedPath', path)}
            />
          </SidebarSection>
        )}

        {/* Tags: multi-select with an any/all match switch */}
        {tags.length > 0 && (
          <SidebarSection title="Tags" icon={Tag} defaultOpen={false}>
            {filters.selectedTagIds.length >= 2 && (
              <div className="mb-1 flex items-center justify-between rounded-md bg-surface/60 px-3 py-1.5 text-xs text-muted-foreground">
                <span>Match</span>
                <span className="flex overflow-hidden rounded border border-border">
                  {(['any', 'all'] as const).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={filters.tagMatch === mode}
                      onClick={() => setFilter('tagMatch', mode)}
                      className={cn('px-2 py-0.5 transition-smooth',
                        filters.tagMatch === mode ? 'bg-primary text-primary-foreground' : 'hover:bg-surface-hover')}
                    >
                      {mode === 'any' ? 'Any' : 'All'}
                    </button>
                  ))}
                </span>
              </div>
            )}
            {tags.map(tag => {
              const active = filters.selectedTagIds.includes(tag.id)
              return (
                <div key={tag.id} className={cn('flex items-center rounded-md', active ? 'bg-surface' : 'hover:bg-surface-hover')}>
                  <span className="ml-3 h-2 w-2 shrink-0 rounded-full" style={getTagColorStyle(tag.color)} />
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter('selectedTagIds',
                      active ? filters.selectedTagIds.filter(id => id !== tag.id) : [...filters.selectedTagIds, tag.id])}
                    className={cn('flex min-w-0 flex-1 items-center justify-between rounded-md py-1.5 pl-2 pr-3 text-left text-sm transition-smooth',
                      active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
                  >
                    <span className="truncate">{tag.name}</span>
                    <span className="ml-2 text-xs text-muted-foreground">{tagCounts[tag.id] || 0}</span>
                  </button>
                </div>
              )
            })}
          </SidebarSection>
        )}

        <SidebarSection title="Year" icon={Calendar} defaultOpen={false}>
          {years.map(year => {
            const label = year === 'unknown' ? 'Unknown Date' : year
            const duplicateCount = yearDuplicateCounts[year] || 0
            const duplicatesActive = filters.duplicateYear === year
            return (
              <div key={year} className={cn('flex items-center rounded-md',
                filters.year === year || duplicatesActive ? 'bg-surface' : 'hover:bg-surface-hover')}>
                <button
                  type="button"
                  aria-pressed={filters.year === year && filters.duplicateYear === null}
                  onClick={() => {
                    setFilter('year', filters.duplicateYear !== null ? year : filters.year === year ? null : year)
                    setFilter('duplicateYear', null)
                  }}
                  className={cn('flex min-w-0 flex-1 items-center justify-between rounded-md py-1.5 pl-3 pr-1.5 text-left text-sm transition-smooth focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                    filters.year === year || duplicatesActive ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
                >
                  <span className="truncate">{label}</span>
                  <span className="ml-2 text-xs tabular-nums text-muted-foreground">{yearCounts[year]}</span>
                </button>
                <button
                  type="button"
                  disabled={duplicateCount === 0}
                  aria-pressed={duplicatesActive}
                  aria-label={`Show ${duplicateCount} confirmed duplicate videos from ${label}`}
                  title={`${duplicateCount} confirmed duplicate videos from ${label} in the current filter scope. Includes all copies; unchecked videos are not counted.`}
                  onClick={() => setFilter('duplicateYear', duplicatesActive ? null : year)}
                  className={cn('mr-1 flex shrink-0 items-center gap-1 rounded px-1.5 py-1.5 text-xs tabular-nums transition-smooth focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-default disabled:text-muted-foreground/40',
                    duplicatesActive ? 'bg-primary/15 text-primary underline' : 'text-amber-300 underline decoration-amber-300/40 underline-offset-2 hover:bg-surface-hover disabled:no-underline')}
                >
                  <Copy aria-hidden="true" className="h-3 w-3" />
                  {duplicateCount}
                </button>
              </div>
            )
          })}
          {years.length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No videos available</p>
          )}
        </SidebarSection>

        {/* Resolution */}
        <SidebarSection title="Resolution" icon={Monitor} defaultOpen={false}>
          {RESOLUTION_OPTIONS.map(r => (
            <FilterItem
              key={r}
              label={r}
              count={resolutionCounts[r] || 0}
              active={filters.resolution === r}
              onClick={() => setFilter('resolution', filters.resolution === r ? null : r)}
            />
          ))}
        </SidebarSection>

        {/* Orientation */}
        <SidebarSection title="Orientation" icon={Smartphone} defaultOpen={false}>
          {(['landscape', 'portrait', 'square'] as Orientation[]).map(o => (
            <FilterItem
              key={o}
              label={ORIENTATION_LABELS[o]}
              count={orientationCounts[o] || 0}
              active={filters.orientation === o}
              onClick={() => setFilter('orientation', filters.orientation === o ? null : o)}
            />
          ))}
        </SidebarSection>

        {/* Duration */}
        <SidebarSection title="Duration" icon={Timer} defaultOpen={false}>
          {DURATION_OPTIONS.map(d => (
            <FilterItem
              key={d}
              label={DURATION_LABELS[d]}
              count={durationCounts[d] || 0}
              active={filters.duration === d}
              onClick={() => setFilter('duration', filters.duration === d ? null : d)}
            />
          ))}
        </SidebarSection>

        {/* Star Rating */}
        <SidebarSection title="Rating" icon={Star} defaultOpen={false}>
          {[5, 4, 3, 2, 1].map(r => (
            <button
              key={r}
              onClick={() => setFilter('rating', filters.rating === r ? null : r as 1|2|3|4|5)}
              className={cn(
                "flex items-center justify-between rounded-md px-3 py-1.5 transition-smooth",
                filters.rating === r ? "bg-surface" : "hover:bg-surface-hover"
              )}
            >
              <StarRating value={r} />
              <span className="text-xs text-muted-foreground">{ratingCounts[r] || 0}</span>
            </button>
          ))}
          <FilterItem
            label="Unrated"
            count={ratingCounts[0] || 0}
            active={filters.rating === 0}
            onClick={() => setFilter('rating', filters.rating === 0 ? null : 0)}
          />
        </SidebarSection>

        {/* Country */}
        <SidebarSection title="Country" icon={Globe} defaultOpen={false}>
          {Object.entries(countryCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([c, count]) => (
              <FilterItem
                key={c}
                label={c}
                count={count}
                active={filters.country === c}
                onClick={() => setFilter('country', filters.country === c ? null : c)}
              />
            ))}
          {Object.keys(countryCounts).length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No countries assigned</p>
          )}
        </SidebarSection>

        {/* Scene */}
        <SidebarSection title="Scene" icon={Clapperboard} defaultOpen={false}>
          {Object.entries(sceneCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([s, count]) => (
              <FilterItem
                key={s}
                label={s}
                count={count}
                active={filters.scene === s}
                onClick={() => setFilter('scene', filters.scene === s ? null : s)}
              />
            ))}
          {Object.keys(sceneCounts).length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No scenes assigned</p>
          )}
        </SidebarSection>

        {/* Person (the metadata label, not the face clusters on the People tab) */}
        <SidebarSection title="Person" icon={Users} defaultOpen={false}>
          {Object.entries(personCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([p, count]) => (
              <FilterItem
                key={p}
                label={p}
                count={count}
                active={filters.person === p}
                onClick={() => setFilter('person', filters.person === p ? null : p)}
              />
            ))}
          {Object.keys(personCounts).length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No persons assigned</p>
          )}
        </SidebarSection>

        {/* Codec (as probed from the file) */}
        <SidebarSection title="Codec" icon={Film} defaultOpen={false}>
          {Object.entries(codecCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([codec, count]) => (
              <FilterItem
                key={codec}
                label={codec.toUpperCase()}
                count={count}
                active={filters.codec === codec}
                onClick={() => setFilter('codec', filters.codec === codec ? null : codec)}
              />
            ))}
          {Object.keys(codecCounts).length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No codecs probed yet</p>
          )}
        </SidebarSection>

        {/* Face clusters recognized on the People tab */}
        {faceClusters.length > 0 && (
          <SidebarSection title="Faces" icon={ScanFace} defaultOpen={false}>
            {[...faceClusters]
              .sort((a, b) => b.videoIds.length - a.videoIds.length)
              .map(cluster => {
                const active = filters.faceClusterId === cluster.id
                return (
                  <div key={cluster.id} className={cn('flex items-center rounded-md', active ? 'bg-surface' : 'hover:bg-surface-hover')}>
                    <img
                      src={cluster.repFaceUrl}
                      alt=""
                      loading="lazy"
                      className="ml-2 h-6 w-6 shrink-0 rounded-full object-cover"
                    />
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilter('faceClusterId', active ? null : cluster.id)}
                      className={cn('flex min-w-0 flex-1 items-center justify-between rounded-md py-1.5 pl-2 pr-3 text-left text-sm transition-smooth',
                        active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
                    >
                      <span className="truncate">{cluster.name}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{cluster.videoIds.length}</span>
                    </button>
                  </div>
                )
              })}
          </SidebarSection>
        )}
      </div>

      {/* Active filter chips */}
      {hasActiveFilters && (
        <div className="border-t border-border px-3 py-2">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs text-muted-foreground">Active Filters</span>
            <span className="flex items-center gap-2"><SaveSmartFilterButton /><button onClick={clearFilters} className="text-xs text-primary hover:underline">Clear all</button></span>
          </div>
          <div className="flex flex-wrap gap-1">
            {filters.selectedPath && (
              <FilterChip label={filters.selectedPath.split(/[/\\]/).pop() || ''} onRemove={() => setFilter('selectedPath', null)} />
            )}
            {filters.year && (
              <FilterChip label={filters.year === 'unknown' ? 'Unknown Date' : `Year: ${filters.year}`} onRemove={() => setFilter('year', null)} />
            )}
            {filters.duplicateYear && (
              <FilterChip label={`Duplicates: ${filters.duplicateYear === 'unknown' ? 'Unknown Date' : filters.duplicateYear}`} onRemove={() => setFilter('duplicateYear', null)} />
            )}
            {filters.watchFilter === 'continue' && (
              <FilterChip label="Continue Watching" onRemove={() => setFilter('watchFilter', null)} />
            )}
            {filters.watchFilter === 'recent' && (
              <FilterChip label="Recently Played" onRemove={() => setFilter('watchFilter', null)} />
            )}
            {filters.resolution && <FilterChip label={filters.resolution} onRemove={() => setFilter('resolution', null)} />}
            {filters.orientation && <FilterChip label={ORIENTATION_LABELS[filters.orientation]} onRemove={() => setFilter('orientation', null)} />}
            {filters.duration && <FilterChip label={DURATION_LABELS[filters.duration]} onRemove={() => setFilter('duration', null)} />}
            {filters.rating !== null && <FilterChip label={`${filters.rating} star`} onRemove={() => setFilter('rating', null)} />}
            {filters.country && <FilterChip label={filters.country} onRemove={() => setFilter('country', null)} />}
            {filters.scene && <FilterChip label={filters.scene} onRemove={() => setFilter('scene', null)} />}
            {filters.person && <FilterChip label={filters.person} onRemove={() => setFilter('person', null)} />}
            {filters.selectedTagIds.length > 0 && filters.selectedTagIds.map(tagId => {
              const tag = tags.find(t => t.id === tagId)
              return tag ? (
                <FilterChip
                  key={tagId}
                  label={`${filters.selectedTagIds.length >= 2 && filters.tagMatch === 'all' ? 'All: ' : ''}${tag.name}`}
                  onRemove={() => setFilter('selectedTagIds', filters.selectedTagIds.filter(id => id !== tagId))}
                />
              ) : null
            })}
            {filters.faceClusterId && (
              <FilterChip
                label={faceClusters.find(c => c.id === filters.faceClusterId)?.name || 'Person'}
                onRemove={() => setFilter('faceClusterId', null)}
              />
            )}
            {filters.collectionId && (
              <FilterChip
                label={collections.find(c => c.id === filters.collectionId)?.name || 'Collection'}
                onRemove={() => setFilter('collectionId', null)}
              />
            )}
            {filters.seriesKey && (
              <FilterChip
                label={seriesNavGroups.find(g => g.key === filters.seriesKey)?.name || 'Series'}
                onRemove={() => setFilter('seriesKey', null)}
              />
            )}
          </div>
        </div>
      )}

      {/* Footer */}
      <div className="border-t border-border p-3">
        <Button variant="ghost" size="sm" className="w-full justify-start gap-2" onClick={() => setShowSettings(true)}>
          <Settings className="h-4 w-4" />
          Settings
        </Button>
      </div>
        </div>
      </aside>
    </>
  )
}

function FilterChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs text-foreground">
      {label}
      <button aria-label={`Remove ${label} filter`} onClick={onRemove} className="text-muted-foreground hover:text-foreground"><X className="h-3 w-3" /></button>
    </span>
  )
}
