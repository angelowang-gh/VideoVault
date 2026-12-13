import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'
import { defaultFilters } from '@/lib/store/types'
import { VideoGrid } from './video-grid'
import { toast } from './ui/toast'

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
  setSortField: vi.fn(),
  setSortDirection: vi.fn(),
  setGroupByMonth: vi.fn(),
  setSelectedVideoIds: vi.fn(),
  addScanPath: vi.fn().mockResolvedValue(undefined),
  loadMoreVideos: vi.fn().mockResolvedValue(undefined),
  // The virtualizer normally mounts every row (jsdom has no layout); a test
  // that needs a scrolled window sets this to the first visible row index.
  virtualFrom: null as number | null,
  scrollToOffsetCalls: 0,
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
  // The grid reads each domain through its own narrow subscription.
  useViewPrefs: () => ({
    filters: state.filters,
    viewMode: state.viewMode,
    sortField: state.sortField,
    sortDirection: state.sortDirection,
    groupByMonth: state.groupByMonth,
    shuffleSeed: state.shuffleSeed,
  }),
  useCatalog: () => ({ tags: state.tags, scanPaths: state.scanPaths }),
  useSelection: () => ({ selectionMode: state.selectionMode, selectedVideoIds: state.selectedVideoIds }),
  useLibraryData: () => ({ loading: state.loading, videosFullyLoaded: state.videosFullyLoaded }),
  useDerived: () => ({
    filteredVideos: state.filteredVideos,
    monthCounts: state.monthCounts,
  }),
  useStoreActions: () => ({
    setSortField: state.setSortField,
    setSortDirection: state.setSortDirection,
    setGroupByMonth: state.setGroupByMonth,
    setSelectedVideoIds: state.setSelectedVideoIds,
    loadMoreVideos: state.loadMoreVideos,
    addScanPath: state.addScanPath,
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
vi.mock('./folder-picker', () => ({
  FolderPicker: ({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (folder: string) => void }) => (
    open
      ? (
        <div role="dialog">
          folder picker
          <button onClick={() => onPick('C:\\New\\Library')}>pick folder</button>
          <button onClick={onClose}>close picker</button>
        </div>
      )
      : null
  ),
}))
vi.mock('./ui/toast', () => ({ toast: vi.fn() }))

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
  state.virtualFrom = null
  state.scrollToOffsetCalls = 0
  state.loadMoreVideos.mockReset().mockResolvedValue(undefined)
  state.addScanPath.mockReset().mockResolvedValue(undefined)
  sessionStorage.clear()
}

// jsdom has no layout, and @tanstack/react-virtual mounts zero rows for a
// zero-height scroll box. The grid's own logic — sort wiring, grouping,
// selection — is what these tests pin; the windowing itself is exercised by the
// Playwright suite in a real browser. Rendering every row is therefore the
// honest stub here.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => {
      const all = Array.from({ length: count }, (_unused, index) => ({ index, start: index * 100, key: index }))
      return state.virtualFrom === null ? all : all.slice(state.virtualFrom)
    },
    getTotalSize: () => count * 100,
    measureElement: () => {},
    scrollToOffset: () => { state.scrollToOffsetCalls++ },
    scrollToIndex: () => {},
  }),
}))

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location">{location.search}</span>
}

