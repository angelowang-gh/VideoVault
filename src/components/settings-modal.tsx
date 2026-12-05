import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Globe, Clapperboard, Users } from 'lucide-react'
import { useApp } from '@/lib/store'
import { useI18n } from '@/lib/i18n'
import { SETTINGS_QUERY_KEY } from '@/lib/use-open-settings'
import { COMMON_SECTION_IDS, NavSection, SETTINGS_SECTION_IDS, SettingsNav, readAdvancedOpen, sectionById, writeAdvancedOpen } from './settings/settings-nav'
import { StatsSection } from './settings/overview-section'
import { BackupSection } from './settings/backup-section'
import { CacheSection } from './settings/cache-section'
import { DlnaSection } from './settings/dlna-section'
import { AccessSection } from './settings/access-section'
import { OfflineSection } from './settings/offline-section'
import { ConvertSection } from './settings/transcoding-section'
import { OrphanDataSection } from './settings/orphans-section'
import { ScanPathsSection } from './settings/scan-paths-section'
import { AppearanceSection } from './settings/appearance-section'
import { FaceManagementSection } from './settings/faces-section'
import { ListManagementSection } from './settings/list-management-section'
import { AboutSection } from './settings/about-section'

// Orchestration only: composes the nav rail with the section modules living
// in ./settings/, owns the scroll container, the active-section tracking and
// which sections are on the page.
//
// Two tiers (see settings-nav.tsx): the panel opens on the Common four —
// folders, appearance, access, about — so a new user meets four sections, not
// sixteen. "Advanced settings" in the rail, a search hit, or a deep link to an
// advanced section switches the page to all sections. A search overrides both:
// only the matching sections are mounted while it has text.
//
// Deep link: `?settings=<id>` on the library route opens the panel on that
// section (and reveals its tier). MainPage is what mounts the panel for a
// link — at a cold start, or when one is written while the panel is closed
// (useOpenSettings) — so by the time this component reads the URL the link is
// already in place. The active section is written back to the same parameter
// (replace, no history entries), so a bookmark or a shared link lands exactly
// where the sender was. Closing the panel removes the parameter.
const SECTION_ORDER = SETTINGS_SECTION_IDS.map(id => id.replace('settings-', ''))

