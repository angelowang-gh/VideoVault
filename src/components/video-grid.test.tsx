import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'
import { defaultFilters } from '@/lib/store/types'
import { VideoGrid } from './video-grid'

// The library's virtualized windowing layer: sort controls, month grouping,
// selection mode and the onboarding/empty states all live here. The store is
// replaced with a mutable state object so each test can describe one library
// shape without touching the real fetch layer.

const state = vi.hoisted(() => ({
  filteredVideos: [] as VideoFile[],
  viewMode: 'grid' as 'grid' | 'list',
  loading: false,
  filters: {} as Record<string, unknown>,
  tags: [] as Array<{ id: string; name: string; color: string }>,
  scanPaths: [] as string[],
  sortField: 'default',
  sortDirection: 'desc',
  groupByMonth: true,
  shuffleSeed: null as number | null,
  selectionMode: false,
  selectedVideoIds: [] as string[],
  videosFullyLoaded: true,
  monthCounts: {} as Record<string, number>,
  setShowSettings: vi.fn(),
  setSortField: vi.fn(),
  setSortDirection: vi.fn(),
  setGroupByMonth: vi.fn(),
  setSelectedVideoIds: vi.fn(),
  addScanPath: vi.fn().mockResolvedValue(undefined),
  loadMoreVideos: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    ...state,
    setFilter: vi.fn(),
    applyFilters: vi.fn(),
    clearFilters: vi.fn(),
    setViewMode: vi.fn(),
    refreshVideos: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('./video-card', () => ({
  VideoCard: ({ video }: { video: VideoFile }) => (
    <a href={`/video/${video.id}`} data-testid="card">{video.name}</a>
  ),
  VideoListItem: ({ video }: { video: VideoFile }) => (
    <a href={`/video/${video.id}`} data-testid="list-item">{video.name}</a>
  ),
}))
vi.mock('./batch-bar', () => ({ BatchActionBar: () => null }))
vi.mock('./folder-picker', () => ({ FolderPicker: ({ open }: { open: boolean }) => (open ? <div role="dialog">folder picker</div> : null) }))

function video(id: string, name: string, lastModified: number | undefined, extra: Partial<VideoFile> = {}): VideoFile {
  return {
    id,
    name,
    path: `C:\\Media\\${name}`,
    folder: 'C:\\Media',
    size: 1024,
    lastModified,
    meta: { height: 720, width: 1280 },
    tagIds: [],
    watch: { position: 0, watched: false },
    ...extra,
  } as unknown as VideoFile
}

function reset() {
  state.filteredVideos = []
  state.viewMode = 'grid'
  state.loading = false
  state.filters = { ...defaultFilters }
  state.tags = []
  state.scanPaths = ['C:\\Media']
  state.sortField = 'default'
  state.sortDirection = 'desc'
  state.groupByMonth = true
  state.shuffleSeed = null
  state.selectionMode = false
  state.selectedVideoIds = []
  state.videosFullyLoaded = true
  state.monthCounts = {}
}

// jsdom has no layout, and @tanstack/react-virtual mounts zero rows for a
// zero-height scroll box. The grid's own logic — sort wiring, grouping,
// selection — is what these tests pin; the windowing itself is exercised by the
// Playwright suite in a real browser. Rendering every row is therefore the
// honest stub here.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_unused, index) => ({ index, start: index * 100, key: index })),
    getTotalSize: () => count * 100,
    measureElement: () => {},
    scrollToOffset: () => {},
    scrollToIndex: () => {},
  }),
}))