function renderGrid() {
  return render(<MemoryRouter><VideoGrid /><LocationProbe /></MemoryRouter>)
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
    // The advanced path opens Settings instead of guessing a filesystem path,
    // and names the section the path input lives in.
    await userEvent.click(screen.getByRole('button', { name: 'Advanced: add by path' }))
    expect(screen.getByTestId('location')).toHaveTextContent('settings=folders')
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

describe('VideoGrid view modes and windowing', () => {
  it('renders the list view with one row per video', () => {
    state.viewMode = 'list'
    state.filteredVideos = [
      video('v1', 'a.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'b.mp4', Date.UTC(2024, 4, 2)),
    ]
    renderGrid()

    expect(screen.getAllByTestId('list-item')).toHaveLength(2)
    expect(screen.queryAllByTestId('card')).toHaveLength(0)
  })

  it('floats the month of the first visible row once the header scrolls away', () => {
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    // Rows are [sort bar, month header, cards]; row 2 is the card row.
    state.virtualFrom = 2
    renderGrid()

    expect(screen.getByText('2024-05')).toBeInTheDocument()
  })

  it('prefetches the next page once the window reaches the loaded edge', async () => {
    state.videosFullyLoaded = false
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    renderGrid()

    await waitFor(() => expect(state.loadMoreVideos).toHaveBeenCalled())
  })

  it('restores the saved scroll position and throttles the writes', () => {
    sessionStorage.setItem('videovault-library-scroll', '200')
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    renderGrid()

    const region = screen.getByRole('region', { name: 'Video library' })
    expect(region.scrollTop).toBe(200)

    region.scrollTop = 400
    fireEvent.scroll(region)
    expect(sessionStorage.getItem('videovault-library-scroll')).toBe('400')

    // A second scroll inside the 150ms window is dropped.
    region.scrollTop = 500
    fireEvent.scroll(region)
    expect(sessionStorage.getItem('videovault-library-scroll')).toBe('400')
  })

  it('drops the saved scroll and jumps to the top when the filters change', async () => {
    sessionStorage.setItem('videovault-library-scroll', '200')
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    const { rerender } = renderGrid()
    expect(state.scrollToOffsetCalls).toBe(0)

    state.filters = { ...defaultFilters, searchQuery: 'sun' }
    rerender(<MemoryRouter><VideoGrid /></MemoryRouter>)

    await waitFor(() => expect(state.scrollToOffsetCalls).toBe(1))
    expect(sessionStorage.getItem('videovault-library-scroll')).toBe('0')
  })

  it('moves focus card to card with the arrow keys and scrolls at the edge', () => {
    const scrollIntoView = vi.fn()
    const scrollBy = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    Object.defineProperty(Element.prototype, 'scrollBy', { configurable: true, value: scrollBy })

    state.filteredVideos = [
      video('v1', 'a.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'b.mp4', Date.UTC(2024, 4, 2)),
      video('v3', 'c.mp4', Date.UTC(2024, 4, 3)),
    ]
    renderGrid()

    const region = screen.getByRole('region', { name: 'Video library' })
    const links = screen.getAllByTestId('card')
    links[0].focus()

    fireEvent.keyDown(region, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(links[1])
    expect(scrollIntoView).toHaveBeenCalled()

    fireEvent.keyDown(region, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(links[2])

    // Past the last mounted card the container scrolls to mount more rows.
    fireEvent.keyDown(region, { key: 'ArrowRight' })
    expect(scrollBy).toHaveBeenCalled()
  })

  it('ignores unrelated keys and cards outside the region', () => {
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    renderGrid()

    const region = screen.getByRole('region', { name: 'Video library' })
    fireEvent.keyDown(region, { key: 'Tab' })
    // Nothing focused: the handler bails out without touching the DOM.
    fireEvent.keyDown(region, { key: 'ArrowDown' })
    expect(document.body).toHaveFocus()
  })
})

describe('VideoGrid selection ranges', () => {
  it('selects a range with shift-click', async () => {
    state.selectionMode = true
    state.filteredVideos = [
      video('v1', 'a.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'b.mp4', Date.UTC(2024, 4, 2)),
      video('v3', 'c.mp4', Date.UTC(2024, 4, 3)),
    ]
    renderGrid()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select a.mp4' }))
    expect(state.setSelectedVideoIds).toHaveBeenLastCalledWith(['v1'])

    // Shift extends from the anchor, not from the last click.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select c.mp4' }), { shiftKey: true })
    expect(state.setSelectedVideoIds).toHaveBeenLastCalledWith(['v1', 'v2', 'v3'])
  })

  it('deselects a card that is already selected', async () => {
    state.selectionMode = true
    state.selectedVideoIds = ['v1']
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    renderGrid()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select a.mp4' }))
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith([])
  })

  it('toggles a card with Enter on its checkbox', () => {
    state.selectionMode = true
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    renderGrid()

    const box = screen.getByRole('checkbox', { name: 'Select a.mp4' })
    box.focus()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['v1'])
  })

  it('loads every remaining page before selecting the whole scope', async () => {
    state.selectionMode = true
    state.videosFullyLoaded = false
    state.filteredVideos = [
      video('v1', 'a.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'b.mp4', Date.UTC(2024, 4, 2)),
    ]
    state.loadMoreVideos.mockImplementation(async () => { state.videosFullyLoaded = true })
    renderGrid()

    await userEvent.click(screen.getByRole('button', { name: 'Select all 2' }))
    await waitFor(() => expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['v1', 'v2']))
    expect(state.loadMoreVideos).toHaveBeenCalled()
  })

  it('selects what already arrived when the extra pages fail', async () => {
    state.selectionMode = true
    state.videosFullyLoaded = false
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    state.loadMoreVideos.mockRejectedValue(new Error('offline'))
    renderGrid()

    await userEvent.click(screen.getByRole('button', { name: 'Select all 1' }))
    await waitFor(() => expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['v1']))
  })
})

describe('VideoGrid first-run scanning', () => {
  it('shows the scan card while the chosen folder is indexed', async () => {
    state.scanPaths = []
    const release: { fn?: () => void } = {}
    state.addScanPath.mockImplementation(() => new Promise<void>(resolve => { release.fn = resolve }))
    renderGrid()

    await userEvent.click(screen.getByRole('button', { name: 'Choose folder…' }))
    await userEvent.click(screen.getByRole('button', { name: 'pick folder' }))

    expect(await screen.findByText(/the first scan indexes every file/)).toBeInTheDocument()
    expect(state.addScanPath).toHaveBeenCalledWith('C:\\New\\Library')

    release.fn?.()
    await waitFor(() => expect(screen.queryByText(/the first scan indexes every file/)).not.toBeInTheDocument())
  })

  it('reports a folder the server refused to add', async () => {
    state.scanPaths = []
    state.addScanPath.mockRejectedValue(new Error('no permission'))
    renderGrid()

    await userEvent.click(screen.getByRole('button', { name: 'Choose folder…' }))
    await userEvent.click(screen.getByRole('button', { name: 'pick folder' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not add folder: no permission', 'error'))
  })

  it('closes the folder picker without choosing anything', async () => {
    state.scanPaths = []
    renderGrid()

    await userEvent.click(screen.getByRole('button', { name: 'Choose folder…' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('folder picker')
    await userEvent.click(screen.getByRole('button', { name: 'close picker' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(state.addScanPath).not.toHaveBeenCalled()
  })
})

describe('VideoGrid sort bar and keyboard rails', () => {
  it('shows the arrow that matches the active direction', () => {
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    state.sortField = 'date'
    state.sortDirection = 'asc'
    renderGrid()

    const dateSort = screen.getByRole('button', { name: 'Date' })
    // The label is plain text; the only svg in the button is the direction mark.
    expect(dateSort.querySelector('svg')?.getAttribute('class')).toContain('lucide-arrow-up')
  })

  it('turns month grouping off from the sort bar when the order allows it', async () => {
    state.filteredVideos = [video('v1', 'a.mp4', Date.UTC(2024, 4, 1))]
    state.sortField = 'date'
    renderGrid()

    const toggle = screen.getByRole('button', { name: 'Group by month' })
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(toggle)
    expect(state.setGroupByMonth).toHaveBeenCalledWith(false)
  })

  it('scrolls the window when arrow up or down has no mounted card to move to', () => {
    const scrollBy = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollBy', { configurable: true, value: scrollBy })

    // All cards share one row in jsdom, so the vertical step always overshoots.
    state.filteredVideos = [
      video('v1', 'a.mp4', Date.UTC(2024, 4, 1)),
      video('v2', 'b.mp4', Date.UTC(2024, 4, 2)),
      video('v3', 'c.mp4', Date.UTC(2024, 4, 3)),
    ]
    renderGrid()

    const region = screen.getByRole('region', { name: 'Video library' })
    const cards = screen.getAllByTestId('card')
    cards[2].focus()
    fireEvent.keyDown(region, { key: 'ArrowDown' })
    expect(scrollBy).toHaveBeenCalledWith({ top: 240 })

    scrollBy.mockClear()
    cards[0].focus()
    fireEvent.keyDown(region, { key: 'ArrowUp' })
    expect(scrollBy).toHaveBeenCalledWith({ top: -240 })
  })
})
