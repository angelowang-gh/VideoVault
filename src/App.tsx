import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { BrowserRouter, Routes, Route, useSearchParams } from 'react-router-dom'
import { AppProvider, useApp } from '@/lib/store'
import { Sidebar, TopBar, MainTabs, useSidebarNav, type MainTab } from '@/components/layout'
import { VideoGrid } from '@/components/video-grid'
import { ConvertQueueIndicator } from '@/components/convert-queue-indicator'
import { SecurityBanner } from '@/components/security-banner'
import { ToastContainer, toast } from '@/components/ui/toast'
import { FilterUrlSync } from '@/components/filter-url-sync'
import { SETTINGS_QUERY_KEY } from '@/lib/use-open-settings'

// Route/tab-level code splitting: the landing grid stays eager, everything
// else loads on demand so a single bad page can't block the whole bundle.
const VideoPlayerPage = lazy(() => import('@/components/video-player').then(m => ({ default: m.VideoPlayerPage })))
const PeoplePage = lazy(() => import('@/components/people-page').then(m => ({ default: m.PeoplePage })))
const TagsPage = lazy(() => import('@/components/tags-page').then(m => ({ default: m.TagsPage })))
const CollectionsPage = lazy(() => import('@/components/collections-page').then(m => ({ default: m.CollectionsPage })))
const HistoryPage = lazy(() => import('@/components/history-page').then(m => ({ default: m.HistoryPage })))
const TrashPage = lazy(() => import('@/components/trash-page').then(m => ({ default: m.TrashPage })))
const DuplicatesPage = lazy(() => import('@/components/duplicates-page').then(m => ({ default: m.DuplicatesPage })))
const CleanupPage = lazy(() => import('@/components/cleanup-page').then(m => ({ default: m.CleanupPage })))
const SettingsPanel = lazy(() => import('@/components/settings-modal').then(m => ({ default: m.SettingsPanel })))

function PageLoading() {
  return (
    <div className="flex flex-1 items-center justify-center min-h-0">
      <div className="h-10 w-10 rounded-full gradient-primary animate-pulse" />
    </div>
  )
}

