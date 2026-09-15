import { useEffect, useState } from 'react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { AppProvider, useApp } from '@/lib/store'
import { Sidebar, TopBar, MainTabs } from '@/components/layout'
import { VideoGrid } from '@/components/video-grid'
import { PeoplePage } from '@/components/people-page'
import { VideoPlayerPage } from '@/components/video-player'
import { SettingsModal } from '@/components/settings-modal'
import { ToastContainer } from '@/components/ui/toast'
import { setDimensionFlushCallback, setFaceContext } from '@/lib/thumbnail'

function MainPage() {
  const { showSettings, batchUpdateMeta, faceProcessedIds, refreshFaces, setFilter } = useApp()
  const [tab, setTab] = useState<'videos' | 'people'>('videos')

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

  return (
    <div className="flex h-screen overflow-hidden bg-background">
      <Sidebar />
      <main className="flex flex-1 min-h-0 min-w-0 flex-col">
        <MainTabs tab={tab} onChange={setTab} />
        {tab === 'videos' ? (
          <>
            <TopBar />
            <VideoGrid />
          </>
        ) : (
          <PeoplePage
            onSelectCluster={id => {
              setFilter('faceClusterId', id)
              setTab('videos')
            }}
          />
        )}
      </main>
      {showSettings && <SettingsModal />}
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
