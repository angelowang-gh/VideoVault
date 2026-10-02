import { useEffect, useRef, useState } from 'react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { AppProvider, useApp } from '@/lib/store'
import { Sidebar, TopBar, MainTabs, useSidebarNav, type MainTab } from '@/components/layout'
import { VideoGrid } from '@/components/video-grid'
import { PeoplePage } from '@/components/people-page'
import { TagsPage } from '@/components/tags-page'
import { CollectionsPage } from '@/components/collections-page'
import { HistoryPage } from '@/components/history-page'
import { TrashPage } from '@/components/trash-page'
import { VideoPlayerPage } from '@/components/video-player'
import { SettingsPanel } from '@/components/settings-modal'
import { ConvertQueueIndicator } from '@/components/convert-queue-indicator'
import { ToastContainer, toast } from '@/components/ui/toast'
import { setDimensionFlushCallback, setFaceContext } from '@/lib/thumbnail'

function MainPage() {
  const { showSettings, setShowSettings, batchUpdateMeta, faceProcessedIds, refreshFaces, setFilter, lastScanMigrations, trashItems } = useApp()
  const [tab, setTab] = useState<MainTab>('videos')
  const prevTab = useRef<MainTab>('videos')

  // Files that were moved or renamed kept their metadata; tell the user once per scan.
  useEffect(() => {
    if (lastScanMigrations.length > 0) {
      toast(`${lastScanMigrations.length} file(s) were moved or renamed; their tags, ratings and watch progress were migrated`, 'success')
    }
  }, [lastScanMigrations])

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

  const closeSettings = () => {
    setShowSettings(false)
    setTab(t => (t === 'settings' ? prevTab.current : t))
  }

  // Set up auto-flush for detected video dimensions
  useEffect(() => {
    setDimensionFlushCallback((updates) => {
      if (Object.keys(updates).length > 0) {
        batchUpdateMeta(updates).catch(() => {})
      }
    })
  }, [batchUpdateMeta])

  // Wire face processing context (processed video IDs + refresh after uploads)
  useEffect(() => {
    setFaceContext(() => new Set(faceProcessedIds), () => { refreshFaces() })
  }, [faceProcessedIds, refreshFaces])

  const nav = useSidebarNav()

  return (
    <div className="flex h-screen overflow-hidden bg-background">
      <Sidebar nav={nav} />
      <main className="flex flex-1 min-h-0 min-w-0 flex-col">
        <MainTabs tab={tab} onChange={setTab} showSettings={showSettings} onCloseSettings={closeSettings} trashCount={trashItems.length} />
        {tab === 'videos' ? (
          <>
            <TopBar nav={nav} />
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
        ) : tab === 'trash' ? (
          <TrashPage />
        ) : (
          <SettingsPanel />
        )}
      </main>
      <ConvertQueueIndicator />
      <ToastContainer />
    </div>
  )
}

function PlayerPage() {
  return (
    <>
      <VideoPlayerPage />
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
