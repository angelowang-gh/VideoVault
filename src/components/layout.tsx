import { useState, useRef, useEffect, useCallback } from 'react'
import { useApp, type Filters } from '@/lib/store'
import { RESOLUTION_OPTIONS, ORIENTATION_LABELS, DURATION_OPTIONS, DURATION_LABELS, type Orientation } from '@/lib/types'
import { Search, Grid3X3, List, Settings, Film, FolderOpen, Plus, RefreshCw,
  Monitor, Smartphone, Star, Globe, Clapperboard, Timer, Users, ChevronDown, X, Tag, Calendar,
  Pause, Play, ScanSearch, LoaderCircle, Copy, History, Clock, CheckSquare, ScanFace,
  ListVideo, Shuffle, Tv, Trash2, Menu, PanelLeft, PanelLeftClose, Heart,
  HelpCircle, Equal, Recycle } from 'lucide-react'
import { Button } from './ui/button'
import { getTagColorStyle } from './tag-badge'
import { ShortcutsDialog } from './shortcuts-dialog'
import { ProfileSwitcher } from './profile-switcher'
import { SmartFiltersSection, SaveSmartFilterButton } from './smart-filters'
import { SidebarDirTree } from './sidebar-dir-tree'
import { cn } from '@/lib/utils'
import { isLocalClient, canManage } from '@/lib/api'
import { useI18n } from '@/lib/i18n'

// --- Sidebar navigation state (desktop collapse + mobile drawer) ---

export interface SidebarNav {
  /** Desktop only: the sidebar is collapsed to zero width. */
  collapsed: boolean
  toggleCollapsed: () => void
  /** Mobile only: the sidebar is open as a floating drawer. */
  mobileOpen: boolean
  openMobile: () => void
  closeMobile: () => void
}

export function useSidebarNav(): SidebarNav {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('videovault-sidebar-collapsed') === '1' } catch { return false }
  })
  const [mobileOpen, setMobileOpen] = useState(false)
  const toggleCollapsed = useCallback(() => {
    setCollapsed(prev => {
      try { localStorage.setItem('videovault-sidebar-collapsed', prev ? '0' : '1') } catch { /* private mode */ }
      return !prev
    })
  }, [])
  const openMobile = useCallback(() => setMobileOpen(true), [])
  const closeMobile = useCallback(() => setMobileOpen(false), [])
  return { collapsed, toggleCollapsed, mobileOpen, openMobile, closeMobile }
}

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
  const {
    filters, setFilter: setFilterOnly, clearFilters: clearFiltersOnly,
    setShowSettings, scanPaths, faceClusters, tags, tagCounts,
    collections, collectionCounts, seriesNavGroups,
    resolutionCounts, orientationCounts, ratingCounts,
    durationCounts, countryCounts, sceneCounts, personCounts, yearCounts, yearDuplicateCounts,
    continueCount, recentCount, codecCounts, favoriteCount, totalCount,
  } = useApp()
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

