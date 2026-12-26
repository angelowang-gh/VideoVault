import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PlaybackTracks, VideoFile } from '@/lib/types'
import { PLAYBACK_RATE_STORAGE_KEY } from './player/controls'
import { VideoPlayerPage } from './video-player'

// The player page is a wiring layer: every playback capability lives in a hook
// under ./player. This suite stubs those hooks and the menu components so it can
// pin the page's own decisions — deep-link resolution, progress reporting, the
// decode-failure ladder, offline switch-over and the context/playlist plumbing.
const mocks = vi.hoisted(() => {
  class FakeApiError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
      super(message)
      this.name = 'ApiError'
    }
  }
  const state: Record<string, any> = {
    id: 'v1',
    params: new URLSearchParams(),
    app: {
      videos: [] as unknown[],
      filteredVideos: [] as unknown[],
      loading: false,
      saveProgress: vi.fn(),
      collections: [] as unknown[],
      seriesGroups: [] as unknown[],
      faceClusters: [] as unknown[],
    },
    hls: {
      hlsMode: false,
      hlsStatus: null as { running?: boolean; percent: number; speed: number | null; done?: boolean } | null,
      lastError: null as string | null,
      quality: 720,
      auto: true,
      levels: [] as unknown[],
      activeTier: null as number | null,
      audio: 0,
      nativeHls: false,
      start: vi.fn(),
      stop: vi.fn(),
      setQuality: vi.fn(),
      setAudio: vi.fn(),
    },
    cast: { available: false, connected: false, deviceName: null, requestConnect: vi.fn(), stop: vi.fn() },
    pip: { pipActive: false, pipSupported: false, togglePip: vi.fn() },
    recommend: {
      recommendList: [] as unknown[],
      setRecommendList: vi.fn(),
      showRecommend: false,
      setShowRecommend: vi.fn(),
      showRecommendRef: { current: false },
      refreshRecommendationsRef: { current: vi.fn() },
    },
    upnext: {
      upNext: null as unknown,
      setUpNext: vi.fn(),
      countdown: 0,
      cancelUpNext: vi.fn(),
      cancelUpNextRef: { current: vi.fn() },
      upNextRef: { current: null },
      playUpNextNow: vi.fn(),
      playUpNextNowRef: { current: vi.fn() },
    },
    resume: {
      resumeInfo: null as { position: number } | null,
      resumePendingRef: { current: false },
      resumePlayback: vi.fn(),
      startFromBeginning: vi.fn(),
      offerResume: vi.fn(),
    },
    timeline: {
      chapterTimes: [] as number[],
      hoverPreview: null,
      hoverShot: null,
      handleTimelineHover: vi.fn(),
      clearHoverPreview: vi.fn(),
    },
    prefs: {
      offset: 0, size: 100, backgroundOn: false, defaultLanguage: null as string | null,
      nudgeOffset: vi.fn(), setOffset: vi.fn(), setSetSize: vi.fn(), setSize: vi.fn(),
      setBackgroundOn: vi.fn(), setDefaultLanguage: vi.fn(),
    },
    nav: vi.fn(),
    mediaSession: vi.fn(),
    shortcuts: vi.fn(),
    getVideo: vi.fn(),
    getVideos: vi.fn(),
    getVideosByIds: vi.fn(),
    getPlaybackTracks: vi.fn(),
    getConvertSettings: vi.fn(),
    prewarmHls: vi.fn(),
    revealVideoFile: vi.fn(),
    uploadSubtitle: vi.fn(),
    searchOnlineSubtitles: vi.fn(),
    downloadOnlineSubtitle: vi.fn(),
    saveProgressKeepalive: vi.fn(),
  getCastProgress: vi.fn(),
    toast: vi.fn(),
    registryHas: vi.fn(),
    loadOfflinePlaybackUrl: vi.fn(),
    loadOfflineMeta: vi.fn(),
    remuxSubscribe: vi.fn(),
    online: { value: true },
    local: { value: true },
    manage: { value: true },
  }
  return { state, FakeApiError, ...state }
})

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>()
  return {
    ...actual,
    useParams: () => ({ id: mocks.state.id }),
    useNavigate: () => mocks.state.nav,
    useSearchParams: () => [mocks.state.params, vi.fn()],
  }
})
vi.mock('@/lib/store', () => ({ useApp: () => mocks.state.app }))
vi.mock('@/lib/api', () => ({
  api: {
    getVideo: (...args: unknown[]) => mocks.state.getVideo(...args),
    getVideos: (...args: unknown[]) => mocks.state.getVideos(...args),
    getVideosByIds: (...args: unknown[]) => mocks.state.getVideosByIds(...args),
    getPlaybackTracks: (...args: unknown[]) => mocks.state.getPlaybackTracks(...args),
    getConvertSettings: (...args: unknown[]) => mocks.state.getConvertSettings(...args),
    prewarmHls: (...args: unknown[]) => mocks.state.prewarmHls(...args),
    revealVideoFile: (...args: unknown[]) => mocks.state.revealVideoFile(...args),
    uploadSubtitle: (...args: unknown[]) => mocks.state.uploadSubtitle(...args),
    searchOnlineSubtitles: (...args: unknown[]) => mocks.state.searchOnlineSubtitles(...args),
    downloadOnlineSubtitle: (...args: unknown[]) => mocks.state.downloadOnlineSubtitle(...args),
    saveProgressKeepalive: (...args: unknown[]) => mocks.state.saveProgressKeepalive(...args),
    getCastProgress: (...args: unknown[]) => mocks.state.getCastProgress(...args),
  },
  ApiError: mocks.FakeApiError,
  getSubtitleUrl: (videoId: string, trackId: string) => `/subtitle/${videoId}/${trackId}.vtt`,
  getVideoStreamUrl: (videoId: string) => `/video-stream/${videoId}`,
  get isLocalClient() { return mocks.state.local.value },
  canManage: () => mocks.state.manage.value,
}))
vi.mock('@/lib/offline', () => ({
  registryHas: (...args: unknown[]) => mocks.state.registryHas(...args),
  loadOfflinePlaybackUrl: (...args: unknown[]) => mocks.state.loadOfflinePlaybackUrl(...args),
  loadOfflineMeta: (...args: unknown[]) => mocks.state.loadOfflineMeta(...args),
  detectOfflinePlaybackSupport: () => ({ supported: true }),
}))
vi.mock('@/lib/remux-progress', () => ({
  subscribeRemuxProgress: (...args: unknown[]) => mocks.state.remuxSubscribe(...args),
}))
vi.mock('@/lib/cast-source', () => ({ castSource: (video: VideoFile) => ({ contentUrl: `/cast/${video.id}` }) }))
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => mocks.state.toast(...args) }))
vi.mock('./player/use-media-session', () => ({
  useMediaSession: (...args: unknown[]) => mocks.state.mediaSession(...args),
}))
vi.mock('./player/use-playback-shortcuts', () => ({
  usePlaybackShortcuts: (...args: unknown[]) => {
    mocks.state.shortcutArgs = args[0]
    mocks.state.shortcuts(...args)
  },
}))
vi.mock('./player/use-hls', () => ({ useHlsPlayback: () => mocks.state.hls }))
vi.mock('./player/use-chromecast', () => ({
  useChromecast: (...args: unknown[]) => { mocks.state.castArgs = args; return mocks.state.cast },
}))
vi.mock('./player/use-timeline-preview', () => ({ useTimelinePreview: (...args: unknown[]) => { mocks.state.timelineArgs = args; return mocks.state.timeline } }))
vi.mock('./player/use-pip', () => ({ usePip: () => mocks.state.pip }))
vi.mock('./player/use-recommendations', () => ({ useRecommendations: () => mocks.state.recommend }))
vi.mock('./player/use-upnext', () => ({
  useUpNext: (config: unknown) => { mocks.state.upnextConfig = config; return mocks.state.upnext },
}))
vi.mock('./player/use-resume', () => ({ useResume: () => mocks.state.resume }))
vi.mock('./player/use-subtitle-settings', () => ({
  useSubtitleSettings: () => mocks.state.prefs,
  useSubtitlePreferenceEffects: () => {},
  pickDefaultTrack: (tracks: Array<{ id: string; language?: string }>, language: string | null) =>
    tracks.find(track => track.language === (language ?? 'zh'))?.id ?? tracks[0]?.id ?? null,
}))
vi.mock('./player/controls', () => ({
  RATIO_VALUES: { auto: 16 / 9, '16:9': 16 / 9, '4:3': 4 / 3 },
  SPEED_OPTIONS: [0.5, 0.75, 1, 1.25, 1.5, 2],
  PLAYBACK_RATE_STORAGE_KEY: 'vv-playback-rate',
  RatioMenu: ({ fitMode, aspectRatio, onFitMode, onAspectRatio }: any) => (
    <div data-testid="ratio">{`${fitMode}/${aspectRatio}`}
      <button onClick={() => onFitMode('cover')}>fit-cover</button>
      <button onClick={() => onFitMode('fill')}>fit-fill</button>
      <button onClick={() => onAspectRatio('4:3')}>ratio-43</button>
    </div>
  ),
  SpeedMenu: ({ rate, onRate }: any) => (
    <div data-testid="speed">{rate}<button onClick={() => onRate(1.5)}>speed-15</button></div>
  ),
  QualityMenu: ({ value, onPick, software, activeTier, tiers }: any) => (
    <div data-testid="quality">{`${value}/${software ? 'software' : 'hardware'}/${activeTier ?? 'none'}/${tiers.length}`}
      <button onClick={() => onPick('source')}>q-source</button>
      <button onClick={() => onPick(720)}>q-720</button>
    </div>
  ),
  ChapterMenu: ({ times, onSeek }: any) => (
    <div data-testid="chapters">{times.join(',')}<button onClick={() => onSeek(30)}>seek-30</button></div>
  ),
  SubtitleMenu: (props: any) => (
    <div
      data-testid="subtitles"
      data-value={props.value ?? 'none'}
      data-canupload={String(props.canUpload)}
      data-offline={String(!props.online)}
      data-error={props.online?.error ?? ''}
      data-results={props.online?.results === null ? 'none' : String(props.online?.results?.length ?? 'n/a')}
      data-searching={String(props.online?.searching ?? false)}
      data-downloading={String(props.online?.downloadingFileId ?? 'none')}
      data-default-language={props.defaultLanguage ?? 'none'}
    >
      <button onClick={() => props.onPick('t1')}>pick-t1</button>
      <button onClick={() => props.onPick(null)}>pick-none</button>
      <button onClick={() => props.onUpload()}>sub-upload</button>
      <button onClick={() => props.online?.onSearch()}>sub-search</button>
      <button onClick={() => props.online?.onDownload(props.online?.results?.[0])}>sub-download</button>
      <button onClick={() => props.onNudgeOffset(0.1)}>sub-nudge</button>
      <button onClick={() => props.onResetOffset()}>sub-reset</button>
      <button onClick={() => props.onToggleBackground()}>sub-background</button>
      <button onClick={() => props.onRememberLanguage('en')}>sub-language</button>
    </div>
  ),
  AudioMenu: ({ tracks, value, onPick, disabled, disabledReason }: any) => (
    <div data-testid="audio" data-disabled={String(disabled)} data-reason={disabledReason ?? ''}>
      {`${tracks.length}/${value}`}
      <button onClick={() => onPick(1, 'en')}>audio-en</button>
    </div>
  ),
}))
vi.mock('./player/overlays', () => ({
  ResumeOverlay: ({ resumeInfo, onResume, onStartOver }: any) => (
    <div data-testid="resume">{`resume:${resumeInfo.position}`}
      <button onClick={onResume}>resume</button>
      <button onClick={onStartOver}>start-over</button>
    </div>
  ),
  RemuxOverlay: ({ remuxStatus }: any) => (
    <div data-testid="remux">{remuxStatus ? `${remuxStatus.percent}%` : 'starting'}</div>
  ),
  DecodeFailedPanel: ({ codec, transcodeError, onTranscode, onRetry, onReveal }: any) => (
    <div data-testid="decode-failed" data-codec={codec ?? 'none'} data-error={transcodeError ?? ''}>
      <button onClick={onTranscode}>transcode</button>
      <button onClick={onRetry}>decode-retry</button>
      <button onClick={onReveal}>decode-reveal</button>
    </div>
  ),
  UpNextOverlay: ({ upNext, countdown, isCollection, onCancel, onPlayNow }: any) => (
    <div data-testid="upnext" data-collection={String(isCollection)}>{`${upNext.id}:${countdown}`}
      <button onClick={onCancel}>upnext-cancel</button>
      <button onClick={onPlayNow}>upnext-play</button>
    </div>
  ),
  RecommendationsOverlay: ({ videos, onClose, onShuffle, onPlay }: any) => (
    <div data-testid="recommend">{videos.length}
      <button onClick={onClose}>rec-close</button>
      <button onClick={onShuffle}>rec-shuffle</button>
      <button onClick={() => onPlay(videos[0])}>rec-play</button>
    </div>
  ),
}))
vi.mock('./player/player-header', () => ({
  PlayerHeader: ({ video, contextName, collectionId }: any) => (
    <header data-testid="header">{`${video.name}/${contextName ?? '-'}/${collectionId ?? '-'}`}</header>
  ),
}))
vi.mock('./player/playlist-sidebar', () => ({
  PlaylistSidebar: ({ playlist, activeId, contextName, onSelect }: any) => (
    <aside data-testid="sidebar">{`${activeId}/${contextName ?? '-'}/${playlist.map((v: VideoFile) => v.id).join(',')}`}
      <button onClick={() => onSelect(playlist[0].id)}>side-select</button>
    </aside>
  ),
  PlaylistStrip: ({ playlist, onSelect }: any) => (
    <div data-testid="strip">{playlist.length}<button onClick={() => onSelect(playlist[0].id)}>strip-select</button></div>
  ),
}))
vi.mock('./player/meta-editor', () => ({
  MetaEditor: ({ video, onUnwatch }: any) => (
    <div data-testid="meta">{video.id}<button onClick={onUnwatch}>meta-unwatch</button></div>
  ),
}))
vi.mock('./player/offline-button', () => ({ OfflineSaveButton: () => <button>offline-copy</button> }))
vi.mock('./player/share-dialog', () => ({ ShareButton: () => <button>share</button> }))