export function SettingsPanel() {
  const {
    showSettings, setShowSettings,
    scanPaths, addScanPath, removeScanPath,
    countries, updateCountries,
    scenes, updateScenes,
    persons, updatePersons,
    faceClusters, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
  } = useApp()
  const { t } = useI18n()
  const contentRef = useRef<HTMLDivElement>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  // Where the panel is, and which sections are on the page. Both start from
  // the deep link if there is one, so the first commit already shows the
  // linked section and no later effect has to undo a first-paint on Common.
  const initialLinked = sectionById(searchParams.get(SETTINGS_QUERY_KEY) ?? '')?.id ?? null
  const [activeSection, setActiveSection] = useState(initialLinked ?? 'folders')
  // 'common' shows the four; 'all' shows everything. Search is a separate
  // list on top of either. The tier is the single source of truth for both the
  // page and the rail's Advanced disclosure (the rail is controlled), so they
  // cannot drift. Opens on the remembered choice, unless the link says more.
  const [tier, setTier] = useState<'common' | 'all'>(() => {
    if (initialLinked) return sectionById(initialLinked)?.tier === 'advanced' ? 'all' : 'common'
    return readAdvancedOpen() ? 'all' : 'common'
  })
  const [searchIds, setSearchIds] = useState<string[] | null>(null)

  // URL → panel. A `?settings=<id>` link opens the panel, picks the tier that
  // contains the section and scrolls to it. The first value was consumed by
  // the initial state above; this handles a link that arrives later (a
  // bookmark paste, the user editing the address bar, a link from another
  // page) while the panel is open or closed. Must not run through
  // FilterUrlSync, which rebuilds the query string from the filters and
  // would drop a key it does not know. Closing (any path) removes the
  // parameter from MainPage, since this component is unmounted by then.
  const linked = searchParams.get(SETTINGS_QUERY_KEY)
  const consumedLink = useRef(linked)
  // The highlight follows scrolling, not layout. An observation that finds
  // the container where it was last settled describes the same view as the
  // one before — the first after observing, or one caused by a section
  // loading above the viewport — and must not move the highlight (and with
  // it the link in the address bar) off the section that was asked for.
  const settledScrollTop = useRef(0)
  // Lands the view on a section once it is in the DOM. The landing is the
  // page's own doing, so the observation it raises must find the position
  // already recorded. On a short page (the Common four) the container cannot
  // scroll the section to its top; it is on screen all the same, and that is
  // what the highlight should say.
  const landOn = (id: string) => {
    requestAnimationFrame(() => {
      document.getElementById(`settings-${id}`)?.scrollIntoView({ block: 'start' })
      settledScrollTop.current = contentRef.current?.scrollTop ?? 0
    })
  }
  // A deep link that was present at mount still has to open the panel and
  // scroll to the section (the state above put it on the page; the scroll
  // needs the element, so it waits a frame).
  useEffect(() => {
    if (!initialLinked) return
    if (!showSettings) setShowSettings(true)
    landOn(initialLinked)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (linked === consumedLink.current) return
    consumedLink.current = linked
    if (!linked || !sectionById(linked)) return
    if (!showSettings) setShowSettings(true)
    setSearchIds(null)
    const advanced = sectionById(linked)?.tier === 'advanced'
    setTier(advanced ? 'all' : 'common')
    writeAdvancedOpen(advanced)
    setActiveSection(linked)
    // The section mounts in the same commit; the scroll needs the next frame.
    landOn(linked)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked, showSettings])

  // Track which section is near the top of the scroll container so the rail
  // follows manual scrolling too, not just clicks. Re-observed whenever the
  // mounted set changes: a section that unmounts must not stay observed.
  const visibleIds = searchIds ?? (tier === 'common' ? COMMON_SECTION_IDS : SECTION_ORDER)
  useEffect(() => {
    const rootEl = contentRef.current
    if (!rootEl) return
    settledScrollTop.current = rootEl.scrollTop
    const observer = new IntersectionObserver(entries => {
      if (rootEl.scrollTop === settledScrollTop.current) return
      settledScrollTop.current = rootEl.scrollTop
      for (const entry of entries) {
        if (entry.isIntersecting) setActiveSection(entry.target.id.replace('settings-', ''))
      }
    }, { root: rootEl, rootMargin: '-8% 0px -85% 0px' })
    for (const id of visibleIds) {
      const el = document.getElementById(`settings-${id}`)
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
  }, [visibleIds])

  // Active section → URL, so the address bar names where the user is and a
  // refresh reopens the panel on the same section.
  useEffect(() => {
    if (!showSettings) return
    if (!visibleIds.includes(activeSection)) return
    if (searchParams.get(SETTINGS_QUERY_KEY) === activeSection) return
    const next = new URLSearchParams(searchParams)
    next.set(SETTINGS_QUERY_KEY, activeSection)
    consumedLink.current = activeSection
    setSearchParams(next, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSection, showSettings])

  const jumpToSection = (id: string) => {
    setActiveSection(id)
    document.getElementById(`settings-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const onSearch = useCallback((matchingIds: string[] | null) => {
    setSearchIds(matchingIds)
    if (matchingIds && matchingIds.length > 0) setActiveSection(matchingIds[0])
  }, [])

  const toggleAdvanced = useCallback(() => {
    const next = tier === 'common' ? 'all' : 'common'
    setTier(next)
    writeAdvancedOpen(next === 'all')
    // Leaving Advanced while an advanced section is active would strand the
    // highlight on an unmounted section; the rail follows the page back to
    // the top.
    if (next === 'common' && !COMMON_SECTION_IDS.includes(activeSection)) setActiveSection('folders')
  }, [tier, activeSection])

  // A jump to a section the current tier hides reveals it: the rail lists
  // only what is mounted, so this is reached from a search hit or a deep link
  // to an advanced section while the page is on Common.
  const jumpRevealing = (id: string) => {
    if (searchIds) { jumpToSection(id); return }
    if (sectionById(id)?.tier === 'advanced' && tier === 'common') { setTier('all'); writeAdvancedOpen(true) }
    jumpToSection(id)
  }

  const sections = useMemo(() => {
    const byId: Record<string, React.ReactNode> = {
      stats: <StatsSection />,
      appearance: <AppearanceSection />,
      about: <AboutSection />,
      backup: <BackupSection />,
      caches: <CacheSection />,
      dlna: <DlnaSection />,
      offline: <OfflineSection />,
      access: <AccessSection />,
      transcoding: <ConvertSection />,
      orphans: <OrphanDataSection />,
      folders: (
        <ScanPathsSection
          scanPaths={scanPaths}
          countries={countries}
          scenes={scenes}
          onAdd={addScanPath}
          onRemove={removeScanPath}
        />
      ),
      faces: (
        <FaceManagementSection
          clusters={faceClusters}
          onRename={renameFaceCluster}
          onDelete={deleteFaceCluster}
          onMerge={mergeFaceClusters}
        />
      ),
      countries: (
        <ListManagementSection
          icon={<Globe className="h-5 w-5 text-primary" />}
          title="Countries"
          description="Manage country classification options for videos."
          items={countries}
          onUpdate={updateCountries}
        />
      ),
      scenes: (
        <ListManagementSection
          icon={<Clapperboard className="h-5 w-5 text-primary" />}
          title="Scenes"
          description="Manage scene/category classification options for videos."
          items={scenes}
          onUpdate={updateScenes}
        />
      ),
      persons: (
        <ListManagementSection
          icon={<Users className="h-5 w-5 text-primary" />}
          title="Persons"
          description="Manage person/character classification options for videos."
          items={persons}
          onUpdate={updatePersons}
        />
      ),
    }
    // Mounted in the canonical order, filtered to the visible set, so the
    // Common four keep the same relative place they have in the full page.
    return SECTION_ORDER.filter(id => visibleIds.includes(id)).map(id => (
      <NavSection key={id} id={id}>{byId[id]}</NavSection>
    ))
  }, [visibleIds, scanPaths, countries, scenes, persons, faceClusters, addScanPath, removeScanPath, updateCountries, updateScenes, updatePersons, renameFaceCluster, deleteFaceCluster, mergeFaceClusters])

  return (
    // A column on phones (the section bar sits above the content, because the
    // rail is not rendered there) and the rail row from md up.
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <SettingsNav
        active={activeSection}
        onJump={jumpRevealing}
        visibleIds={visibleIds}
        advancedOpen={tier === 'all'}
        onToggleAdvanced={toggleAdvanced}
        onSearch={onSearch}
      />
      <div ref={contentRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto scrollbar-thin p-4 space-y-8 md:p-6">
        {sections.length > 0 ? sections : (
          <p className="text-sm text-muted-foreground">{t('settings.search.noResults')}</p>
        )}
      </div>
    </div>
  )
}
