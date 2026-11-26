import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { VideoFile } from '@/lib/types'
import { VideoPlayerPage } from './video-player'

const mocks = vi.hoisted(() => ({
  saveProgress: vi.fn(),
  play: vi.fn().mockResolvedValue(undefined),
  registryHas: vi.fn(),
  loadOfflinePlaybackUrl: vi.fn(),
  loadOfflineMeta: vi.fn(),
}))

vi.mock('@/lib/offline', () => ({
  loadOfflinePlaybackUrl: (...args: unknown[]) => mocks.loadOfflinePlaybackUrl(...args),
  loadOfflineMeta: (...args: unknown[]) => mocks.loadOfflineMeta(...args),
  registryHas: (...args: unknown[]) => mocks.registryHas(...args),
}))

const video = {
  id: 'v1',
  name: 'Sunrise.mp4',
  path: 'C:\\Media\\Sunrise.mp4',
  size: 1024,
  folder: 'C:\\Media',
  duration: 40,
  meta: { height: 720, width: 1280, rating: 4, cover: undefined },
  watch: { position: 0, watched: false },
} as unknown as VideoFile

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useParams: () => ({ id: 'v1' }),
  useNavigate: () => vi.fn(),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    videos: [video],
    filteredVideos: [video],
    loading: false,
    saveProgress: mocks.saveProgress,
    collections: [],
    seriesGroups: [],
    faceClusters: [],
  }),
}))

vi.mock('@/lib/api', () => ({
  // The page probes several endpoints on mount; any of them may be added
  // without breaking this smoke test.
  api: new Proxy({}, { get: () => vi.fn().mockResolvedValue({}) }),
  ApiError: class extends Error {},
  getSubtitleUrl: () => '/subtitle.vtt',
  getVideoStreamUrl: () => '/video-stream/v1',
  getHlsManifestUrl: () => '/video-stream/v1/hls/master.m3u8',
  isLocalClient: true,
  canManage: () => true,
}))

vi.mock('@/lib/remux-progress', () => ({ subscribeRemuxProgress: () => () => {} }))

vi.mock('./player/use-hls', () => ({
  useHlsPlayback: () => ({
    hlsMode: false,
    hlsStatus: null,
    lastError: null,
    quality: 720,
    auto: true,
    levels: [],
    activeTier: null,
    audio: 0,
    nativeHls: false,
    start: vi.fn(),
    stop: vi.fn(),
    setQuality: vi.fn(),
    setAudio: vi.fn(),
  }),
}))
vi.mock('./player/use-media-session', () => ({ useMediaSession: () => {} }))
vi.mock('./player/use-chromecast', () => ({
  useChromecast: () => ({
    available: false,
    connected: false,
    deviceName: null,
    requestConnect: vi.fn(),
    stop: vi.fn(),
  }),
}))
vi.mock('./player/use-timeline-preview', () => ({
  useTimelinePreview: () => ({
    chapterTimes: [],
    hoverPreview: null,
    hoverShot: null,
    handleTimelineHover: vi.fn(),
    clearHoverPreview: vi.fn(),
  }),
}))
vi.mock('./player/use-playback-shortcuts', () => ({ usePlaybackShortcuts: () => {} }))
vi.mock('./player/overlays', () => ({
  ResumeOverlay: () => null,
  RemuxOverlay: () => null,
  DecodeFailedPanel: () => null,
  UpNextOverlay: () => null,
  RecommendationsOverlay: () => null,
  pickRecommendations: () => [],
}))
vi.mock('./player/player-header', () => ({ PlayerHeader: () => <header>player-header</header> }))
vi.mock('./player/playlist-sidebar', () => ({
  PlaylistSidebar: () => null,
  PlaylistStrip: () => null,
}))
vi.mock('./player/meta-editor', () => ({ MetaEditor: () => null }))
vi.mock('./player/offline-button', () => ({ OfflineSaveButton: () => <button>Save an offline copy</button> }))
vi.mock('./player/share-dialog', () => ({ ShareButton: () => <button>Share</button> }))
vi.mock('./ui/toast', () => ({ toast: vi.fn() }))

describe('VideoPlayerPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // jsdom does not implement media playback.
    Object.defineProperty(window.HTMLMediaElement.prototype, 'play', {
      configurable: true,
      value: mocks.play,
    })
    Object.defineProperty(window.HTMLMediaElement.prototype, 'pause', {
      configurable: true,
      value: vi.fn(),
    })
  })

  it('renders the player shell for a known video', () => {
    render(<VideoPlayerPage />)
    expect(screen.getByText('player-header')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument()
    expect(document.querySelector('video')).not.toBeNull()
    expect(screen.getByText('Save an offline copy')).toBeInTheDocument()
  })
})