function video(overrides: Partial<VideoFile> = {}): VideoFile {
  return {
    id: 'v1',
    name: 'Sunrise.mp4',
    path: 'C:\\Media\\Sunrise.mp4',
    size: 1024,
    folder: 'C:\\Media',
    duration: 40,
    meta: { height: 720, width: 1280, rating: 4, cover: undefined },
    watch: { position: 0, watched: false },
    ...overrides,
  } as unknown as VideoFile
}

function tracks(): PlaybackTracks {
  return {
    subtitles: [
      { id: 't1', label: 'English', language: 'en', source: 'sidecar' },
      { id: 't2', label: '中文', language: 'zh', source: 'embedded' },
    ],
    audio: [
      { id: 'a1', label: 'English 5.1', language: 'en', index: 0 },
      { id: 'a2', label: 'Japanese', language: 'ja', index: 1 },
    ],
  } as unknown as PlaybackTracks
}

function player(overrides: Partial<VideoFile> = {}) {
  const v = video(overrides)
  mocks.state.app.videos = [v]
  mocks.state.app.filteredVideos = [v]
  return v
}

function media(): HTMLVideoElement {
  return document.querySelector('video') as HTMLVideoElement
}

function setMedia(videoEl: HTMLVideoElement, values: { duration?: number; currentTime?: number; paused?: boolean }) {
  if (values.duration !== undefined) {
    Object.defineProperty(videoEl, 'duration', { configurable: true, value: values.duration })
  }
  if (values.currentTime !== undefined) {
    Object.defineProperty(videoEl, 'currentTime', { configurable: true, writable: true, value: values.currentTime })
  }
  if (values.paused !== undefined) {
    Object.defineProperty(videoEl, 'paused', { configurable: true, value: values.paused })
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  mocks.state.id = 'v1'
  mocks.state.params = new URLSearchParams()
  mocks.state.app.videos = []
  mocks.state.app.filteredVideos = []
  mocks.state.app.loading = false
  mocks.state.app.collections = []
  mocks.state.app.seriesGroups = []
  mocks.state.online.value = true
  mocks.state.local.value = true
  mocks.state.manage.value = true
  mocks.state.hls = {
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
  }
  mocks.state.cast = { available: false, connected: false, deviceName: null, requestConnect: vi.fn(), stop: vi.fn() }
  mocks.state.pip = { pipActive: false, pipSupported: false, togglePip: vi.fn() }
  mocks.state.recommend = {
    recommendList: [],
    setRecommendList: vi.fn(),
    showRecommend: false,
    setShowRecommend: vi.fn(),
    showRecommendRef: { current: false },
    refreshRecommendationsRef: { current: vi.fn() },
  }
  mocks.state.upnext = {
    upNext: null,
    setUpNext: vi.fn(),
    countdown: 0,
    cancelUpNext: vi.fn(),
    cancelUpNextRef: { current: vi.fn() },
    upNextRef: { current: null },
    playUpNextNow: vi.fn(),
    playUpNextNowRef: { current: vi.fn() },
  }
  mocks.state.resume = { resumeInfo: null, resumePendingRef: { current: false }, resumePlayback: vi.fn(), startFromBeginning: vi.fn(), offerResume: vi.fn() }
  mocks.state.app.memberRevision = 0
  mocks.state.timeline = { chapterTimes: [], seekToTime: vi.fn(), jumpChapter: vi.fn(), hoverPreview: null, hoverShot: null, handleTimelineHover: vi.fn(), clearHoverPreview: vi.fn() }
  mocks.state.app.saveProgress.mockResolvedValue(undefined)
  mocks.state.getVideo.mockResolvedValue(null)
mocks.state.getCastProgress.mockResolvedValue({ enabled: true })
  mocks.state.registryHas.mockReturnValue(false)
  mocks.state.loadOfflinePlaybackUrl.mockResolvedValue(null)
  mocks.state.loadOfflineMeta.mockResolvedValue(null)
  mocks.state.getPlaybackTracks.mockResolvedValue(tracks())
  mocks.state.getConvertSettings.mockResolvedValue({ encoder: 'libx264', encoders: [] })
  mocks.state.prewarmHls.mockResolvedValue({ started: false })
  mocks.state.revealVideoFile.mockResolvedValue(undefined)
  mocks.state.getVideosByIds.mockResolvedValue([])
  mocks.state.getVideos.mockResolvedValue({ videos: [], nextCursor: null })
  mocks.state.remuxSubscribe.mockReturnValue(() => {})
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  Object.defineProperty(window.HTMLMediaElement.prototype, 'play', { configurable: true, value: vi.fn().mockResolvedValue(undefined) })
  Object.defineProperty(window.HTMLMediaElement.prototype, 'pause', { configurable: true, value: vi.fn() })
  Object.defineProperty(window.HTMLTrackElement.prototype, 'track', {
    configurable: true,
    get(this: HTMLTrackElement & { __track?: { mode: string } }) { return (this.__track ??= { mode: 'disabled' }) },
  })
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:object-url'), revokeObjectURL: vi.fn() })
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      disconnect() {}
    },
  })
})