function DuplicateControls() {
  const {
    scanPaths, duplicateScan, duplicateError, duplicateControlBusy, duplicatePrefixBusy, duplicateScopeBusy,
    duplicateControlError, setDuplicateScanPaused, setDuplicatePrefixMb,
    duplicateQueueError, duplicateCheckAllBusy, duplicateCheckAllError,
    checkAllDuplicates, duplicateScopeCount,
  } = useApp()

  if (!scanPaths.length) return null
  // Duplicate checking is host-only on the server (it walks the whole library
  // and drives ffmpeg); hide the control bar rather than render buttons whose
  // requests are refused.
  if (!isLocalClient || !canManage()) return null

  const progress = `${duplicateScan?.processed ?? 0}/${duplicateScan?.total ?? 0}`
  const prefixMb = duplicateScan?.prefixMb ?? 0
  const prefixLabel = prefixMb ? `first ${prefixMb} MB` : 'the whole file'
  const stateLabel = !duplicateScan?.generation ? 'Waiting for library snapshot'
    : duplicateScan.paused ? 'Paused'
    : duplicateScan.running ? 'Scanning'
    : duplicateScan.scope === 'all' ? 'Queue finished' : 'Idle (full library not checked)'
  const errors = [duplicateControlError, duplicateCheckAllError, duplicateQueueError,
    duplicateError && `Duplicate status fetch failed, retrying: ${duplicateError}`].filter(Boolean).join('\n')
  const description = [
    `${duplicateScan?.scope === 'all' ? 'Full-library' : 'On-demand (current scope)'} duplicate check: ${stateLabel} · ${progress}`,
    duplicateScan?.scope === 'all'
      ? `Manual full-library check over ${duplicateScan.libraryTotal} video(s).`
      : `Same-size candidates within the current scope only (${duplicateScopeCount} video(s)); the duplicate filter never shrinks the check scope.`,
    `Comparison depth: hashes ${prefixLabel} of each same-size candidate.`,
    duplicateScan?.failed ? `${duplicateScan.failed} file(s) could not be checked` : '',
    !('IntersectionObserver' in window) ? 'This browser only supports manual check-all' : '',
    errors,
  ].filter(Boolean).join('\n')
  const pauseLabel = duplicateControlBusy ? 'Updating duplicate state' : duplicateScan?.paused ? 'Resume check (current scope)' : 'Pause check'
  const buttonClass = 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40'

  return (
    <div role="group" aria-label="Duplicate check" className="ml-auto flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-surface/50 p-0.5">
      <span
        role="status"
        tabIndex={0}
        aria-label={description}
        title={description}
        className={cn(
          'whitespace-nowrap rounded px-1.5 text-[11px] tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
          errors || duplicateScan?.failed ? 'text-amber-300' : duplicateScan?.running ? 'text-primary' : 'text-muted-foreground',
        )}
      >
        {progress}
        {!!duplicateScan?.failed && <span className="ml-1.5 text-amber-300">{duplicateScan.failed}</span>}
      </span>
      <select
        aria-label="Duplicate comparison depth"
        title={duplicatePrefixBusy ? 'Updating comparison depth'
          : `Comparison depth: hashes ${prefixLabel} of each same-size candidate. ${prefixMb
            ? 'Fast, but identical prefixes are not proof of identical files.'
            : 'Slowest and exact.'}`}
        value={prefixMb}
        disabled={duplicatePrefixBusy || duplicateControlBusy || !duplicateScan?.generation}
        onChange={event => {
          const value = Number(event.target.value)
          if (value !== prefixMb) void setDuplicatePrefixMb(value)
        }}
        className="h-7 shrink-0 cursor-pointer rounded-md bg-transparent px-1 text-[11px] tabular-nums text-muted-foreground transition-smooth hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40"
      >
        {[0, 16, 64, 256, 1024, 4096].map(value => (
          <option key={value} value={value} className="bg-surface text-foreground">
            {value ? `${value}MB` : 'Full'}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={duplicateControlBusy || !duplicateScan?.generation || (duplicateScan.paused && (duplicateScopeBusy || !duplicateScopeCount))}
        aria-busy={duplicateControlBusy || (duplicateScan?.paused && duplicateScopeBusy)}
        aria-label={pauseLabel}
        title={duplicateControlError || (duplicateScan?.paused
          ? duplicateScopeBusy ? 'Syncing current scope' : duplicateScopeCount ? `Resume: on-demand check within the ${duplicateScopeCount} filtered video(s)` : 'No videos in the current scope'
          : 'Pause check: keeps progress within the current scope)')}
        onClick={() => void setDuplicateScanPaused(!duplicateScan?.paused)}
        className={buttonClass}
      >
        {duplicateControlBusy || (duplicateScan?.paused && duplicateScopeBusy) ? <LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          : duplicateScan?.paused ? <Play aria-hidden="true" className="h-3.5 w-3.5" />
          : <Pause aria-hidden="true" className="h-3.5 w-3.5" />}
      </button>
      <button
        type="button"
        disabled={duplicateCheckAllBusy || duplicateControlBusy || duplicateScopeBusy || !duplicateScan?.generation || duplicateScan.paused}
        aria-busy={duplicateCheckAllBusy}
        aria-label={duplicateCheckAllBusy ? 'Submitting check-all' : 'Check all'}
        title={duplicateCheckAllError || (duplicateScan?.paused
          ? 'Check all: resume the check first; this does not unpause automatically'
          : 'Check all: manually submit a full-library duplicate check, ignoring the current filters)')}
        onClick={checkAllDuplicates}
        className={buttonClass}
      >
        {duplicateCheckAllBusy ? <LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          : <ScanSearch aria-hidden="true" className="h-3.5 w-3.5" />}
      </button>
      <span role="alert" className="sr-only">{errors}</span>
    </div>
  )
}

// --- Main area tabs ---
export type MainTab = 'videos' | 'people' | 'tags' | 'collections' | 'history' | 'duplicates' | 'cleanup' | 'trash' | 'settings'

export function MainTabs({ tab, onChange, showSettings, onCloseSettings, trashCount }: {
  tab: MainTab
  onChange: (t: MainTab) => void
  showSettings: boolean
  onCloseSettings: () => void
  trashCount: number
}) {
  const { t } = useI18n()
  return (
    <div className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-background px-3 [container-type:inline-size]">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {(['videos', 'people', 'tags', 'collections', 'history', ...(isLocalClient && canManage() ? ['duplicates', 'cleanup'] as const : []), ...(trashCount > 0 ? ['trash'] as const : [])] as const).map(tabId => (
          <button
            key={tabId}
            title={t(`nav.${tabId}`)}
            aria-label={t(`nav.${tabId}`)}
            onClick={() => onChange(tabId)}
            className={cn(
              "flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm capitalize transition-smooth",
              tab === tabId
                ? "bg-surface font-medium text-foreground"
                : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            {tabId === 'videos' ? <Film className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'people' ? <Users className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'tags' ? <Tag className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'collections' ? <ListVideo className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'trash' ? <Trash2 className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'duplicates' ? <Equal className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'cleanup' ? <Recycle className="h-3.5 w-3.5 shrink-0" />
              : <History className="h-3.5 w-3.5 shrink-0" />}
            <span className="truncate [@container(max-width:480px)]:hidden">{t(`nav.${tabId}`)}</span>
          </button>
        ))}
        {showSettings && (
          <button
            aria-label={t('nav.settings')}
            title={t('nav.settings')}
            onClick={() => onChange('settings')}
            className={cn(
              "group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm capitalize transition-smooth",
              tab === 'settings'
                ? "bg-surface font-medium text-foreground"
                : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            <Settings className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate [@container(max-width:480px)]:hidden">{t('nav.settings')}</span>
            <span
              role="button"
              title="Close settings"
              onClick={e => { e.stopPropagation(); onCloseSettings() }}
              className="ml-0.5 shrink-0 rounded p-0.5 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </span>
          </button>
        )}
      </div>
      <DuplicateControls />
    </div>
  )
}

// --- TopBar ---
export function TopBar({ nav }: { nav?: SidebarNav }) {
  const { filters, setFilter, viewMode, setViewMode, refreshVideos, setShowSettings, selectionMode, setSelectionMode, setSelectedVideoIds, shuffleSeed, setShuffleSeed, reshuffle } = useApp()
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [showHelp, setShowHelp] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); inputRef.current?.focus(); return }
      if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey) return
      // Bare "?" is a real character in text fields: never hijack typing there.
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
      e.preventDefault()
      setShowHelp(true)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  const handleRefresh = async () => { setIsRefreshing(true); await refreshVideos(); setIsRefreshing(false) }

  return (
    <header className="flex h-14 items-center gap-4 border-b border-border bg-background px-6">
      {nav && (
        <>
          <Button variant="ghost" size="icon" className="md:hidden shrink-0" title="Open navigation" aria-label="Open navigation" onClick={nav.openMobile}>
            <Menu className="h-4 w-4" />
          </Button>
          {nav.collapsed && (
            <Button variant="ghost" size="icon" className="hidden md:inline-flex shrink-0" title="Show navigation" aria-label="Show navigation" onClick={nav.toggleCollapsed}>
              <PanelLeft className="h-4 w-4" />
            </Button>
          )}
        </>
      )}
      <div className="relative flex-1 max-w-md">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          placeholder="Search — words, res:1080p, dur:>10min, rating:>=4, year:2012, #tag, @person"
          title={'Query syntax: bare words match filename/description/tags/person (pinyin works).\n'
            + 'res:4k|2k|1080p|720p|480p — resolution\n'
            + 'dur:10-30min or dur:>10min — duration bucket\n'
            + 'rating:4 or rating:>=3 — rating\n'
            + 'year:2012 — release year\n'
            + 'country:Japan, scene:Beach, person:smith, #tagname — partial matches'}
          value={filters.searchQuery}
          onChange={e => setFilter('searchQuery', e.target.value)}
          className="h-9 w-full rounded-lg border border-border bg-surface pl-10 pr-9 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
        />
        {/* A title tooltip is invisible on touch, so the syntax also has a
            tappable entry point here. */}
        <button
          type="button"
          title="Search syntax and keyboard shortcuts"
          aria-label="Search syntax and keyboard shortcuts"
          onClick={() => setShowHelp(true)}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
        >
          <HelpCircle className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" onClick={handleRefresh} title="Refresh">
          <RefreshCw className={cn("h-4 w-4", isRefreshing && "animate-spin")} />
        </Button>
        <Button variant="ghost" size="icon" onClick={() => setShowHelp(true)} title="Keyboard shortcuts and search syntax (?)" aria-label="Help">
          <HelpCircle className="h-4 w-4" />
        </Button>
        {canManage() && (
          <Button
            variant={selectionMode ? "default" : "ghost"}
            size="sm"
            title="Batch selection: set tags, rating, country, scene or person for the selected videos. Shift+click a second card to select the whole range between them."
            aria-pressed={selectionMode}
            onClick={() => { if (selectionMode) setSelectedVideoIds([]); setSelectionMode(!selectionMode) }}
          >
            <CheckSquare className="h-4 w-4" />
            Select
          </Button>
        )}
        <div className="flex rounded-lg border border-border bg-surface p-0.5">
          <button onClick={() => setViewMode('grid')} className={cn("rounded-md p-1.5 transition-smooth", viewMode === 'grid' ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
            <Grid3X3 className="h-4 w-4" />
          </button>
          <button onClick={() => setViewMode('list')} className={cn("rounded-md p-1.5 transition-smooth", viewMode === 'list' ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
            <List className="h-4 w-4" />
          </button>
        </div>
        {/* Shuffle: randomizes the current filter scope; click again for a new batch */}
        <div className={cn("flex items-center rounded-lg border border-border bg-surface p-0.5", shuffleSeed !== null && "border-primary/60")}>
          <button
            onClick={reshuffle}
            aria-pressed={shuffleSeed !== null}
            title={shuffleSeed !== null ? 'Shuffle again: re-randomize the current scope' : 'Surprise me: shuffle the current filter scope'}
            className={cn(
              "flex items-center gap-1 rounded-md px-2 py-1.5 text-xs transition-smooth",
              shuffleSeed !== null
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Shuffle className="h-4 w-4" />
            <span className="hidden xl:inline">Surprise me</span>
          </button>
          {shuffleSeed !== null && (
            <button
              onClick={() => setShuffleSeed(null)}
              title="Exit shuffle"
              aria-label="Exit shuffle"
              className="rounded-md p-1.5 text-muted-foreground transition-smooth hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <Button variant="outline" size="sm" onClick={() => setShowSettings(true)}>
          <Plus className="h-4 w-4 mr-1" /> Add Folder
        </Button>
        <ProfileSwitcher />
      </div>
      <ShortcutsDialog open={showHelp} onClose={() => setShowHelp(false)} />
    </header>
  )
}