function MainPage() {
  const { showSettings, setShowSettings, setFilter, lastScanMigrations, lastScanMigrationRejections, trashItems, loadError, refreshVideos } = useApp()
  const [searchParams, setSearchParams] = useSearchParams()
  // A deep link present at load (`/?settings=<section>`) starts the page on
  // the panel, so the first commit is already the right tab. Deciding this in
  // an effect instead would paint the grid first and switch a frame later.
  const [tab, setTab] = useState<MainTab>(() => (searchParams.has(SETTINGS_QUERY_KEY) ? 'settings' : 'videos'))
  const prevTab = useRef<MainTab>('videos')

  // Files that were moved or renamed kept their metadata; tell the user once per scan.
  useEffect(() => {
    if (lastScanMigrations.length > 0) {
      toast(`${lastScanMigrations.length} file(s) were moved or renamed; their tags, ratings and watch progress were migrated`, 'success')
    }
  }, [lastScanMigrations])

  // Same-size files that appeared in an already-known folder are never paired
  // automatically (a NAS two-end sync looks identical to a move). The metadata
  // is still stored on the old path, so say so instead of losing it silently.
  useEffect(() => {
    if (lastScanMigrationRejections.length === 0) return
    const first = lastScanMigrationRejections[0]
    toast(
      `${lastScanMigrationRejections.length} file(s) were not matched because their folder already existed (${first.name || first.path}). `
      + 'Their previous tags, ratings and watch progress are kept — restore them manually.',
      'info',
    )
  }, [lastScanMigrationRejections])

  // The trash tab only exists while records do; leaving it automatically when
  // the list empties keeps the tab bar and the content in sync.
  useEffect(() => {
    if (tab === 'trash' && trashItems.length === 0) setTab('videos')
  }, [tab, trashItems.length])

  // Opening settings (from sidebar / top bar / empty state) switches to the settings tab
  useEffect(() => {
    if (showSettings) {
      setTab(t => { if (t !== 'settings') prevTab.current = t; return 'settings' })
    }
  }, [showSettings])

  // URL → panel. A `?settings=<section>` link is a request to open the panel
  // on that section: a bookmark or a shared link at a cold start (the tab
  // state above starts on it; this flags the panel open), a refresh, or a link
  // an entry point writes while the panel is closed (see useOpenSettings). The
  // panel must be mounted to read the link itself, so nothing else has to
  // happen first.
  //
  // Keyed on the link alone. When the panel closes, the effect below removes
  // the link; re-running this one on that change must not read as "settings
  // is on, switch back to it".
  const linkedSection = searchParams.get(SETTINGS_QUERY_KEY)
  useEffect(() => {
    if (!linkedSection) return
    if (!showSettings) setShowSettings(true)
    setTab(t => { if (t !== 'settings') prevTab.current = t; return 'settings' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedSection])

  // The panel writes `?settings=<section>` while it is open; whichever way it
  // closes (X, tab switch), the link goes with it so a refresh does not
  // reopen it. The panel itself is unmounted by then.
  //
  // Only a link left behind by a panel that was on the page is removed. A link
  // that arrives while the panel is closed belongs to the next open, and
  // stripping it here is what used to delete a deep link at a cold start
  // before the panel ever mounted.
  const closeSettings = useCallback(() => {
    setShowSettings(false)
    setTab(t => (t === 'settings' ? prevTab.current : t))
    if (searchParams.has(SETTINGS_QUERY_KEY)) {
      const next = new URLSearchParams(searchParams)
      next.delete(SETTINGS_QUERY_KEY)
      setSearchParams(next, { replace: true })
    }
  }, [setShowSettings, searchParams, setSearchParams])
  const panelOnPage = useRef(false)
  useEffect(() => {
    if (tab === 'settings') {
      panelOnPage.current = true
      return
    }
    const justClosed = panelOnPage.current
    panelOnPage.current = false
    if (!justClosed || !searchParams.has(SETTINGS_QUERY_KEY)) return
    const next = new URLSearchParams(searchParams)
    next.delete(SETTINGS_QUERY_KEY)
    setSearchParams(next, { replace: true })
  }, [tab, searchParams, setSearchParams])

  const nav = useSidebarNav()

  return (
    <div className="flex h-screen overflow-hidden bg-background">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground"
      >Skip to content</a>
      {/* Filter state lives in the URL: shareable, refreshable, restorable. */}
      <FilterUrlSync />
      <Sidebar nav={nav} onNavigateToVideos={() => setTab('videos')} />
      <main id="main-content" tabIndex={-1} className="flex flex-1 min-h-0 min-w-0 flex-col focus:outline-none">
        <MainTabs tab={tab} onChange={setTab} showSettings={showSettings} onCloseSettings={closeSettings} trashCount={trashItems.length} />
        {/* A failed load used to only clear the spinner, so an unreachable
            server looked like an empty library. Say what happened and offer a
            retry instead of an empty grid. */}
        {loadError && (
          <div role="alert" className="flex shrink-0 items-center gap-3 border-b border-destructive/40 bg-destructive/10 px-6 py-2 text-sm text-destructive">
            <span className="flex-1">Could not load the library: {loadError}</span>
            <button
              onClick={() => { void refreshVideos() }}
              className="rounded border border-destructive/40 px-2 py-0.5 font-medium hover:bg-destructive/10 transition-smooth"
            >Retry</button>
          </div>
        )}
        <Suspense fallback={<PageLoading />}>
          {tab === 'videos' ? (
            <>
              <TopBar nav={nav} />
              <SecurityBanner />
              <VideoGrid />
            </>
          ) : tab === 'people' ? (
            <PeoplePage
              onSelectCluster={id => {
                setFilter('faceClusterId', id)
                setTab('videos')
              }}
            />
          ) : tab === 'tags' ? (
            <TagsPage
              onSelectTag={id => {
                setFilter('selectedTagIds', [id])
                setTab('videos')
              }}
            />
          ) : tab === 'collections' ? (
            <CollectionsPage
              onSelectCollection={id => {
                setFilter('collectionId', id)
                setTab('videos')
              }}
            />
          ) : tab === 'history' ? (
            <HistoryPage />
          ) : tab === 'duplicates' ? (
            <DuplicatesPage />
          ) : tab === 'cleanup' ? (
            <CleanupPage onOpenDuplicates={() => setTab('duplicates')} />
          ) : tab === 'trash' ? (
            <TrashPage />
          ) : (
            <SettingsPanel />
          )}
        </Suspense>
      </main>
      <ConvertQueueIndicator />
      <ToastContainer />
    </div>
  )
}

function PlayerPage() {
  return (
    <>
      <Suspense fallback={<PageLoading />}>
        <VideoPlayerPage />
      </Suspense>
      <ToastContainer />
    </>
  )
}

function App() {
  return (
    <BrowserRouter>
      <AppProvider>
        <Routes>
          <Route path="/" element={<MainPage />} />
          <Route path="/video/:id" element={<PlayerPage />} />
        </Routes>
      </AppProvider>
    </BrowserRouter>
  )
}

export default App