describe('deep-link resolution', () => {
  it('shows the loading shell while the store is still loading', () => {
    mocks.state.app.loading = true
    render(<VideoPlayerPage />)
    expect(screen.getByText('Loading...')).toBeInTheDocument()
    expect(screen.queryByRole('video')).not.toBeInTheDocument()
  })

  it('fetches a video the paginated store has not loaded', async () => {
    mocks.state.getVideo.mockResolvedValue(video())
    render(<VideoPlayerPage />)
    expect(screen.getByText('Loading...')).toBeInTheDocument()

    expect(await screen.findByTestId('header')).toHaveTextContent('Sunrise.mp4')
    expect(mocks.state.getVideo).toHaveBeenCalledWith('v1')
  })

  it('separates a deleted video from a transient fetch failure', async () => {
    mocks.state.getVideo.mockRejectedValue(new mocks.FakeApiError('gone', 404))
    render(<VideoPlayerPage />)
    expect(await screen.findByText('Video not found')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.state.nav).toHaveBeenCalledWith('/')
  })

  it('keeps the failure message and retries the fetch instead of giving up', async () => {
    mocks.state.getVideo.mockRejectedValueOnce(new Error('server unreachable')).mockResolvedValue(video())
    render(<VideoPlayerPage />)

    expect(await screen.findByText('Could not load this video')).toBeInTheDocument()
    expect(screen.getByText('server unreachable')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('header')).toHaveTextContent('Sunrise.mp4')
    expect(mocks.state.getVideo).toHaveBeenCalledTimes(2)
  })

  it('does not fetch when the store already has the record', () => {
    player()
    render(<VideoPlayerPage />)
    expect(mocks.state.getVideo).not.toHaveBeenCalled()
    expect(screen.getByTestId('header')).toHaveTextContent('Sunrise.mp4')
  })
})

describe('progress reporting', () => {
  it('reports the position on pause with a monotonically increasing sequence', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 42 })

    act(() => { el.dispatchEvent(new Event('pause')) })
    await waitFor(() => expect(mocks.state.app.saveProgress).toHaveBeenCalledTimes(1))
    const [id, position, duration, meta] = mocks.state.app.saveProgress.mock.calls[0]
    expect(id).toBe('v1')
    expect(position).toBe(42)
    expect(duration).toBe(100)
    expect(meta.session).toBeTruthy()
    expect(meta.seq).toBe(1)

    setMedia(el, { currentTime: 55 })
    act(() => { el.dispatchEvent(new Event('pause')) })
    await waitFor(() => expect(mocks.state.app.saveProgress).toHaveBeenCalledTimes(2))
    expect(mocks.state.app.saveProgress.mock.calls[1][3].seq).toBe(2)
    expect(mocks.state.app.saveProgress.mock.calls[1][1]).toBe(55)
  })

  it('never overwrites the stored position while a resume prompt is pending', async () => {
    player()
    mocks.state.resume.resumePendingRef = { current: true }
    mocks.state.resume.resumeInfo = { position: 30 }
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 42 })

    act(() => { el.dispatchEvent(new Event('pause')) })
    expect(mocks.state.app.saveProgress).not.toHaveBeenCalled()
    expect(screen.getByTestId('resume')).toHaveTextContent('resume:30')
  })

  it('hands the receiver position to the same progress API with the player session', () => {
    player()
    render(<VideoPlayerPage />)
    const progress = (mocks.state.castArgs as unknown as [unknown, unknown, { enabled: boolean; session: string; nextSeq: () => number; report: (r: { videoId: string; position: number; duration: number; seq: number }) => void }])[2]
    expect(progress.enabled).toBe(true)
    expect(progress.session).toBeTruthy()

    progress.report({ videoId: 'v1', position: 42, duration: 100, seq: progress.nextSeq() })
    expect(mocks.state.app.saveProgress).toHaveBeenCalledTimes(1)
    const [id, position, duration, meta] = mocks.state.app.saveProgress.mock.calls[0]
    expect(id).toBe('v1')
    expect(position).toBe(42)
    expect(duration).toBe(100)
    // One session and one sequence for the local saver and the cast reporter
    // alike: the server's late-report guard then sees a single clock.
    expect(meta.session).toBe(progress.session)
    expect(meta.seq).toBe(1)
  })

  it('drops a cast report while the resume prompt is pending', () => {
    player()
    mocks.state.resume.resumePendingRef = { current: true }
    render(<VideoPlayerPage />)
    const progress = (mocks.state.castArgs as unknown as [unknown, unknown, { report: (r: { videoId: string; position: number; duration: number; seq: number }) => void; nextSeq: () => number }])[2]

    progress.report({ videoId: 'v1', position: 5, duration: 100, seq: progress.nextSeq() })
    expect(mocks.state.app.saveProgress).not.toHaveBeenCalled()
  })

  it('resolves a pending resume prompt when a cast session starts', () => {
    player()
    mocks.state.resume.resumePendingRef = { current: true }
    mocks.state.cast.connected = false
    const view = render(<VideoPlayerPage />)
    expect(mocks.state.resume.startFromBeginning).not.toHaveBeenCalled()

    // The receiver always begins at 0; the prompt describes a choice the
    // viewer no longer has once the TV is playing.
    mocks.state.cast.connected = true
    view.rerender(<VideoPlayerPage />)
    expect(mocks.state.resume.startFromBeginning).toHaveBeenCalledTimes(1)
  })

  it('reads the cast progress switch before reporting', async () => {
    player()
    mocks.state.getCastProgress.mockResolvedValue({ enabled: false })
    render(<VideoPlayerPage />)
    await waitFor(() => {
      const progress = (mocks.state.castArgs as unknown as [unknown, unknown, { enabled: boolean }])[2]
      expect(progress.enabled).toBe(false)
    })
  })

  it('ignores a position at zero', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 0 })

    act(() => { el.dispatchEvent(new Event('pause')) })
    expect(mocks.state.app.saveProgress).not.toHaveBeenCalled()
  })

  it('uses the keepalive channel on pagehide', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 42 })

    act(() => { window.dispatchEvent(new Event('pagehide')) })
    expect(mocks.state.saveProgressKeepalive).toHaveBeenCalledWith('v1', 42, 100, expect.objectContaining({ session: expect.any(String) }))
  })

  it('records a finished watch as fully watched and then offers picks', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 100 })

    act(() => { el.dispatchEvent(new Event('ended')) })
    await waitFor(() => expect(mocks.state.app.saveProgress).toHaveBeenCalledWith('v1', 100, 100))
    expect(mocks.state.recommend.refreshRecommendationsRef.current).toHaveBeenCalled()
    expect(mocks.state.recommend.setShowRecommend).toHaveBeenCalledWith(true)
  })
})

describe('member switch under an open video', () => {
  it('re-ranks the picks and asks the server for the new member’s record', async () => {
    const current = player()
    // The previous member had not started the clip; the new one left it a minute in.
    mocks.state.getVideo.mockResolvedValue({ ...current, watch: { position: 60, duration: 40, watched: false, lastPlayedAt: 1 } })
    const view = render(<VideoPlayerPage />)
    await screen.findByTestId('header')
    expect(mocks.state.resume.offerResume).not.toHaveBeenCalled()

    // The store bumps the revision once it holds the new member's rows.
    mocks.state.app.memberRevision = 1
    view.rerender(<VideoPlayerPage />)

    await waitFor(() => expect(mocks.state.resume.offerResume).toHaveBeenCalledTimes(1))
    expect(mocks.state.resume.offerResume).toHaveBeenCalledWith({ position: 60, duration: 40, watched: false, lastPlayedAt: 1 })
    expect(mocks.state.getVideo).toHaveBeenCalledWith('v1')
    expect(mocks.state.recommend.refreshRecommendationsRef.current).toHaveBeenCalledWith(current)
  })

  it('ignores a record that arrives after the video changed', async () => {
    player()
    let resolve!: (value: VideoFile) => void
    mocks.state.getVideo.mockReturnValue(new Promise<VideoFile>(done => { resolve = done }))
    const view = render(<VideoPlayerPage />)
    await screen.findByTestId('header')
    mocks.state.app.memberRevision = 1
    view.rerender(<VideoPlayerPage />)

    // The viewer opened another video before the answer came back.
    const next = video({ id: 'v2', name: 'Harbor.mp4' })
    mocks.state.app.videos = [next]
    mocks.state.app.filteredVideos = [next]
    mocks.state.id = 'v2'
    view.rerender(<VideoPlayerPage />)
    resolve(video({ watch: { position: 60, duration: 40, watched: false, lastPlayedAt: 1 } }))
    await act(async () => { await Promise.resolve() })

    expect(mocks.state.resume.offerResume).not.toHaveBeenCalled()
  })
})

