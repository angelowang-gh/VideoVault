import { useState, useRef, useEffect } from 'react'
import { useApp } from '@/lib/store'
import { RESOLUTION_OPTIONS, ORIENTATION_LABELS, DURATION_OPTIONS, DURATION_LABELS, type Orientation } from '@/lib/types'
import {
  Search, Grid3X3, List, Settings, Film, FolderOpen, Plus, RefreshCw,
  Monitor, Smartphone, Star, Globe, Clapperboard, Timer, Users, ChevronDown, X,
} from 'lucide-react'
import { Button } from './ui/button'
import { TagBadge } from './tag-badge'
import { cn } from '@/lib/utils'

// --- Collapsible sidebar section ---
function SidebarSection({ title, icon: Icon, children, defaultOpen = true }: {
  title: string; icon: React.ElementType; children: React.ReactNode; defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="px-3 pb-1">
      <button
        onClick={() => setOpen(!open)}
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
export function Sidebar() {
  const {
    tags, filters, setFilter, clearFilters,
    setShowSettings, videos, scanPaths, faceClusters,
    resolutionCounts, orientationCounts, ratingCounts,
    durationCounts, countryCounts, sceneCounts, pathCounts,
  } = useApp()

  const hasActiveFilters = filters.selectedTagIds.length > 0 ||
    filters.selectedPath || filters.resolution || filters.orientation ||
    filters.rating !== null || filters.duration || filters.country ||
    filters.scene || filters.person || filters.faceClusterId

  const toggleTag = (id: string) => {
    const ids = filters.selectedTagIds.includes(id)
      ? filters.selectedTagIds.filter(t => t !== id)
      : [...filters.selectedTagIds, id]
    setFilter('selectedTagIds', ids)
  }

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-border bg-sidebar">
      {/* Logo */}
      <div className="flex items-center gap-3 px-5 py-4">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg gradient-primary shadow-glow">
          <Film className="h-5 w-5 text-primary-foreground" />
        </div>
        <div>
          <h1 className="text-base font-bold text-foreground tracking-tight">VideoVault</h1>
          <p className="text-xs text-muted-foreground">{videos.length} videos</p>
        </div>
      </div>

      <div className="mx-4 h-px bg-border" />

      {/* All Videos + Clear */}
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
          <span className="text-xs text-muted-foreground">{videos.length}</span>
        </button>
      </nav>

      {/* Scrollable filters */}
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {/* Scan Paths */}
        {scanPaths.length > 0 && (
          <SidebarSection title="Folders" icon={FolderOpen}>
            {scanPaths.map(sp => {
              const label = sp.split(/[/\\]/).filter(Boolean).pop() || sp
              return (
                <FilterItem
                  key={sp}
                  label={label}
                  count={pathCounts[sp] || 0}
                  active={filters.selectedPath === sp}
                  onClick={() => setFilter('selectedPath', filters.selectedPath === sp ? null : sp)}
                />
              )
            })}
          </SidebarSection>
        )}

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

        {/* People (face recognition) */}
        <SidebarSection title="People" icon={Users}>
          {faceClusters.map(c => (
            <button
              key={c.id}
              onClick={() => setFilter('faceClusterId', filters.faceClusterId === c.id ? null : c.id)}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-md px-3 py-1.5 text-sm transition-smooth text-left",
                filters.faceClusterId === c.id
                  ? "bg-surface text-foreground"
                  : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              )}
            >
              <img
                src={c.repFaceUrl}
                alt={c.name}
                className="h-7 w-7 shrink-0 rounded-full border border-border bg-surface-hover object-cover"
              />
              <span className="flex-1 truncate">{c.name}</span>
              <span className="text-xs text-muted-foreground">{c.videoIds.length}</span>
            </button>
          ))}
          {faceClusters.length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No faces detected yet</p>
          )}
        </SidebarSection>

        {/* Tags */}
        <SidebarSection title="Tags" icon={Film}>
          {tags.map(tag => (
            <button
              key={tag.id}
              onClick={() => toggleTag(tag.id)}
              className={cn(
                "flex items-center gap-2 rounded-md px-3 py-1.5 text-sm transition-smooth text-left",
                filters.selectedTagIds.includes(tag.id)
                  ? "bg-surface text-foreground"
                  : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              )}
            >
              <TagBadge name={tag.name} color={tag.color} />
            </button>
          ))}
          {tags.length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No tags yet</p>
          )}
        </SidebarSection>
      </div>

      {/* Active filter chips */}
      {hasActiveFilters && (
        <div className="border-t border-border px-3 py-2">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs text-muted-foreground">Active Filters</span>
            <button onClick={clearFilters} className="text-xs text-primary hover:underline">Clear all</button>
          </div>
          <div className="flex flex-wrap gap-1">
            {filters.selectedPath && (
              <FilterChip label={filters.selectedPath.split(/[/\\]/).pop() || ''} onRemove={() => setFilter('selectedPath', null)} />
            )}
            {filters.resolution && <FilterChip label={filters.resolution} onRemove={() => setFilter('resolution', null)} />}
            {filters.orientation && <FilterChip label={ORIENTATION_LABELS[filters.orientation]} onRemove={() => setFilter('orientation', null)} />}
            {filters.duration && <FilterChip label={DURATION_LABELS[filters.duration]} onRemove={() => setFilter('duration', null)} />}
            {filters.rating !== null && <FilterChip label={`${filters.rating} star`} onRemove={() => setFilter('rating', null)} />}
            {filters.country && <FilterChip label={filters.country} onRemove={() => setFilter('country', null)} />}
            {filters.scene && <FilterChip label={filters.scene} onRemove={() => setFilter('scene', null)} />}
            {filters.faceClusterId && (
              <FilterChip
                label={faceClusters.find(c => c.id === filters.faceClusterId)?.name || 'Person'}
                onRemove={() => setFilter('faceClusterId', null)}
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
    </aside>
  )
}

function FilterChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs text-foreground">
      {label}
      <button onClick={onRemove} className="text-muted-foreground hover:text-foreground"><X className="h-3 w-3" /></button>
    </span>
  )
}

