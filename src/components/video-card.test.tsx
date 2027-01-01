import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'
import * as device from '@/lib/device'
import { VideoCard, VideoListItem } from './video-card'

// The card is the library's workhorse: it renders every visible video and is
// the entry point to playback, tagging and screenshots. These tests drive it
// with the real router and the real dialogs, stubbing only the store and the
// network, so a regression in the card's own wiring (not just its markup)
// fails here.

const store = vi.hoisted(() => ({
  tags: [] as Array<{ id: string; name: string; color: string; createdAt: number }>,
  seriesInfoByVideoId: new Map<string, { key: string; name: string; season: number; episode: number }>(),
  updateVideoTags: vi.fn().mockResolvedValue(undefined),
  batchUpdateTags: vi.fn().mockResolvedValue(undefined),
  confirmPersonName: vi.fn(),
  updateVideoClassification: vi.fn(),
  setVideoCover: vi.fn(),
  createCollection: vi.fn(),
  addToCollection: vi.fn(),
  // A card registers itself with this once the observer reports it on screen;
  // the returned function is the unregister handle.
  registerVisibleDuplicateVideo: vi.fn((_id: string) => () => {}),
}))

// The API surface is a per-key generator: each property is a fresh resolved
// stub, so a test only has to override the call it actually exercises.
const apiStory = vi.hoisted(() => ({
  // The hover preview reads through peekVideoShots only; getVideoShots starts
  // a capture pass on the host, so a hover must never reach it.
  getVideoShots: vi.fn().mockResolvedValue({ shots: [], version: 1, mode: 'random' }),
  peekVideoShots: vi.fn().mockResolvedValue({ shots: [], version: 1, mode: 'random' }),
  getVideoFaces: vi.fn().mockResolvedValue({ faces: [] }),
  generateThumbnail: vi.fn().mockResolvedValue({ generated: true }),
  localClient: false,
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    tags: store.tags,
    seriesInfoByVideoId: store.seriesInfoByVideoId,
    duplicatesByVideoId: {},
    deleteVideos: vi.fn().mockResolvedValue({ deleted: [], kept: [] }),
    refreshVideos: vi.fn().mockResolvedValue(undefined),
    countries: [],
    scenes: [],
    persons: [],
    faceClusters: [],
    addTag: vi.fn(),
    updateTag: vi.fn(),
    updateVideoMeta: vi.fn(),
    batchUpdateMeta: vi.fn(),
    updateVideoTags: store.updateVideoTags,
    batchUpdateTags: store.batchUpdateTags,
    updateVideoClassification: store.updateVideoClassification,
    setVideoCover: store.setVideoCover,
    createCollection: store.createCollection,
    addToCollection: store.addToCollection,
    registerVisibleDuplicateVideo: store.registerVisibleDuplicateVideo,
    collections: [],
    videos: [],
    filteredVideos: [],
  }),
  // The card's narrow subscriptions read their domains directly.
  useCatalog: () => ({ tags: store.tags }),
  useLibraryData: () => ({ seriesInfoByVideoId: store.seriesInfoByVideoId }),
  useStoreActions: () => ({ registerVisibleDuplicateVideo: store.registerVisibleDuplicateVideo }),
}))

vi.mock('@/lib/api', () => ({
  api: new Proxy({}, {
    get: (_target, key: string) => {
      if (key === 'getVideoShots') return apiStory.getVideoShots
      if (key === 'peekVideoShots') return apiStory.peekVideoShots
      if (key === 'getVideoFaces') return apiStory.getVideoFaces
      if (key === 'generateThumbnail') return apiStory.generateThumbnail
      return vi.fn().mockResolvedValue({})
    },
  }),
  ApiError: class extends Error {},
  // A getter, not a value: only the host machine may ask the server to build
  // a missing thumbnail, and a test needs to switch that role on.
  get isLocalClient() { return apiStory.localClient },
  canManage: () => true,
  getThumbnailUrl: (videoId: string, coverVersion?: number) => `/api/thumbnails/${videoId}${coverVersion ? `?v=${coverVersion}` : ''}`,
  getCoverUrl: (videoId: string) => `/api/covers/${videoId}`,
}))