describe('decode failure ladder', () => {
  it('retries through the server remux before declaring a decode failure', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()

    act(() => { el.dispatchEvent(new Event('error')) })
    await waitFor(() => expect(media().getAttribute('src')).toBe('/video-stream/v1?remux=1'))
    expect(screen.getByTestId('remux')).toBeInTheDocument()
    expect(screen.queryByTestId('decode-failed')).not.toBeInTheDocument()
  })

  it('raises the fallback panel when the remuxed stream fails too', async () => {
    player()
    render(<VideoPlayerPage />)

    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(media().getAttribute('src')).toBe('/video-stream/v1?remux=1'))
    act(() => { media().dispatchEvent(new Event('error')) })

    await waitFor(() => expect(screen.getByTestId('decode-failed')).toBeInTheDocument())
    expect(screen.queryByTestId('remux')).not.toBeInTheDocument()
    // The remounted element must not start a remux that cannot succeed.
    act(() => { media().dispatchEvent(new Event('error')) })
    expect(mocks.state.hls.start).not.toHaveBeenCalled()
  })

  it('switches to a saved offline copy instead of the failure panel', async () => {
    player()
    mocks.state.registryHas.mockReturnValue(true)
    mocks.state.loadOfflinePlaybackUrl.mockResolvedValue('blob:offline-1')
    mocks.state.loadOfflineMeta.mockResolvedValue({ tracks: { subtitles: [], audio: [] }, trackTexts: {}, chapters: [] })
    render(<VideoPlayerPage />)

    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(media().getAttribute('src')).toBe('blob:offline-1'))
    // Offline playback hides the online-only menus.
    expect(screen.queryByTestId('quality')).not.toBeInTheDocument()
    expect(screen.queryByTestId('audio')).not.toBeInTheDocument()
  })

  it('falls through to the panel when the saved copy cannot be loaded', async () => {
    player()
    mocks.state.registryHas.mockReturnValue(true)
    mocks.state.loadOfflinePlaybackUrl.mockResolvedValue(null)
    render(<VideoPlayerPage />)

    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(screen.getByTestId('decode-failed')).toBeInTheDocument())
  })

  it('starts playback from an offline copy when the network is down', async () => {
    player()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    mocks.state.loadOfflinePlaybackUrl.mockResolvedValue('blob:offline-2')
    mocks.state.loadOfflineMeta.mockResolvedValue({
      tracks: { subtitles: [{ id: 't9', label: 'Cached', language: 'en', source: 'sidecar' }], audio: [] },
      trackTexts: { t9: 'WEBVTT\n' },
      chapters: [0, 10],
    })
    render(<VideoPlayerPage />)

    await waitFor(() => expect(media().getAttribute('src')).toBe('blob:offline-2'))
    // Cached subtitle text becomes its own blob URL asynchronously; wait for
    // that attachment rather than sampling <track> on the same tick as src.
    await waitFor(() => {
      expect(media().querySelector('track')?.getAttribute('src') ?? '').toMatch(/^blob:/)
    })
    const track = media().querySelector('track')!
    expect(track.getAttribute('src')?.startsWith('blob:')).toBe(true)
    // Cached chapter times replace the network lookup.
    expect(mocks.state.timelineArgs[2]).toEqual([0, 10])
    expect(screen.queryByTestId('quality')).not.toBeInTheDocument()
  })

  it('lets the failure panel start a live transcode from a clean state', async () => {
    player()
    render(<VideoPlayerPage />)
    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(media().getAttribute('src')).toBe('/video-stream/v1?remux=1'))
    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(screen.getByTestId('decode-failed')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: 'transcode' }))
    expect(mocks.state.hls.start).toHaveBeenCalled()
    expect(screen.queryByTestId('decode-failed')).not.toBeInTheDocument()
  })

  it('remounts the native element without the remux hint on a retry', async () => {
    player()
    render(<VideoPlayerPage />)
    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(media().getAttribute('src')).toBe('/video-stream/v1?remux=1'))
    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(screen.getByTestId('decode-failed')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: 'decode-retry' }))
    await waitFor(() => expect(media().getAttribute('src')).toBe('/video-stream/v1'))
    expect(screen.queryByTestId('decode-failed')).not.toBeInTheDocument()
  })
})

describe('surface gestures', () => {
  it('seeks forward and back on the outer thirds of a double tap', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 40 })
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 300, left: 0, top: 0, right: 300, bottom: 200, height: 200, x: 0, y: 0, toJSON: () => {} }),
    })

    // Two taps inside the 250ms window: the first arms the timer, the second
    // turns it into a seek (userEvent.dblClick fires its own extra pair).
    act(() => {
      fireEvent.click(el, { clientX: 250, clientY: 100 })
      fireEvent.click(el, { clientX: 250, clientY: 100 })
    })
    expect(el.currentTime).toBe(50)
    expect(screen.getByText('10s »')).toBeInTheDocument()

    setMedia(el, { currentTime: 40 })
    act(() => {
      fireEvent.click(el, { clientX: 50, clientY: 100 })
      fireEvent.click(el, { clientX: 50, clientY: 100 })
    })
    expect(el.currentTime).toBe(30)
    expect(screen.getByText('« 10s')).toBeInTheDocument()
  })

  it('toggles fullscreen on a double tap in the middle', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 40 })
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 300, left: 0, top: 0, right: 300, bottom: 200, height: 200, x: 0, y: 0, toJSON: () => {} }),
    })
    const requestFullscreen = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(document.querySelector('div.relative.flex-1')!, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreen,
    })

    act(() => {
      fireEvent.click(el, { clientX: 150, clientY: 100 })
      fireEvent.click(el, { clientX: 150, clientY: 100 })
    })
    expect(requestFullscreen).toHaveBeenCalled()
    expect(el.currentTime).toBe(40)
  })

  it('seeks by the swipe distance and keeps a vertical drag as scrolling', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 300, currentTime: 40 })
    const surface = el.parentElement!

    act(() => {
      fireEvent.touchStart(surface, { touches: [{ clientX: 200, clientY: 100 }] })
      fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 100, clientY: 100 }] })
    })
    // 100px left scales to a 25s jump, capped at 90s on very long swipes.
    expect(el.currentTime).toBe(65)
    expect(screen.getByText('10s »')).toBeInTheDocument()

    setMedia(el, { currentTime: 40 })
    act(() => {
      fireEvent.touchStart(surface, { touches: [{ clientX: 200, clientY: 100 }] })
      fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 190, clientY: -100 }] })
    })
    expect(el.currentTime).toBe(40)
  })
})

describe('subtitle wiring', () => {
  it('restores the subtitle the viewer chose last time', async () => {
    player()
    localStorage.setItem('videovault-subtitle:v1', 't1')
    render(<VideoPlayerPage />)

    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-value', 't1'))
    expect(media().querySelectorAll('track')).toHaveLength(2)
    expect(media().querySelector('track')?.getAttribute('src')).toBe('/subtitle/v1/t1.vtt')
  })

  it('forgets a remembered subtitle that no longer exists', async () => {
    player()
    localStorage.setItem('videovault-subtitle:v1', 't-gone')
    render(<VideoPlayerPage />)

    await waitFor(() => expect(localStorage.getItem('videovault-subtitle:v1')).toBeNull())
    // The preference chain then picks a track instead of leaving subtitles off.
    expect(screen.getByTestId('subtitles')).toHaveAttribute('data-value', 't2')
  })

  it('clears the remembered choice when subtitles are switched off', async () => {
    player()
    localStorage.setItem('videovault-subtitle:v1', 't1')
    render(<VideoPlayerPage />)
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-value', 't1'))

    await userEvent.click(screen.getByRole('button', { name: 'pick-none' }))
    expect(localStorage.getItem('videovault-subtitle:v1')).toBeNull()
  })

  it('uploads a sidecar subtitle and re-reads the track list', async () => {
    player()
    mocks.state.uploadSubtitle.mockResolvedValue({ filename: 'sub.srt' })
    const { container } = render(<VideoPlayerPage />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement

    await userEvent.click(screen.getByRole('button', { name: 'sub-upload' }))
    const file = new File(['WEBVTT\n'], 'sub.srt', { type: 'application/x-subrip' })
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } })
    })

    await waitFor(() => expect(mocks.state.uploadSubtitle).toHaveBeenCalledWith('v1', { filename: 'sub.srt', contentBase64: 'V0VCVlRUCg==' }))
    expect(mocks.state.toast).toHaveBeenCalledWith('Subtitle saved as sub.srt')
    expect(mocks.state.getPlaybackTracks).toHaveBeenCalledTimes(2)
  })

  it('keeps a failed upload as an error toast', async () => {
    player()
    mocks.state.uploadSubtitle.mockRejectedValue(new Error('bad encoding'))
    const { container } = render(<VideoPlayerPage />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['x'], 'x.srt')] } })
    })
    await waitFor(() => expect(mocks.state.toast).toHaveBeenCalledWith('bad encoding', 'error'))
  })

  it('reports online subtitles as not configured instead of failing', async () => {
    player()
    mocks.state.searchOnlineSubtitles.mockResolvedValue({ configured: false, results: [] })
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByRole('button', { name: 'sub-search' }))
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-error', expect.stringContaining('not configured')))
    expect(screen.getByTestId('subtitles')).toHaveAttribute('data-results', '0')
  })

  it('downloads a candidate and selects the matching sidecar', async () => {
    player()
    mocks.state.searchOnlineSubtitles.mockResolvedValue({
      configured: true,
      results: [{ fileId: 7, language: 'en', title: 'Sunrise', downloads: 100 }],
    })
    mocks.state.downloadOnlineSubtitle.mockResolvedValue({ filename: 'sunrise.en.srt', language: 'en' })
    mocks.state.getPlaybackTracks
      .mockResolvedValueOnce(tracks())
      .mockResolvedValueOnce({
        subtitles: [
          { id: 't1', label: 'English', language: 'en', source: 'sidecar' },
          { id: 't3', label: 'English (online)', language: 'en', source: 'sidecar' },
        ],
        audio: [],
      })
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByRole('button', { name: 'sub-search' }))
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-results', '1'))
    await userEvent.click(screen.getByRole('button', { name: 'sub-download' }))

    await waitFor(() => expect(mocks.state.downloadOnlineSubtitle).toHaveBeenCalledWith('v1', 7, 'zh-cn'))
    // The first sidecar in the saved language wins, so the download is visible
    // immediately instead of silently joining an unselected list.
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-value', 't1'))
    expect(localStorage.getItem('videovault-subtitle:v1')).toBe('t1')
    expect(mocks.state.toast).toHaveBeenCalledWith('Subtitle saved as sunrise.en.srt')
  })
})