// --- Main area tabs ---
export function MainTabs({ tab, onChange }: { tab: 'videos' | 'people'; onChange: (t: 'videos' | 'people') => void }) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-background px-4">
      {(['videos', 'people'] as const).map(t => (
        <button
          key={t}
          onClick={() => onChange(t)}
          className={cn(
            "flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm capitalize transition-smooth",
            tab === t
              ? "bg-surface font-medium text-foreground"
              : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          )}
        >
          {t === 'videos' ? <Film className="h-3.5 w-3.5" /> : <Users className="h-3.5 w-3.5" />}
          {t}
        </button>
      ))}
    </div>
  )
}

// --- TopBar ---
export function TopBar() {
  const { filters, setFilter, viewMode, setViewMode, refreshVideos, setShowSettings } = useApp()
  const [isRefreshing, setIsRefreshing] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); inputRef.current?.focus() }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  const handleRefresh = async () => { setIsRefreshing(true); await refreshVideos(); setIsRefreshing(false) }

  return (
    <header className="flex h-14 items-center gap-4 border-b border-border bg-background px-6">
      <div className="relative flex-1 max-w-md">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          placeholder="Search videos...  Ctrl+K"
          value={filters.searchQuery}
          onChange={e => setFilter('searchQuery', e.target.value)}
          className="h-9 w-full rounded-lg border border-border bg-surface pl-10 pr-4 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary transition-smooth"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" onClick={handleRefresh} title="Refresh">
          <RefreshCw className={cn("h-4 w-4", isRefreshing && "animate-spin")} />
        </Button>
        <div className="flex rounded-lg border border-border bg-surface p-0.5">
          <button onClick={() => setViewMode('grid')} className={cn("rounded-md p-1.5 transition-smooth", viewMode === 'grid' ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
            <Grid3X3 className="h-4 w-4" />
          </button>
          <button onClick={() => setViewMode('list')} className={cn("rounded-md p-1.5 transition-smooth", viewMode === 'list' ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
            <List className="h-4 w-4" />
          </button>
        </div>
        <Button variant="outline" size="sm" onClick={() => setShowSettings(true)}>
          <Plus className="h-4 w-4 mr-1" /> Add Folder
        </Button>
      </div>
    </header>
  )
}
