import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'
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
    registerVisibleDuplicateVideo: () => () => {},
    collections: [],
    videos: [],
    filteredVideos: [],
  }),
}))

vi.mock('@/lib/api', () => ({
  api: new Proxy({}, { get: () => vi.fn().mockResolvedValue({}) }),
  ApiError: class extends Error {},
  isLocalClient: false,
  canManage: () => true,
  getThumbnailUrl: (videoId: string) => `/api/thumbnails/${videoId}`,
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
})