describe('quality, audio and speed wiring', () => {
  it('picks an HLS tier in place and switches the source back to the original', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 5 })

    await userEvent.click(screen.getByRole('button', { name: 'q-720' }))
    expect(mocks.state.hls.setQuality).toHaveBeenCalledWith(720)
    expect(mocks.state.hls.start).toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'q-source' }))
    expect(mocks.state.hls.stop).toHaveBeenCalled()
    // Leaving a tier resumes where the viewer was, not from the beginning.
    act(() => { fireEvent.loadedMetadata(el) })
    expect(el.currentTime).toBe(5)
  })

  it('hands an audio track choice to the live transcode', async () => {
    player()
    render(<VideoPlayerPage />)
    await waitFor(() => expect(screen.getByTestId('audio')).toHaveTextContent('2/0'))

    await userEvent.click(screen.getByRole('button', { name: 'audio-en' }))
    expect(mocks.state.hls.setAudio).toHaveBeenCalledWith(1, 'en')
    expect(mocks.state.hls.start).toHaveBeenCalled()
  })

  it('marks an encoder fallback and lets Safari explain the disabled audio picker', async () => {
    player()
    mocks.state.hls.hlsMode = true
    mocks.state.hls.nativeHls = true
    mocks.state.hls.quality = 720
    mocks.state.hls.activeTier = 1080
    mocks.state.hls.hlsStatus = { running: true, percent: 42, speed: 1.2 }
    mocks.state.getConvertSettings.mockResolvedValue({ encoder: 'libx264', encoders: [] })
    render(<VideoPlayerPage />)

    const quality = await screen.findByTestId('quality')
    expect(quality).toHaveTextContent('auto/software/1080/')
    expect(screen.getByTestId('audio')).toHaveAttribute('data-disabled', 'true')
    expect(screen.getByTestId('audio')).toHaveAttribute('data-reason', expect.stringContaining('Safari'))
    expect(screen.getByText('Live transcode 1080p 42% · 1.2x')).toBeInTheDocument()
  })

  it('shows the pre-first-status state while the transcode starts', async () => {
    player()
    mocks.state.hls.hlsMode = true
    mocks.state.hls.hlsStatus = null
    render(<VideoPlayerPage />)
    expect(await screen.findByText('Starting live transcode…')).toBeInTheDocument()
  })

  it('remembers the playback speed across videos', async () => {
    player()
    localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, '2')
    render(<VideoPlayerPage />)
    expect(screen.getByTestId('speed')).toHaveTextContent('2')

    await userEvent.click(screen.getByRole('button', { name: 'speed-15' }))
    expect(localStorage.getItem(PLAYBACK_RATE_STORAGE_KEY)).toBe('1.5')
    expect(media().playbackRate).toBe(1.5)
  })

  it('ignores a remembered rate that is not an offered speed', () => {
    player()
    localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, '3')
    render(<VideoPlayerPage />)
    expect(screen.getByTestId('speed')).toHaveTextContent('1')
  })
})

describe('chrome: local actions, PiP, cast and recommendations', () => {
  it('reveals the file folder on the host and reports a failure', async () => {
    player()
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByTitle("Open this file's folder in Explorer"))
    await waitFor(() => expect(mocks.state.revealVideoFile).toHaveBeenCalledWith('v1'))
    expect(mocks.state.toast).toHaveBeenCalledWith("Opened the file's folder in Explorer", 'success')

    mocks.state.revealVideoFile.mockRejectedValue(new Error('no shell'))
    await userEvent.click(screen.getByTitle("Open this file's folder in Explorer"))
    await waitFor(() => expect(mocks.state.toast).toHaveBeenCalledWith('Could not open the folder: no shell', 'error'))
  })

  it('hides host-only actions from a remote client', () => {
    player()
    mocks.state.local.value = false
    render(<VideoPlayerPage />)
    expect(screen.queryByTitle("Open this file's folder in Explorer")).not.toBeInTheDocument()
    // Sharing stays available; only the file-system action is host-only.
    expect(screen.getByRole('button', { name: 'share' })).toBeInTheDocument()
  })

  it('offers picture-in-picture only when the browser supports it', async () => {
    player()
    mocks.state.pip.pipSupported = true
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByTitle('Picture-in-picture'))
    expect(mocks.state.pip.togglePip).toHaveBeenCalled()
  })

  it('switches the picture-in-picture control to an exit action while floating', () => {
    player()
    mocks.state.pip = { pipActive: true, pipSupported: true, togglePip: vi.fn() }
    render(<VideoPlayerPage />)
    expect(screen.getByTitle('Exit picture-in-picture')).toHaveAttribute('aria-pressed', 'true')
  })

  it('shows the active cast session and lets the viewer stop it', async () => {
    player()
    mocks.state.cast = { available: true, connected: true, deviceName: 'Living Room', requestConnect: vi.fn(), stop: vi.fn() }
    render(<VideoPlayerPage />)

    expect(await screen.findByText('Casting to Living Room')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(mocks.state.cast.stop).toHaveBeenCalled()
  })

  it('stops local playback while a cast receiver owns the screen', async () => {
    player()
    mocks.state.cast = { available: true, connected: true, deviceName: null, requestConnect: vi.fn(), stop: vi.fn() }
    const pause = window.HTMLMediaElement.prototype.pause as ReturnType<typeof vi.fn>
    render(<VideoPlayerPage />)

    await waitFor(() => expect(screen.getByText('Casting to Chromecast')).toBeInTheDocument())
    expect(pause).toHaveBeenCalled()
  })

  it('closes and reshuffles the end-of-playback picks', async () => {
    player()
    mocks.state.recommend.showRecommend = true
    mocks.state.recommend.recommendList = [video({ id: 'v2', name: 'Other.mp4' })]
    render(<VideoPlayerPage />)

    expect(screen.getByTestId('recommend')).toHaveTextContent('1')
    await userEvent.click(screen.getByRole('button', { name: 'rec-shuffle' }))
    expect(mocks.state.recommend.refreshRecommendationsRef.current).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'rec-close' }))
    expect(mocks.state.recommend.setShowRecommend).toHaveBeenCalledWith(false)
    await userEvent.click(screen.getByRole('button', { name: 'rec-play' }))
    expect(mocks.state.nav).toHaveBeenCalledWith('/video/v2')
  })

  it('marks a video unwatched by rewinding the element', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 42 })
    const pause = window.HTMLMediaElement.prototype.pause as ReturnType<typeof vi.fn>

    await userEvent.click(screen.getByRole('button', { name: 'meta-unwatch' }))
    expect(pause).toHaveBeenCalled()
    expect(el.currentTime).toBe(0)
    expect(mocks.state.recommend.setShowRecommend).toHaveBeenCalledWith(false)
  })
})

describe('collection and series context', () => {
  const v0 = video({ id: 'v0', name: 'A.mp4' })
  const v1 = video({ id: 'v1', name: 'B.mp4' })
  const v2 = video({ id: 'v2', name: 'C.mp4' })

  it('rebuilds the collection order from the server window', async () => {
    mocks.state.id = 'v1'
    mocks.state.params = new URLSearchParams('collection=c1')
    mocks.state.app.videos = [v0, v1, v2]
    mocks.state.app.collections = [{ id: 'c1', name: 'Trip', items: [{ videoId: 'v0' }, { videoId: 'v1' }, { videoId: 'v2' }] }]
    mocks.state.getVideosByIds.mockResolvedValue([v0, v1, v2])
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('header')).toHaveTextContent('/Trip/c1')
    await waitFor(() => expect(mocks.state.getVideosByIds).toHaveBeenCalledWith(['v0', 'v1', 'v2']))
    expect(screen.getByTestId('sidebar')).toHaveTextContent('v1/Trip/v0,v1,v2')

    await userEvent.click(screen.getByRole('button', { name: 'side-select' }))
    expect(mocks.state.nav).toHaveBeenCalledWith('/video/v0?collection=c1')
  })

  it('reads a series page by page until the current episode shows up', async () => {
    mocks.state.id = 'v1'
    mocks.state.params = new URLSearchParams('series=s1')
    mocks.state.app.videos = [v0, v1, v2]
    mocks.state.app.seriesGroups = [{ key: 's1', name: 'Season 1', episodes: [{ video: v2 }, { video: v1 }] }]
    mocks.state.getVideos.mockResolvedValue({ videos: [v2, v1], nextCursor: null })
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('header')).toHaveTextContent('/Season 1/-')
    await waitFor(() => expect(mocks.state.getVideos).toHaveBeenCalledWith({ cursor: undefined, limit: 200, query: { seriesKey: 's1' } }))
    expect(screen.getByTestId('strip')).toHaveTextContent('2')
  })

  it('keeps the playlist to six neighbours around the current video', async () => {
    const list = Array.from({ length: 8 }, (_unused, index) => video({ id: `v${index}`, name: `${index}.mp4` }))
    mocks.state.id = 'v4'
    mocks.state.app.videos = list
    mocks.state.app.filteredVideos = list
    render(<VideoPlayerPage />)

    expect(screen.getByTestId('sidebar')).toHaveTextContent('v4/-/v1,v2,v3,v4,v5,v6')
  })

  it('chains the next episode after the countdown in a context', async () => {
    mocks.state.id = 'v0'
    mocks.state.params = new URLSearchParams('collection=c1')
    mocks.state.app.videos = [v0, v1]
    mocks.state.app.collections = [{ id: 'c1', name: 'Trip', items: [{ videoId: 'v0' }, { videoId: 'v1' }] }]
    mocks.state.getVideosByIds.mockResolvedValue([v0, v1])
    mocks.state.recommend.showRecommend = false
    render(<VideoPlayerPage />)

    await waitFor(() => expect(mocks.state.getVideosByIds).toHaveBeenCalled())
    const el = media()
    setMedia(el, { duration: 100, currentTime: 100 })
    act(() => { el.dispatchEvent(new Event('ended')) })

    await waitFor(() => expect(mocks.state.upnext.setUpNext).toHaveBeenCalledWith(v1))
    expect(mocks.state.recommend.setShowRecommend).not.toHaveBeenCalledWith(true)
  })

  it('prewarms a live transcode for a container the browser cannot open', async () => {
    player({ meta: { height: 720, width: 1280, rating: 4, cover: undefined, codec: 'wmv3' } } as Partial<VideoFile>)
    render(<VideoPlayerPage />)
    await waitFor(() => expect(mocks.state.prewarmHls).toHaveBeenCalledWith('v1', 'wmv3'))
  })

  it('does not prewarm a codec the browser already plays', async () => {
    player({ meta: { height: 720, width: 1280, rating: 4, cover: undefined, codec: 'h264' } } as Partial<VideoFile>)
    render(<VideoPlayerPage />)
    await waitFor(() => expect(mocks.state.prewarmHls).not.toHaveBeenCalled())
  })
})