vi.mock('@/lib/remux-progress', () => ({ subscribeRemuxProgress: () => () => {}, resetRemuxProgress: () => {} }))
vi.mock('./ui/toast', () => ({ toast: vi.fn() }))

function video(overrides: Partial<VideoFile> = {}): VideoFile {
  return {
    id: 'v1',
    name: 'Sunrise.mp4',
    path: 'C:\\Media\\Sunrise.mp4',
    folder: 'C:\\Media',
    extension: 'mp4',
    size: 5 * 1024 * 1024,
    lastModified: Date.UTC(2024, 4, 1),
    meta: { height: 720, width: 1280, resolution: '720p', rating: 0, title: undefined },
    tagIds: [],
    watch: { position: 0, watched: false },
    ...overrides,
  } as unknown as VideoFile
}

function renderCard(node: React.ReactNode) {
  return render(<MemoryRouter>{node}</MemoryRouter>)
}

beforeEach(() => {
  vi.clearAllMocks()
  store.tags = []
  store.seriesInfoByVideoId = new Map()
  apiStory.localClient = false
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('VideoCard', () => {
  it('links to the player and names the file with its size and resolution', () => {
    renderCard(<VideoCard video={video()} />)

    expect(screen.getByRole('link', { name: /Sunrise\.mp4/ })).toHaveAttribute('href', '/video/v1')
    expect(screen.getByText('5 MB')).toBeInTheDocument()
    expect(screen.getByText('720p')).toBeInTheDocument()
  })

  it('prefers the metadata title over the filename but keeps the file as the tooltip', () => {
    renderCard(<VideoCard video={video({ meta: { height: 720, width: 1280, title: 'Morning Light' } as VideoFile['meta'] })} />)

    const title = screen.getByRole('link', { name: 'Morning Light' })
    expect(title).toHaveAttribute('title', 'Morning Light (Sunrise.mp4)')
  })

  it('shows the watch-progress line only for a video left mid-way', () => {
    const { rerender } = renderCard(<VideoCard video={video({ watch: { position: 10, duration: 40, watched: false, lastPlayedAt: 0 } })} />)
    expect(screen.getByTitle('Stopped at 0:10')).toBeInTheDocument()

    rerender(
      <MemoryRouter>
        <VideoCard video={video({ watch: { position: 40, duration: 40, watched: true, lastPlayedAt: 0 } })} />
      </MemoryRouter>,
    )
    expect(screen.queryByTitle(/Stopped at/)).not.toBeInTheDocument()
    expect(screen.getByText('Watched')).toBeInTheDocument()
  })

  it('carries the series context into the player link', () => {
    store.seriesInfoByVideoId = new Map([['v1', { key: 'sunrise-series', name: 'Sunrise', season: 1, episode: 2 }]])

    renderCard(<VideoCard video={video()} />)

    // The player chains to the next episode through this query.
    expect(screen.getByRole('link', { name: /Sunrise\.mp4/ })).toHaveAttribute('href', '/video/v1?series=sunrise-series')
    expect(screen.getByText('S1\u00b7E2')).toBeInTheDocument()
  })

  it('renders the tags attached to the video, not the whole tag list', () => {
    store.tags = [
      { id: 't1', name: 'Holiday', color: '#ff8800', createdAt: 1 },
      { id: 't2', name: 'Unused', color: '#00aa88', createdAt: 1 },
    ]
    renderCard(<VideoCard video={video({ tagIds: ['t1'] })} />)

    expect(screen.getByText('Holiday')).toBeInTheDocument()
    expect(screen.queryByText('Unused')).not.toBeInTheDocument()
  })

  it('takes its links out of the tab order in selection mode', () => {
    renderCard(<VideoCard video={video()} nonInteractive />)

    for (const link of screen.getAllByRole('link')) {
      expect(link).toHaveAttribute('tabindex', '-1')
    }
  })

  it('opens the tag dialog from the card', async () => {
    renderCard(<VideoCard video={video()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Edit tags for Sunrise.mp4' }))
    expect(await screen.findByRole('heading', { name: /Assign tags & categories/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close tag dialog' })).toBeInTheDocument()
  })

  it('marks a file ffmpeg cannot decode instead of offering it as playable', () => {
    renderCard(<VideoCard video={video({ meta: { height: 720, width: 1280, undecodable: true, codec: 'hevc' } as VideoFile['meta'] })} />)

    expect(screen.getByText(/CORRUPT/)).toBeInTheDocument()
  })
})

describe('VideoListItem', () => {
  it('renders the compact list row with the same link and metadata', () => {
    renderCard(<VideoListItem video={video()} />)

    expect(screen.getByRole('link', { name: /Sunrise\.mp4/ })).toHaveAttribute('href', '/video/v1')
    expect(screen.getByText('5 MB')).toBeInTheDocument()
  })

  it('does not render again when its parent re-renders with the same props', () => {
    // The grid re-renders its rows on every selection change and scroll; like
    // the card, the list row skips a render that would change nothing.
    // useVideoDevice is called once per render, so it counts them.
    const row = video()
    const renders = vi.spyOn(device, 'useVideoDevice')
    try {
      const { rerender } = renderCard(<VideoListItem video={row} />)
      const afterMount = renders.mock.calls.length

      rerender(<MemoryRouter><VideoListItem video={row} /></MemoryRouter>)
      rerender(<MemoryRouter><VideoListItem video={row} /></MemoryRouter>)

      expect(renders).toHaveBeenCalledTimes(afterMount)

      // A prop that does change still gets there.
      rerender(<MemoryRouter><VideoListItem video={row} nonInteractive /></MemoryRouter>)
      expect(renders).toHaveBeenCalledTimes(afterMount + 1)
    } finally {
      renders.mockRestore()
    }
  })
})

describe('VideoCard dialog exits', () => {
  const openTagDialog = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Edit tags for Sunrise.mp4' }))
    return screen.findByRole('dialog', { name: /Assign tags & categories/ })
  }

  it('closes the tag dialog on Escape, on the backdrop and without leaking its keys', async () => {
    renderCard(<VideoCard video={video()} />)

    const dialog = await openTagDialog()
    // The page behind the dialog owns global shortcuts; the shell must swallow
    // keydown so pressing a key while tagging does not also drive the library.
    const behindTheDialog = vi.fn()
    window.addEventListener('keydown', behindTheDialog)
    fireEvent.keyDown(dialog, { key: 'a' })
    window.removeEventListener('keydown', behindTheDialog)
    expect(behindTheDialog).not.toHaveBeenCalled()

    const cancel = new Event('cancel', { cancelable: true })
    expect(dialog.dispatchEvent(cancel)).toBe(false)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    const again = await openTagDialog()
    fireEvent.click(again)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('recolours a draft tag and abandons it with Cancel edit', async () => {
    renderCard(<VideoCard video={video()} />)

    await openTagDialog()
    await userEvent.click(screen.getByRole('button', { name: 'New tag' }))
    expect(screen.getByText('Create a custom tag')).toBeInTheDocument()

    const colours = screen.getByRole('group', { name: 'Tag color' })
    const green = within(colours).getByRole('button', { name: 'green' })
    await userEvent.click(green)
    expect(green).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    expect(screen.queryByText('Create a custom tag')).not.toBeInTheDocument()
  })

  it('opens and closes the shots strip from the card and from the row', async () => {
    const card = renderCard(<VideoCard video={video()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Shots' }))
    expect(await screen.findByRole('dialog', { name: 'Video shots' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Close shots' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    card.unmount()

    renderCard(<VideoListItem video={video()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Shots' }))
    expect(await screen.findByRole('dialog', { name: 'Video shots' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Close shots' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    const tagDialog = await openTagDialog()
    fireEvent.click(tagDialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})

describe('VideoCard thumbnail pipeline', () => {
  it('mounts an already-cached thumbnail without queueing it again', async () => {    const first = renderCard(<VideoCard video={video({ id: 'cache-1' })} />)
    const img = first.container.querySelector('img')!
    await waitFor(() => expect(img).toHaveAttribute('src', '/api/thumbnails/cache-1'))
    fireEvent.load(img)
    expect(img.className).toContain('opacity-100')
    first.unmount()

    const second = renderCard(<VideoCard video={video({ id: 'cache-1' })} />)
    const cached = second.container.querySelector('img')!
    expect(cached).toHaveAttribute('src', '/api/thumbnails/cache-1')
    expect(cached.className).toContain('opacity-100')
  })

  it('asks the host to build a missing thumbnail, retries once, then gives up', async () => {
    apiStory.localClient = true
    const { container } = renderCard(
      <VideoCard video={video({ id: 'heal-1', meta: { height: 720, width: 1280, cover: { version: 2, shotIndex: 0, shotVersion: 1 } } as VideoFile['meta'] })} />,
    )
    const img = container.querySelector('img')!
    await waitFor(() => expect(img).toHaveAttribute('src', '/api/thumbnails/heal-1?v=2'))

    fireEvent.error(img)
    expect(apiStory.generateThumbnail).toHaveBeenCalledWith('heal-1')
    // The retry reuses the URL with a cache-busting token appended to the
    // existing query string rather than starting a second one.
    await waitFor(() => expect(img).toHaveAttribute('src', '/api/thumbnails/heal-1?v=2&retry=1'))

    // A second failure is terminal: the card only tries generation once per mount.
    fireEvent.error(img)
    await waitFor(() => expect(container.querySelector('img')).toBeNull())
    expect(apiStory.generateThumbnail).toHaveBeenCalledTimes(1)
  })

  it('keeps the placeholder when the shots lookup fails or comes back empty', async () => {
    vi.useFakeTimers()
    apiStory.peekVideoShots.mockRejectedValueOnce(new Error('shots offline'))

    const { container } = renderCard(<VideoCard video={video({ id: 'hover-1' })} />)
    const thumb = container.querySelector('img')!
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    const surface = thumb.parentElement!

    fireEvent.mouseEnter(surface)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })

    expect(apiStory.peekVideoShots).toHaveBeenCalledWith('hover-1')
    expect(container.querySelector('img[src^="/api/shots/"]')).toBeNull()

    // A failed lookup is not remembered, so the next hover reads again; this
    // time the answer is an empty list…
    fireEvent.mouseLeave(surface)
    fireEvent.mouseEnter(surface)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(apiStory.peekVideoShots).toHaveBeenCalledTimes(2)
    expect(container.querySelector('img[src^="/api/shots/"]')).toBeNull()

    // …and that is cached as "no shots": a third hover must not re-request.
    fireEvent.mouseLeave(surface)
    fireEvent.mouseEnter(surface)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(apiStory.peekVideoShots).toHaveBeenCalledTimes(2)
    expect(container.querySelector('img[src^="/api/shots/"]')).toBeNull()
  })

  it('never asks the host to generate screenshots on hover', async () => {
    vi.useFakeTimers()
    apiStory.peekVideoShots.mockRejectedValueOnce(new Error('not generated yet'))

    const { container } = renderCard(<VideoCard video={video({ id: 'hover-3' })} />)
    const thumb = container.querySelector('img')!
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    fireEvent.mouseEnter(thumb.parentElement!)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })

    // The read-only lookup ran and found nothing; the generating request —
    // the one that used to make a hover spawn dozens of ffmpeg processes on
    // the host — was never made, not even as a fallback.
    expect(apiStory.peekVideoShots).toHaveBeenCalledTimes(1)
    expect(apiStory.getVideoShots).not.toHaveBeenCalled()
    expect(container.querySelector('img[src^="/api/shots/"]')).toBeNull()
  })

  it('does not remember a set that another request is still generating', async () => {
    vi.useFakeTimers()
    // jsdom never loads images: resolve the preload on its error path.
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { queueMicrotask(() => this.onerror?.()) }
    })
    apiStory.peekVideoShots.mockResolvedValueOnce({ shots: [], version: 0, mode: null, pending: true })
    const shots = { shots: [{ index: 1, url: '/api/shots/9.jpg' }], version: 1, mode: 'random' }

    const { container } = renderCard(<VideoCard video={video({ id: 'hover-4' })} />)
    const thumb = container.querySelector('img')!
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    const surface = thumb.parentElement!

    fireEvent.mouseEnter(surface)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(container.querySelector('img[src="/api/shots/9.jpg"]')).toBeNull()

    // The pass landed meanwhile: the next hover shows it instead of a "no
    // shots" remembered from the pending answer.
    apiStory.peekVideoShots.mockResolvedValueOnce(shots)
    fireEvent.mouseLeave(surface)
    fireEvent.mouseEnter(surface)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(apiStory.peekVideoShots).toHaveBeenCalledTimes(2)
    expect(container.querySelector('img[src="/api/shots/9.jpg"]')).not.toBeNull()
    expect(apiStory.getVideoShots).not.toHaveBeenCalled()
  })

  it('steps through shots on hover even when the image never fires onload', async () => {
    vi.useFakeTimers()
    // jsdom never loads images: resolve on the error path instead, which is the
    // branch the preview loop has to tolerate.
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) { queueMicrotask(() => this.onerror?.()) }
    })
    apiStory.peekVideoShots.mockResolvedValueOnce({
      shots: [{ index: 0, url: '/api/shots/0.jpg' }, { index: 1, url: '/api/shots/1.jpg' }],
      version: 1,
      mode: 'random',
    })

    const { container } = renderCard(<VideoCard video={video({ id: 'hover-2' })} />)
    const thumb = container.querySelector('img')!
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    const surface = thumb.parentElement!

    fireEvent.mouseEnter(surface)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(container.querySelector('img[src="/api/shots/0.jpg"]')).not.toBeNull()

    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    expect(container.querySelector('img[src="/api/shots/1.jpg"]')).not.toBeNull()

    fireEvent.mouseLeave(surface)
    expect(surface.className).not.toContain('preview-active')
    expect(container.querySelector('img[src="/api/shots/1.jpg"]')).toBeNull()
  })
})

describe('VideoCard duplicate visibility', () => {
  class FakeObserver {
    static last: ((entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>) => void) | null = null
    constructor(callback: (entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>) => void) {
      FakeObserver.last = callback
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  it('registers once while visible and unregisters when it scrolls away', async () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver)
    const unregister = vi.fn()
    store.registerVisibleDuplicateVideo.mockImplementation(() => unregister)

    const { unmount } = renderCard(<VideoCard video={video({ id: 'dup-1' })} />)
    await waitFor(() => expect(FakeObserver.last).not.toBeNull())

    act(() => { FakeObserver.last!([{ isIntersecting: true, intersectionRatio: 0.4 }]) })
    expect(store.registerVisibleDuplicateVideo).toHaveBeenCalledWith('dup-1')

    // Still on screen: the observer fires again on scroll but the handle is
    // already held, so it must not register a second copy.
    act(() => { FakeObserver.last!([{ isIntersecting: true, intersectionRatio: 0.6 }]) })
    expect(store.registerVisibleDuplicateVideo).toHaveBeenCalledTimes(1)

    act(() => { FakeObserver.last!([{ isIntersecting: false, intersectionRatio: 0.6 }]) })
    expect(unregister).toHaveBeenCalledTimes(1)

    unmount()
    expect(unregister).toHaveBeenCalledTimes(1)
  })
})

