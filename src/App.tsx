import { useEffect } from 'react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { AppProvider } from '@/lib/store'
import { Sidebar, TopBar } from '@/components/layout'
import { VideoGrid } from '@/components/video-grid'
import { VideoPlayerPage } from '@/components/video-player'
import { SettingsModal } from '@/components/settings-modal'
import { ToastContainer } from '@/components/ui/toast'
import { useApp } from '@/lib/store'
import { setDimensionFlushCallback } from '@/lib/thumbnail'

function MainPage() {
  const { showSettings, batchUpdateMeta } = useApp()

  // Set up auto-flush for detected video dimensions
  useEffect(() => {
    setDimensionFlushCallback((updates) => {
      if (Object.keys(updates).length > 0) {
        batchUpdateMeta(updates).catch(() => {})
      }
    })
  }, [batchUpdateMeta])

  return (
    <div className="flex h-screen overflow-hidden bg-background">
      <Sidebar />
      <main className="flex flex-1 flex-col min-w-0">
        <TopBar />
        <VideoGrid />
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