describe('page internals', () => {
  it('falls back to a generated session id when crypto has no randomUUID', async () => {
    player()
    vi.stubGlobal('crypto', {})
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 10 })

    act(() => { el.dispatchEvent(new Event('pause')) })
    await waitFor(() => expect(mocks.state.app.saveProgress).toHaveBeenCalledTimes(1))
    // The fallback keeps the "one session per mount" contract without the API.
    expect(mocks.state.app.saveProgress.mock.calls[0][3].session).toMatch(/^s_/)
  })

  it('keeps the locally derived chain when the server context fetch fails', async () => {
    const v0 = video({ id: 'v0', name: 'A.mp4' })
    const v1 = video({ id: 'v1', name: 'B.mp4' })
    mocks.state.id = 'v1'
    mocks.state.params = new URLSearchParams('series=s1')
    mocks.state.app.videos = [v0, v1]
    mocks.state.app.seriesGroups = [{ key: 's1', name: 'Season 1', episodes: [{ video: v0 }, { video: v1 }] }]
    mocks.state.getVideos.mockRejectedValue(new Error('offline'))
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('header')).toHaveTextContent('/Season 1/-')
    expect(screen.getByTestId('strip')).toHaveTextContent('2')
  })

  it('revokes the previous offline blob when the player switches video', async () => {
    const first = video()
    mocks.state.app.videos = [first]
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    mocks.state.loadOfflinePlaybackUrl.mockResolvedValue('blob:first')
    mocks.state.loadOfflineMeta.mockResolvedValue({ tracks: { subtitles: [], audio: [] }, trackTexts: {}, chapters: [] })
    const { rerender } = render(<VideoPlayerPage />)
    await waitFor(() => expect(media().getAttribute('src')).toBe('blob:first'))

    mocks.state.app.videos = [first, video({ id: 'v2', name: 'Two.mp4' })]
    mocks.state.id = 'v2'
    mocks.state.loadOfflinePlaybackUrl.mockResolvedValue('blob:second')
    rerender(<VideoPlayerPage />)

    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first'))
    await waitFor(() => expect(media().getAttribute('src')).toBe('blob:second'))
  })

  it('reports a failed online subtitle search', async () => {
    player()
    mocks.state.searchOnlineSubtitles.mockRejectedValue(new Error('opensubtitles down'))
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByRole('button', { name: 'sub-search' }))
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-error', 'opensubtitles down'))
  })

  it('reports a failed subtitle download', async () => {
    player()
    mocks.state.searchOnlineSubtitles.mockResolvedValue({
      configured: true,
      results: [{ fileId: 7, language: 'en', title: 'Sunrise', downloads: 100 }],
    })
    mocks.state.downloadOnlineSubtitle.mockRejectedValue(new Error('disk full'))
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByRole('button', { name: 'sub-search' }))
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-results', '1'))
    await userEvent.click(screen.getByRole('button', { name: 'sub-download' }))

    await waitFor(() => expect(mocks.state.toast).toHaveBeenCalledWith('disk full', 'error'))
    expect(screen.getByTestId('subtitles')).toHaveAttribute('data-error', 'disk full')
  })

  it('hands Chromecast a titled, LAN-reachable descriptor', () => {
    player()
    render(<VideoPlayerPage />)

    const buildInput = mocks.state.castArgs[1] as (origin: string) => Record<string, unknown>
    expect(buildInput('http://192.168.1.5:8080')).toEqual({
      contentUrl: '/cast/v1',
      title: 'Sunrise.mp4',
      artwork: 'http://192.168.1.5:8080/api/thumbnails/v1',
      duration: undefined,
    })
  })

  it('shows the remux percentage coming from the shared subscription', async () => {
    player()
    let push: ((progress: { percent: number; speed: number | null }) => void) | undefined
    mocks.state.remuxSubscribe.mockImplementation((_id: string, cb: typeof push) => { push = cb; return () => {} })
    render(<VideoPlayerPage />)

    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(screen.getByTestId('remux')).toHaveTextContent('starting'))

    act(() => push!({ percent: 33, speed: 2 }))
    expect(screen.getByTestId('remux')).toHaveTextContent('33%')
    expect(mocks.state.remuxSubscribe).toHaveBeenCalledWith('v1', expect.any(Function))
  })

  it('falls back to the picks when the up-next countdown is cancelled', () => {
    player()
    render(<VideoPlayerPage />)

    const config = mocks.state.upnextConfig as { onCancelled: () => void }
    act(() => config.onCancelled())
    expect(mocks.state.recommend.refreshRecommendationsRef.current).toHaveBeenCalledWith(expect.objectContaining({ id: 'v1' }))
    expect(mocks.state.recommend.setShowRecommend).toHaveBeenCalledWith(true)
  })

  it('wires the chapter jump from the shortcuts to the timeline hook', () => {
    player()
    mocks.state.timeline.chapterTimes = [0, 60, 120]
    render(<VideoPlayerPage />)

    // The jump arithmetic is the timeline hook's own (unit-tested); what the
    // page owns is the wiring: the shortcuts act on the live hook callback,
    // and the menu seek rides the same hook.
    expect(mocks.state.shortcutArgs.jumpChapterRef.current).toBe(mocks.state.timeline.jumpChapter)
    act(() => mocks.state.shortcutArgs.jumpChapterRef.current(1))
    expect(mocks.state.timeline.jumpChapter).toHaveBeenCalledWith(1)
    expect(mocks.state.timeline.seekToTime).toBeDefined()
  })

  it('toggles playback and leaves fullscreen through the shortcut hooks', () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    const play = window.HTMLMediaElement.prototype.play as ReturnType<typeof vi.fn>
    const pause = window.HTMLMediaElement.prototype.pause as ReturnType<typeof vi.fn>

    setMedia(el, { paused: true })
    act(() => mocks.state.shortcutArgs.togglePlayback())
    expect(play).toHaveBeenCalled()

    setMedia(el, { paused: false })
    act(() => mocks.state.shortcutArgs.togglePlayback())
    expect(pause).toHaveBeenCalled()

    const exit = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.body })
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit })
    act(() => mocks.state.shortcutArgs.toggleFullscreen())
    expect(exit).toHaveBeenCalled()
    delete (document as unknown as Record<string, unknown>).fullscreenElement
    delete (document as unknown as Record<string, unknown>).exitFullscreen
  })

  it('toggles playback when a lone surface tap left the element untouched', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { paused: true, duration: 100 })
    const play = window.HTMLMediaElement.prototype.play as ReturnType<typeof vi.fn>

    act(() => { fireEvent.click(el, { clientX: 10, clientY: 10 }) })
    // The single-tap fallback only fires if the browser did not toggle on its own.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 280)) })
    expect(play).toHaveBeenCalled()
  })

  it('sizes the surface for fill and for a cover fit inside the container', async () => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 640 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 })
    player()
    render(<VideoPlayerPage />)
    const surface = media()

    await userEvent.click(screen.getByRole('button', { name: 'fit-fill' }))
    expect(surface.style.width).toBe('100%')
    expect(surface.style.height).toBe('100%')
    expect(surface.style.objectFit).toBe('fill')

    await userEvent.click(screen.getByRole('button', { name: 'fit-cover' }))
    await waitFor(() => expect(surface.style.objectFit).toBe('fill'))
    // Cover crops the 16:9 source to the taller 4:3 container.
    expect(parseFloat(surface.style.width)).toBeGreaterThan(640)
    expect(parseFloat(surface.style.height)).toBe(480)
  })

  it('draws the timeline hover preview inside the surface', () => {
    player()
    mocks.state.timeline.hoverPreview = { x: 100, time: 65, width: 600 }
    mocks.state.timeline.hoverShot = { url: '/api/shots/65.jpg' }
    const { container } = render(<VideoPlayerPage />)

    expect(container.querySelector('img[src="/api/shots/65.jpg"]')).toBeInTheDocument()
    expect(screen.getByText('1:05')).toBeInTheDocument()
  })

  it('explains a corrupt source on the failure panel', async () => {
    player({ meta: { height: 720, width: 1280, rating: 4, cover: undefined, codec: 'wmv3', undecodable: true } } as Partial<VideoFile>)
    render(<VideoPlayerPage />)

    act(() => { media().dispatchEvent(new Event('error')) })
    await waitFor(() => expect(media().getAttribute('src')).toBe('/video-stream/v1?remux=1'))
    act(() => { media().dispatchEvent(new Event('error')) })

    await waitFor(() => expect(screen.getByTestId('decode-failed')).toHaveAttribute('data-error', expect.stringContaining('marked corrupt')))
  })

  it('shows the up-next countdown in a collection context', async () => {
    const v0 = video({ id: 'v0', name: 'A.mp4' })
    const v1 = video({ id: 'v1', name: 'B.mp4' })
    mocks.state.id = 'v0'
    mocks.state.params = new URLSearchParams('collection=c1')
    mocks.state.app.videos = [v0, v1]
    mocks.state.app.collections = [{ id: 'c1', name: 'Trip', items: [{ videoId: 'v0' }, { videoId: 'v1' }] }]
    mocks.state.getVideosByIds.mockResolvedValue([v0, v1])
    mocks.state.upnext.upNext = { id: 'v1' }
    mocks.state.upnext.countdown = 5
    render(<VideoPlayerPage />)

    await waitFor(() => expect(screen.getByTestId('upnext')).toBeInTheDocument())
    expect(screen.getByTestId('upnext')).toHaveTextContent('v1:5')
    expect(screen.getByTestId('upnext')).toHaveAttribute('data-collection', 'true')
  })

  it('marks the transcode as software when auto finds no usable hardware encoder', async () => {
    player()
    mocks.state.hls.hlsMode = true
    mocks.state.getConvertSettings.mockResolvedValue({
      encoder: 'auto',
      encoders: [{ id: 'libx264', available: true }, { id: 'h264_nvenc', available: false }],
    })
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('quality')).toHaveTextContent('auto/software')
  })

  it('marks a chosen-but-unavailable hardware encoder as software', async () => {
    player()
    mocks.state.hls.hlsMode = true
    mocks.state.getConvertSettings.mockResolvedValue({
      encoder: 'h264_nvenc',
      encoders: [{ id: 'h264_nvenc', available: false }, { id: 'libx264', available: true }],
    })
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('quality')).toHaveTextContent('auto/software')
  })

  it('shrinks a wide frame to the container height in contain mode', () => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1280 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })
    player()
    render(<VideoPlayerPage />)
    const surface = media()

    // 16:9 at 400px tall is 711px wide, so the frame letterboxes inside the box.
    expect(parseFloat(surface.style.height)).toBe(400)
    expect(parseFloat(surface.style.width)).toBeCloseTo(400 * 16 / 9, 1)
  })

  it('reports a throttled position on the five-second tick while playing', async () => {
    vi.useFakeTimers()
    try {
      player()
      render(<VideoPlayerPage />)
      const el = media()
      setMedia(el, { duration: 100, currentTime: 42, paused: false })

      await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
      expect(mocks.state.app.saveProgress).toHaveBeenCalledWith('v1', 42, 100, expect.objectContaining({ seq: 1 }))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('page internals: remaining controls', () => {
  it('walks back to the library from the fetch-failure page', async () => {
    mocks.state.getVideo.mockRejectedValueOnce(new Error('server unreachable'))
    render(<VideoPlayerPage />)

    await screen.findByText('Could not load this video')
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.state.nav).toHaveBeenCalledWith('/')
  })

  it('reports a position when the tab goes hidden', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 30 })

    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    try {
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      await waitFor(() => expect(mocks.state.app.saveProgress).toHaveBeenCalledWith(
        'v1', 30, 100, expect.objectContaining({ session: expect.any(String) })))
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    }
  })

  it('drops the pending auto-advance when playback resumes or the viewer scrubs', () => {
    player()
    mocks.state.upnext.upNext = { id: 'v2' }
    render(<VideoPlayerPage />)
    const el = media()

    act(() => { el.dispatchEvent(new Event('play')) })
    act(() => { el.dispatchEvent(new Event('seeking')) })

    // The page hands the queue its own updates on mount, so count the calls each
    // event adds instead of the total.
    const calls = () => mocks.state.upnext.setUpNext.mock.calls as unknown[][]
    const before = calls().length

    act(() => { el.dispatchEvent(new Event('play')) })
    expect(calls()).toHaveLength(before + 1)
    expect(calls()[calls().length - 1][0]).toBeNull()

    act(() => { el.dispatchEvent(new Event('seeking')) })
    expect(calls()).toHaveLength(before + 2)
    expect(calls()[calls().length - 1][0]).toBeNull()
  })

  it('resets the subtitle offset and flips the background through the menu', async () => {
    player()
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByRole('button', { name: 'sub-reset' }))
    expect(mocks.state.prefs.setOffset).toHaveBeenCalledWith(0)

    await userEvent.click(screen.getByRole('button', { name: 'sub-background' }))
    expect(mocks.state.prefs.setBackgroundOn).toHaveBeenCalledWith(true)
  })

  it('starts a cast session from the chrome button', async () => {
    player()
    mocks.state.cast = { available: true, connected: false, deviceName: null, requestConnect: vi.fn(), stop: vi.fn() }
    render(<VideoPlayerPage />)

    await userEvent.click(await screen.findByTitle('Cast to a Chromecast device'))
    expect(mocks.state.cast.requestConnect).toHaveBeenCalled()
  })

  it('stops the receiver from the same button while casting', async () => {
    player()
    mocks.state.cast = { available: true, connected: true, deviceName: 'Living Room', requestConnect: vi.fn(), stop: vi.fn() }
    render(<VideoPlayerPage />)

    await userEvent.click(await screen.findByTitle('Casting to Living Room — click to stop'))
    expect(mocks.state.cast.stop).toHaveBeenCalled()
  })

  it('reveals the folder from the failure panel', async () => {
    player({ meta: { height: 720, width: 1280, rating: 4, cover: undefined, codec: 'wmv3', undecodable: true } } as Partial<VideoFile>)
    render(<VideoPlayerPage />)

    act(() => { media().dispatchEvent(new Event('error')) })
    act(() => { media().dispatchEvent(new Event('error')) })
    await screen.findByTestId('decode-failed')

    await userEvent.click(screen.getByRole('button', { name: 'decode-reveal' }))
    expect(mocks.state.revealVideoFile).toHaveBeenCalledWith('v1')
  })

  it('opens a video from the narrow-screen strip', async () => {
    const v0 = video({ id: 'v0', name: 'A.mp4' })
    const v1 = video({ id: 'v1', name: 'B.mp4' })
    mocks.state.id = 'v0'
    mocks.state.app.videos = [v0, v1]
    mocks.state.getVideosByIds.mockResolvedValue([v0, v1])
    render(<VideoPlayerPage />)

    await userEvent.click(await screen.findByRole('button', { name: 'strip-select' }))
    expect(mocks.state.nav).toHaveBeenCalledWith(expect.stringContaining('/video/'))
  })

  it('rejects a subtitle file the browser cannot read', async () => {
    player()
    class FailingReader {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      result: string | null = null
      readAsDataURL() { queueMicrotask(() => this.onerror?.()) }
    }
    vi.stubGlobal('FileReader', FailingReader)
    const { container } = render(<VideoPlayerPage />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['x'], 'x.srt')] } })
    })
    await waitFor(() => expect(mocks.state.toast).toHaveBeenCalledWith('Could not read the file', 'error'))
  })
})


