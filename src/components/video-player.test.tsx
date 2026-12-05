import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { VideoFile } from '@/lib/types'
import { VideoPlayerPage } from './video-player'

const mocks = vi.hoisted(() => ({
  saveProgress: vi.fn(),
  play: vi.fn().mockResolvedValue(undefined),
  registryHas: vi.fn(),
  loadOfflinePlaybackUrl: vi.fn(),
  loadOfflineMeta: vi.fn(),
  recordDeviceDownload: vi.fn(),
  offlineSupported: true,
}))

vi.mock('@/lib/offline', () => ({
  loadOfflinePlaybackUrl: (...args: unknown[]) => mocks.loadOfflinePlaybackUrl(...args),
  loadOfflineMeta: (...args: unknown[]) => mocks.loadOfflineMeta(...args),
  registryHas: (...args: unknown[]) => mocks.registryHas(...args),
  detectOfflinePlaybackSupport: () => ({ supported: mocks.offlineSupported }),
}))
vi.mock('@/lib/device-downloads', () => ({
  recordDeviceDownload: (...args: unknown[]) => mocks.recordDeviceDownload(...args),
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
  // without breaking this smoke test. The tracks are the exception: the
  // page renders their arrays, so a re-render after they load needs the real
  // shape rather than the bare {} every other call answers with.
  api: new Proxy({}, {
    get: (_target, name) => name === 'getPlaybackTracks'
      ? vi.fn().mockResolvedValue({ subtitles: [], audio: [] })
      : vi.fn().mockResolvedValue({}),
  }),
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
    mocks.offlineSupported = true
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

  // The header has two ways to take a file: the in-app copy ("Save an offline
  // copy", where the engine can play one) and the plain download, which every
  // engine has. The download is named for what it does and promises nothing
  // about playing offline.
  it('offers "Download to device" as a plain file and notes the download', async () => {
    render(<VideoPlayerPage />)
    const link = screen.getByRole('link', { name: 'Download to device' })
    expect(link).toHaveAttribute('download', 'Sunrise.mp4')
    expect(link).toHaveAttribute('href', '/video-stream/v1')
    expect(link).not.toHaveAttribute('title', /offline/i)
    // Next to "Save an offline copy" it is the secondary of the two.
    expect(link.className).toContain('text-muted-foreground')

    // jsdom has no navigation; stopping the default action keeps its console
    // quiet while the click still reaches the page's own handler.
    link.addEventListener('click', event => event.preventDefault())
    await userEvent.click(link)
    expect(mocks.recordDeviceDownload).toHaveBeenCalledWith(video)
  })

  it('makes the plain download the primary control where in-app copies are not offered', () => {
    mocks.offlineSupported = false
    render(<VideoPlayerPage />)
    const link = screen.getByRole('link', { name: 'Download to device' })
    expect(link.className).toContain('text-foreground')
    expect(link.className).not.toContain('text-muted-foreground')
  })
})

