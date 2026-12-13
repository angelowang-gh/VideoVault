import { useState, useRef, useEffect } from 'react'
import { Search, Grid3X3, List, RefreshCw, Plus, HelpCircle, CheckSquare, Shuffle, X, Menu, PanelLeft } from 'lucide-react'
import { useSelection, useStoreActions, useViewPrefs } from '@/lib/store'
import { Button } from '../ui/button'
import { ShortcutsDialog } from '../shortcuts-dialog'
import { ProfileSwitcher } from '../profile-switcher'
import { cn } from '@/lib/utils'
import { canManage } from '@/lib/api'
import type { SidebarNav } from './use-sidebar-nav'

// --- TopBar ---
export function TopBar({ nav }: { nav?: SidebarNav }) {
  // Interaction-heavy surface: it reads the view domain (what the user is
  // looking at) and the selection domain, plus stable actions — a library
  // write or a member switch must not re-render the search box.
  const viewPrefs = useViewPrefs()
  const selection = useSelection()
  const actions = useStoreActions()
  const { filters, viewMode, shuffleSeed } = viewPrefs
  const { selectionMode } = selection
  const { setFilter, setViewMode, refreshVideos, setSelectionMode, setSelectedVideoIds, setShuffleSeed, reshuffle, setShowSettings } = actions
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
    /* Phones get two rows: search (with the drawer in front of it) on the
       first, controls on the second. The old single h-14 row let ~800px of
       controls sit inside a 375px viewport; the shell's overflow-hidden then
       cut them off with no way to reach Add Folder or the member switcher. */
    <header className="flex min-h-[3.5rem] flex-wrap items-center gap-x-2 gap-y-2 border-b border-border bg-background px-4 py-2 sm:gap-x-4 sm:px-6">
      <div className="flex min-w-0 basis-full items-center gap-2 sm:basis-auto sm:flex-1 sm:gap-4">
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
      <div className="relative min-w-0 flex-1 sm:max-w-md">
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
      </div>
      <div className="flex w-full shrink-0 flex-wrap items-center justify-between gap-1 sm:w-auto sm:flex-nowrap sm:justify-start sm:gap-2">
        <Button variant="ghost" size="icon" onClick={handleRefresh} title="Refresh" aria-label="Refresh">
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
            aria-label="Select"
            onClick={() => { if (selectionMode) setSelectedVideoIds([]); setSelectionMode(!selectionMode) }}
          >
            <CheckSquare className="h-4 w-4" />
            <span className="hidden sm:inline">Select</span>
          </Button>
        )}
        <div className="flex rounded-lg border border-border bg-surface p-0.5">
          <button onClick={() => setViewMode('grid')} title="Grid view" aria-label="Grid view" className={cn("rounded-md p-1.5 transition-smooth", viewMode === 'grid' ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
            <Grid3X3 className="h-4 w-4" />
          </button>
          <button onClick={() => setViewMode('list')} title="List view" aria-label="List view" className={cn("rounded-md p-1.5 transition-smooth", viewMode === 'list' ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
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
        <Button variant="outline" size="sm" onClick={() => setShowSettings(true)} aria-label="Add Folder">
          <Plus className="h-4 w-4 sm:mr-1" /> <span className="hidden sm:inline">Add Folder</span>
        </Button>
        <ProfileSwitcher />
      </div>
      <ShortcutsDialog open={showHelp} onClose={() => setShowHelp(false)} />
    </header>
  )
}