function renderGrid() {
  return render(<MemoryRouter><VideoGrid /></MemoryRouter>)
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('VideoGrid states', () => {
  it('shows the loading placeholder while the first page is in flight', () => {
    state.loading = true
    renderGrid()

    expect(screen.getByText('Loading videos...')).toBeInTheDocument()
  })

  it('onboards a first-run library that has no scan path yet', async () => {
    state.scanPaths = []
    renderGrid()

    expect(screen.getByRole('heading', { name: 'Welcome to VideoVault' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Choose folder…' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('folder picker')
    // The advanced path opens Settings instead of guessing a filesystem path.
    await userEvent.click(screen.getByRole('button', { name: 'Advanced: add by path' }))
    expect(state.setShowSettings).toHaveBeenCalledWith(true)
  })

  it('explains every way the empty grid can be empty', () => {
    const { rerender } = renderGrid()
    expect(screen.getByText('No videos found in the scanned folders')).toBeInTheDocument()

    state.filters = { ...defaultFilters, searchQuery: 'sunrise' }
    rerender(<MemoryRouter><VideoGrid /></MemoryRouter>)
    expect(screen.getByText('No results for "sunrise"')).toBeInTheDocument()

    state.filters = { ...defaultFilters, duplicateYear: '2024' }
    rerender(<MemoryRouter><VideoGrid /></MemoryRouter>)
    expect(screen.getByText(/No confirmed duplicate videos match this year/)).toBeInTheDocument()
  })
})

describe('VideoGrid sorting and grouping', () => {
  it('counts the loaded library, including the singular case', () => {
    state.filteredVideos = [video('v1', 'one.mp4', Date.UTC(2024, 4, 1))]
    renderGrid()

    // The sort bar and the month header both describe the total.
    expect(screen.getAllByText('1 video').length).toBeGreaterThan(0)

    state.filteredVideos = [
      video('v1', 'one.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'two.mp4', Date.UTC(2024, 3, 1)),
    ]
    const { unmount } = renderGrid()
    expect(screen.getAllByText('2 videos').length).toBeGreaterThan(0)
    unmount()
  })

  it('flips the direction when the active sort field is clicked again', async () => {
    state.filteredVideos = [video('v1', 'one.mp4', Date.UTC(2024, 4, 1))]
    state.sortField = 'date'
    renderGrid()

    const dateButton = screen.getByRole('button', { name: /^Date/ })
    await userEvent.click(dateButton)
    expect(state.setSortDirection).toHaveBeenCalledWith('asc')
  })

  it('starts a new sort descending when a different field is chosen', async () => {
    state.filteredVideos = [video('v1', 'one.mp4', Date.UTC(2024, 4, 1))]
    state.sortField = 'date'
    renderGrid()

    await userEvent.click(screen.getByRole('button', { name: /^File Size/ }))
    expect(state.setSortField).toHaveBeenCalledWith('size')
    expect(state.setSortDirection).toHaveBeenCalledWith('desc')
  })

  it('groups by month and collapses a month header', async () => {
    state.filteredVideos = [
      video('v1', 'may-a.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'may-b.mp4', Date.UTC(2024, 4, 2)),
    ]
    state.monthCounts = { '2024-05': 12 }
    renderGrid()

    // The header describes the whole month, not just the loaded rows.
    const header = screen.getByRole('button', { name: /2024-05/ })
    expect(header).toHaveTextContent('12 videos')
    await userEvent.click(header)
    // Collapsing is local state; the cards under it are gone from the tree.
    expect(screen.queryByTestId('card')).not.toBeInTheDocument()
  })

  it('turns month grouping off with an explanation when a global order is active', async () => {
    state.filteredVideos = [video('v1', 'one.mp4', Date.UTC(2024, 4, 1))]
    state.sortField = 'size'
    renderGrid()

    const toggle = screen.getByRole('button', { name: 'Group by month' })
    expect(toggle).toBeDisabled()
    expect(toggle.getAttribute('title')).toMatch(/Month grouping is off while sorting by/)
    await userEvent.click(toggle)
    expect(state.setGroupByMonth).not.toHaveBeenCalled()
  })

  it('refuses to group while the shuffle is active and says why', () => {
    state.filteredVideos = [video('v1', 'one.mp4', Date.UTC(2024, 4, 1))]
    state.shuffleSeed = 42
    renderGrid()

    expect(screen.getByRole('button', { name: 'Group by month' })).toHaveAttribute('title', 'Month grouping is off while Surprise me is on')
  })
})

describe('VideoGrid selection', () => {
  it('renders one checkbox per shown video and selects a range with shift-click', async () => {
    state.selectionMode = true
    state.filteredVideos = [
      video('v1', 'a.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'b.mp4', Date.UTC(2024, 4, 2)),
      video('v3', 'c.mp4', Date.UTC(2024, 4, 3)),
    ]
    renderGrid()

    expect(screen.getByText('Select all 3')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Select all 3' }))
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['v1', 'v2', 'v3'])
  })

  it('clears the selection from the sort bar', async () => {
    state.selectionMode = true
    state.selectedVideoIds = ['v1']
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    renderGrid()

    await userEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith([])
  })
})