describe('page internals: overlay branches', () => {
  function armFullscreen() {
    const el = media()
    setMedia(el, { duration: 100, currentTime: 40 })
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 300, left: 0, top: 0, right: 300, bottom: 200, height: 200, x: 0, y: 0, toJSON: () => {} }),
    })
    const requestFullscreen = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(document.querySelector('div.relative.flex-1')!, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreen,
    })
    return { el, requestFullscreen }
  }

  async function doubleTapMiddle(el: HTMLElement) {
    await act(async () => {
      fireEvent.click(el, { clientX: 150, clientY: 100 })
      fireEvent.click(el, { clientX: 150, clientY: 100 })
    })
  }

  it('asks for landscape once fullscreen is granted', async () => {
    player()
    render(<VideoPlayerPage />)
    const { el, requestFullscreen } = armFullscreen()
    const lock = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: { lock } })

    await doubleTapMiddle(el)
    expect(requestFullscreen).toHaveBeenCalled()
    expect(lock).toHaveBeenCalledWith('landscape')

    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: undefined })
  })

  it('survives a browser whose orientation lock throws', async () => {
    player()
    render(<VideoPlayerPage />)
    const { el, requestFullscreen } = armFullscreen()
    const lock = vi.fn(() => { throw new Error('unsupported') })
    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: { lock } })

    await doubleTapMiddle(el)
    expect(requestFullscreen).toHaveBeenCalled()

    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: undefined })
  })

  it('shows the tier it is actually at and drops the speed when unknown', async () => {
    player()
    mocks.state.hls.hlsMode = true
    mocks.state.hls.quality = 720
    mocks.state.hls.activeTier = null
    mocks.state.hls.status = undefined
    mocks.state.hls.hlsStatus = { running: true, percent: 12, speed: null }
    render(<VideoPlayerPage />)

    expect(await screen.findByText('Live transcode 720p 12%')).toBeInTheDocument()
    expect(screen.getByTestId('quality')).toHaveTextContent('auto/')
  })

  it('reports the source whenever the transcode is off', async () => {
    player()
    mocks.state.hls.hlsMode = false
    mocks.state.hls.auto = false
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('quality')).toHaveTextContent('source/')
  })

  it('stacks the cast badge under a running transcode', async () => {
    player()
    mocks.state.cast = { available: true, connected: true, deviceName: 'Living Room', requestConnect: vi.fn(), stop: vi.fn() }
    mocks.state.hls.hlsMode = true
    mocks.state.hls.hlsStatus = null
    render(<VideoPlayerPage />)

    const badge = await screen.findByText('Casting to Living Room')
    expect(badge.closest('div')).toHaveClass('top-12')
  })

  it('keeps the cast badge at the top once the transcode finishes', async () => {
    player()
    mocks.state.cast = { available: true, connected: true, deviceName: 'Living Room', requestConnect: vi.fn(), stop: vi.fn() }
    mocks.state.hls.hlsMode = true
    mocks.state.hls.hlsStatus = { running: false, percent: 100, speed: null, done: true }
    render(<VideoPlayerPage />)

    const badge = await screen.findByText('Casting to Living Room')
    expect(badge.closest('div')).toHaveClass('top-3')
  })
})


describe('page internals: fetch and gesture guards', () => {
  it('names the tier the viewer pinned instead of auto', async () => {
    player()
    mocks.state.hls.hlsMode = true
    mocks.state.hls.auto = false
    mocks.state.hls.quality = 480
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('quality')).toHaveTextContent('480/')
  })

  it('fetches nothing when the route carries no id', async () => {
    mocks.state.id = ''
    render(<VideoPlayerPage />)

    expect(mocks.state.getVideo).not.toHaveBeenCalled()
    expect(screen.queryByTestId('header')).not.toBeInTheDocument()
  })

  it('fetches a missing record only once across store refreshes', async () => {
    mocks.state.getVideo.mockResolvedValue(video({ id: 'v9', name: 'Remote.mp4' }))
    mocks.state.id = 'v9'
    const { rerender } = render(<VideoPlayerPage />)
    await waitFor(() => expect(mocks.state.getVideo).toHaveBeenCalledTimes(1))

    // A refresh hands the page a new array that still lacks the record.
    mocks.state.app.videos = [video({ id: 'other' })]
    rerender(<VideoPlayerPage />)
    await waitFor(() => expect(screen.getByTestId('header')).toHaveTextContent('Remote.mp4'))
    expect(mocks.state.getVideo).toHaveBeenCalledTimes(1)
  })

  it('falls back to its own wording for a non-error fetch failure', async () => {
    mocks.state.getVideo.mockRejectedValueOnce('offline')
    render(<VideoPlayerPage />)

    // Heading and body both fall back to the same sentence.
    expect(await screen.findAllByText('Could not load this video')).toHaveLength(2)
  })

  it('refuses to reveal a folder for a remote client', async () => {
    player({ meta: { height: 720, width: 1280, rating: 4, cover: undefined, codec: 'wmv3', undecodable: true } } as Partial<VideoFile>)
    mocks.state.local.value = false
    render(<VideoPlayerPage />)

    act(() => { media().dispatchEvent(new Event('error')) })
    act(() => { media().dispatchEvent(new Event('error')) })
    await screen.findByTestId('decode-failed')

    await userEvent.click(screen.getByRole('button', { name: 'decode-reveal' }))
    expect(mocks.state.revealVideoFile).not.toHaveBeenCalled()
  })

  it('ignores a two-finger touch and a swipe that never started', () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 300, currentTime: 40 })
    const surface = el.parentElement!

    act(() => {
      fireEvent.touchStart(surface, { touches: [{ clientX: 200, clientY: 100 }, { clientX: 180, clientY: 100 }] })
      fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 100, clientY: 100 }] })
    })
    expect(el.currentTime).toBe(40)

    act(() => { fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 100, clientY: 100 }] }) })
    expect(el.currentTime).toBe(40)
  })

  it('stops a swipe short when the duration is unknown', () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 300, currentTime: 40 })
    Object.defineProperty(el, 'duration', { configurable: true, value: NaN })
    const surface = el.parentElement!

    act(() => {
      fireEvent.touchStart(surface, { touches: [{ clientX: 200, clientY: 100 }] })
      fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 100, clientY: 100 }] })
    })
    expect(el.currentTime).toBe(40)
  })
})


describe('page internals: subtitle storage and fallbacks', () => {
  function subtitleStorageThrow() {
    const getItem = window.localStorage.getItem.bind(window.localStorage)
    return vi.spyOn(window.localStorage, 'getItem').mockImplementation((key: string) => {
      if (key.startsWith('videovault-subtitle:')) throw new Error('blocked')
      return getItem(key)
    })
  }

  it('keeps subtitles off when storage refuses to be read', async () => {
    player()
    mocks.state.getPlaybackTracks.mockResolvedValue(tracks())
    const spy = subtitleStorageThrow()
    render(<VideoPlayerPage />)

    expect(await screen.findByTestId('subtitles')).toHaveAttribute('data-value', 'none')
    spy.mockRestore()
  })

  it('still switches subtitles and speed in a browser that refuses writes', async () => {
    player()
    render(<VideoPlayerPage />)
    const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('read only') })
    await waitFor(() => expect(screen.getByTestId('subtitles')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: 'pick-t1' }))
    expect(screen.getByTestId('subtitles')).toHaveAttribute('data-value', 't1')

    await userEvent.click(screen.getByRole('button', { name: 'speed-15' }))
    expect(screen.getByTestId('speed')).toHaveTextContent('1.5')
    setItem.mockRestore()
  })

  it('names a subtitle upload failure that is not an error', async () => {
    player()
    mocks.state.uploadSubtitle.mockRejectedValueOnce('nope')
    const { container } = render(<VideoPlayerPage />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['WEBVTT\n'], 'sub.srt', { type: 'application/x-subrip' })] } })
    })
    await waitFor(() => expect(mocks.state.toast).toHaveBeenCalledWith('Subtitle upload failed', 'error'))
  })

  it('names an online search failure that is not an error', async () => {
    player()
    mocks.state.searchOnlineSubtitles.mockRejectedValueOnce('nope')
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByRole('button', { name: 'sub-search' }))
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-error', 'Online subtitle search failed'))
  })

  it('names a download failure that is not an error', async () => {
    player()
    mocks.state.searchOnlineSubtitles.mockResolvedValue({
      configured: true,
      results: [{ fileId: 7, language: 'en', filename: 'from-open.subs.srt', downloads: 3 }],
    })
    mocks.state.getPlaybackTracks.mockResolvedValue(tracks())
    mocks.state.downloadOnlineSubtitle.mockRejectedValueOnce('nope')
    render(<VideoPlayerPage />)

    await userEvent.click(screen.getByRole('button', { name: 'sub-search' }))
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-results', '1'))
    await userEvent.click(screen.getByRole('button', { name: 'sub-download' }))

    await waitFor(() => expect(mocks.state.toast).toHaveBeenCalledWith('Subtitle download failed', 'error'))
  })

  it('stays online when no saved copy can be resolved up front', async () => {
    player()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    mocks.state.loadOfflinePlaybackUrl.mockResolvedValue(null)
    render(<VideoPlayerPage />)

    await waitFor(() => expect(media().getAttribute('src')).toContain('/video-stream/v1'))
    expect(screen.getByTestId('quality')).toBeInTheDocument()
  })

  it('reads the real frame size once metadata arrives', async () => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 640 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 })
    player()
    render(<VideoPlayerPage />)
    const el = media()
    Object.defineProperty(el, 'videoWidth', { configurable: true, value: 2400 })
    Object.defineProperty(el, 'videoHeight', { configurable: true, value: 1000 })

    await act(async () => { fireEvent.loadedMetadata(el) })

    await waitFor(() => expect(parseFloat(media().style.height)).toBeCloseTo(266.7, 0))
  })
})

describe('page internals: subtitle memory and seek guards', () => {
  it('survives a stale subtitle key that cannot be removed', async () => {
    player()
    localStorage.setItem('videovault-subtitle:v1', 't-gone')
    const remove = vi.spyOn(window.localStorage, 'removeItem').mockImplementation(() => { throw new Error('blocked') })
    render(<VideoPlayerPage />)

    // The key stays behind, so the chain treats it as a live memory and leaves
    // subtitles off instead of guessing a track.
    await waitFor(() => expect(screen.getByTestId('subtitles')).toHaveAttribute('data-value', 'none'))
    expect(remove).toHaveBeenCalled()
    remove.mockRestore()
  })

  it('keeps a near-zero position when the source is swapped', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 2 })

    await userEvent.click(screen.getByRole('button', { name: 'q-source' }))
    expect(mocks.state.hls.stop).toHaveBeenCalled()
    // Two seconds in is not worth resuming, so nothing is sought back.
    act(() => { fireEvent.loadedMetadata(el) })
    expect(el.currentTime).toBe(2)
  })

  it('copes with an element that refuses the resume seek', async () => {
    player()
    render(<VideoPlayerPage />)
    const el = media()
    setMedia(el, { duration: 100, currentTime: 5 })
    Object.defineProperty(el, 'currentTime', {
      configurable: true,
      get: () => 5,
      set: () => { throw new Error('not seekable yet') },
    })

    await userEvent.click(screen.getByRole('button', { name: 'q-source' }))
    act(() => { fireEvent.loadedMetadata(el) })
    expect(mocks.state.hls.stop).toHaveBeenCalled()
  })
})
