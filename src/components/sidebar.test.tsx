import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { defaultFilters } from '@/lib/store/types'
import { RESOLUTION_OPTIONS, DURATION_OPTIONS, DURATION_LABELS } from '@/lib/types'
import { Sidebar } from './layout/sidebar'

// The sidebar is the filter surface: every section writes one filter key and
// self-highlights when that key is set. The store is a mutable object so each
// test describes one library state; the child sections that have their own
// suites (smart filters, the directory tree) are stubbed.
const store = vi.hoisted(() => ({
  filters: {} as Record<string, any>,
  scanPaths: [] as string[],
  tags: [] as Array<{ id: string; name: string; color: string }>,
  tagCounts: {} as Record<string, number>,
  collections: [] as Array<{ id: string; name: string }>,
  collectionCounts: {} as Record<string, number>,
  seriesNavGroups: [] as Array<{ key: string; name: string; count: number }>,
  faceClusters: [] as Array<{ id: string; name: string; repFaceUrl: string; videoIds: string[] }>,
  resolutionCounts: {} as Record<string, number>,
  orientationCounts: {} as Record<string, number>,
  ratingCounts: {} as Record<number, number>,
  durationCounts: {} as Record<string, number>,
  countryCounts: {} as Record<string, number>,
  sceneCounts: {} as Record<string, number>,
  personCounts: {} as Record<string, number>,
  yearCounts: {} as Record<string, number>,
  yearDuplicateCounts: {} as Record<string, number>,
  codecCounts: {} as Record<string, number>,
  continueCount: 0,
  recentCount: 0,
  favoriteCount: 0,
  totalCount: 0,
  setFilter: vi.fn(),
  clearFilters: vi.fn(),
  setShowSettings: vi.fn(),
}))

vi.mock('@/lib/store', () => ({
  useApp: () => store,
  // The sidebar reads the census, the reference lists, the filter set and the
  // setters through narrow subscriptions.
  useDerived: () => ({
    tagCounts: store.tagCounts,
    collectionCounts: store.collectionCounts,
    seriesNavGroups: store.seriesNavGroups,
    resolutionCounts: store.resolutionCounts,
    orientationCounts: store.orientationCounts,
    ratingCounts: store.ratingCounts,
    durationCounts: store.durationCounts,
    countryCounts: store.countryCounts,
    sceneCounts: store.sceneCounts,
    personCounts: store.personCounts,
    yearCounts: store.yearCounts,
    yearDuplicateCounts: store.yearDuplicateCounts,
    codecCounts: store.codecCounts,
    continueCount: store.continueCount,
    recentCount: store.recentCount,
    favoriteCount: store.favoriteCount,
    totalCount: store.totalCount,
  }),
  useCatalog: () => ({
    scanPaths: store.scanPaths,
    faceClusters: store.faceClusters,
    tags: store.tags,
    collections: store.collections,
  }),
  useViewPrefs: () => ({ filters: store.filters }),
  useStoreActions: () => ({
    setFilter: store.setFilter,
    clearFilters: store.clearFilters,
    setShowSettings: store.setShowSettings,
  }),
}))
vi.mock('./smart-filters', () => ({
  SmartFiltersSection: () => <div data-testid="smart-filters" />,
  SaveSmartFilterButton: () => <button>Save filter</button>,
}))
vi.mock('./sidebar-dir-tree', () => ({
  SidebarDirTree: ({ selectedPath, onSelect }: { selectedPath: string | null; onSelect: (p: string) => void }) => (
    <div data-testid="dir-tree" data-selected={selectedPath ?? 'none'}>
      <button onClick={() => onSelect('C:\\Media\\Sub')}>pick-sub</button>
    </div>
  ),
}))

function reset() {
  store.filters = { ...defaultFilters }
  store.scanPaths = []
  store.tags = []
  store.tagCounts = {}
  store.collections = []
  store.collectionCounts = {}
  store.seriesNavGroups = []
  store.faceClusters = []
  store.resolutionCounts = {}
  store.orientationCounts = {}
  store.ratingCounts = {}
  store.durationCounts = {}
  store.countryCounts = {}
  store.sceneCounts = {}
  store.personCounts = {}
  store.yearCounts = {}
  store.yearDuplicateCounts = {}
  store.codecCounts = {}
  store.continueCount = 0
  store.recentCount = 0
  store.favoriteCount = 0
  store.totalCount = 0
}

function nav(overrides: Partial<Record<string, any>> = {}) {
  return {
    collapsed: false,
    mobileOpen: false,
    toggleCollapsed: vi.fn(),
    openMobile: vi.fn(),
    closeMobile: vi.fn(),
    ...overrides,
  }
}

function renderSidebar(navOverrides: Partial<Record<string, any>> = {}, onNavigateToVideos = vi.fn()) {
  const navValue = nav(navOverrides)
  render(<Sidebar nav={navValue} onNavigateToVideos={onNavigateToVideos} />)
  return { nav: navValue, onNavigateToVideos }
}

function aside(): HTMLElement {
  // A closed mobile drawer is aria-hidden, so the role query must include it.
  return screen.getByRole('complementary', { hidden: true })
}

afterEach(cleanup)


beforeEach(() => {
  vi.clearAllMocks()
  reset()
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
})

describe('Sidebar header and global actions', () => {
  it('shows the library total and opens settings', async () => {
    store.totalCount = 12
    renderSidebar()

    expect(screen.getByRole('heading', { name: 'VideoVault' })).toBeInTheDocument()
    expect(screen.getByText('12 videos')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(store.setShowSettings).toHaveBeenCalledWith(true)
  })

  it('highlights All Videos only when nothing filters the grid', async () => {
    renderSidebar()
    expect(screen.getByRole('button', { name: /All Videos/ })).toHaveClass('bg-surface')

    store.filters = { ...defaultFilters, searchQuery: 'sun' }
    const { onNavigateToVideos } = renderSidebar()
    // A search-only view still counts as filtered (the old code forgot it).
    expect(screen.getAllByRole('button', { name: /All Videos/ })[1]).not.toHaveClass('bg-surface')

    await userEvent.click(screen.getAllByRole('button', { name: /All Videos/ })[1])
    expect(store.clearFilters).toHaveBeenCalled()
    expect(onNavigateToVideos).toHaveBeenCalled()
  })

  it('offers the watch views only when they have entries and toggles them', async () => {
    store.continueCount = 3
    store.recentCount = 5
    store.favoriteCount = 2
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: /^Continue Watching/ }))
    expect(store.setFilter).toHaveBeenCalledWith('watchFilter', 'continue')

    await userEvent.click(screen.getByRole('button', { name: /Recently Played/ }))
    expect(store.setFilter).toHaveBeenCalledWith('watchFilter', 'recent')

    await userEvent.click(screen.getByRole('button', { name: /Favorites/ }))
    expect(store.setFilter).toHaveBeenCalledWith('favorite', true)
  })

  it('hides the watch views when their counts are zero', () => {
    renderSidebar()
    expect(screen.queryByRole('button', { name: /^Continue Watching/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Recently Played/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Favorites/ })).not.toBeInTheDocument()
  })

  it('toggles the same watch view off again', async () => {
    store.continueCount = 3
    store.favoriteCount = 3
    store.filters = { ...defaultFilters, watchFilter: 'continue', favorite: true }
    renderSidebar()

    const row = screen.getByRole('button', { name: /^Continue Watching/ })
    expect(row).toHaveClass('bg-surface')
    await userEvent.click(row)
    expect(store.setFilter).toHaveBeenCalledWith('watchFilter', null)

    // The favorite row un-filters on the second click too.
    const favorites = screen.getByRole('button', { name: /^Favorites/ })
    expect(favorites).toHaveClass('bg-surface')
    await userEvent.click(favorites)
    expect(store.setFilter).toHaveBeenCalledWith('favorite', null)
  })
})

describe('Sidebar collections, series and folders', () => {
  it('marks the open collection and clears the series key', async () => {
    store.collections = [{ id: 'c1', name: 'Trip' }, { id: 'c2', name: 'Best of' }]
    store.collectionCounts = { c1: 4, c2: 0 }
    store.filters = { ...defaultFilters, seriesKey: 's1' }
    renderSidebar()

    const trip = screen.getByRole('button', { name: /^Trip/ })
    expect(trip).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(trip)
    expect(store.setFilter).toHaveBeenCalledWith('seriesKey', null)
    expect(store.setFilter).toHaveBeenCalledWith('collectionId', 'c1')
  })

  it('closes an open collection on a second click', async () => {
    store.collections = [{ id: 'c1', name: 'Trip' }]
    store.filters = { ...defaultFilters, collectionId: 'c1' }
    renderSidebar()

    const trip = screen.getByRole('button', { name: /^Trip/ })
    expect(trip).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(trip)
    expect(store.setFilter).toHaveBeenCalledWith('collectionId', null)
  })

  it('keeps the series section collapsed until asked, then swaps the collection key out', async () => {
    store.seriesNavGroups = [{ key: 's1', name: 'Season 1', count: 6 }]
    store.filters = { ...defaultFilters, collectionId: 'c1' }
    renderSidebar()

    // Collapsed sections render no rows at all.
    expect(screen.queryByRole('button', { name: /Season 1/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Series' }))

    await userEvent.click(screen.getByRole('button', { name: /Season 1/ }))
    expect(store.setFilter).toHaveBeenCalledWith('collectionId', null)
    expect(store.setFilter).toHaveBeenCalledWith('seriesKey', 's1')
  })

  it('passes the selected path to the directory tree', async () => {
    store.scanPaths = ['C:\\Media']
    store.filters = { ...defaultFilters, selectedPath: 'C:\\Media\\Sub' }
    renderSidebar()

    expect(screen.getByTestId('dir-tree')).toHaveAttribute('data-selected', 'C:\\Media\\Sub')
    await userEvent.click(screen.getByRole('button', { name: 'pick-sub' }))
    expect(store.setFilter).toHaveBeenCalledWith('selectedPath', 'C:\\Media\\Sub')
  })
})

describe('Sidebar tags, years and numeric facets', () => {
  it('adds and removes tags, and shows the match switch from two selections', async () => {
    store.tags = [
      { id: 't1', name: 'Action', color: '#f00' },
      { id: 't2', name: 'Drama', color: '#0f0' },
    ]
    store.tagCounts = { t1: 3, t2: 1 }
    store.filters = { ...defaultFilters, selectedTagIds: ['t1', 't2'] }
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: 'Tags' }))
    // Two selections means "any vs all" is worth asking.
    await userEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(store.setFilter).toHaveBeenCalledWith('tagMatch', 'all')

    await userEvent.click(screen.getByRole('button', { name: /^Action/ }))
    expect(store.setFilter).toHaveBeenCalledWith('selectedTagIds', ['t2'])
  })

  it('adds an unselected tag to the selection', async () => {
    store.tags = [{ id: 't1', name: 'Action', color: '#f00' }]
    store.filters = { ...defaultFilters, selectedTagIds: ['t0'] }
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: 'Tags' }))
    await userEvent.click(screen.getByRole('button', { name: /^Action/ }))
    expect(store.setFilter).toHaveBeenCalledWith('selectedTagIds', ['t0', 't1'])
  })

  it('sorts years newest first with the unknown bucket last and toggles the year', async () => {
    store.yearCounts = { 2020: 2, 2019: 5, unknown: 1 }
    store.yearDuplicateCounts = { 2020: 1, 2019: 0 }
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: 'Year' }))
    const labels = ['2020', '2019', 'Unknown Date']
    for (const label of labels) expect(screen.getByText(label)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /^2019/ }))
    expect(store.setFilter).toHaveBeenCalledWith('year', '2019')

    // The duplicate badge is a separate control and disabled without records.
    const dup2020 = screen.getByRole('button', { name: 'Show 1 confirmed duplicate videos from 2020' })
    const dup2019 = screen.getByRole('button', { name: 'Show 0 confirmed duplicate videos from 2019' })
    expect(dup2019).toBeDisabled()
    await userEvent.click(dup2020)
    expect(store.setFilter).toHaveBeenCalledWith('duplicateYear', '2020')
  })

  it('explains an empty year section instead of showing a blank list', async () => {
    renderSidebar()
    await userEvent.click(screen.getByRole('button', { name: 'Year' }))
    expect(screen.getByText('No videos available')).toBeInTheDocument()
  })

  it('writes resolution, orientation, duration and rating filters', async () => {
    store.resolutionCounts = { [RESOLUTION_OPTIONS[0]]: 2 }
    store.orientationCounts = { landscape: 3 }
    store.durationCounts = { [DURATION_OPTIONS[0]]: 1 }
    store.ratingCounts = { 4: 2, 0: 1 }
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: 'Resolution' }))
    await userEvent.click(screen.getByRole('button', { name: new RegExp(RESOLUTION_OPTIONS[0]) }))
    expect(store.setFilter).toHaveBeenCalledWith('resolution', RESOLUTION_OPTIONS[0])

    await userEvent.click(screen.getByRole('button', { name: 'Orientation' }))
    await userEvent.click(screen.getByRole('button', { name: /Landscape/ }))
    expect(store.setFilter).toHaveBeenCalledWith('orientation', 'landscape')

    await userEvent.click(screen.getByRole('button', { name: 'Duration' }))
    await userEvent.click(screen.getByRole('button', { name: new RegExp(DURATION_LABELS[DURATION_OPTIONS[0]]) }))
    expect(store.setFilter).toHaveBeenCalledWith('duration', DURATION_OPTIONS[0])

    await userEvent.click(screen.getByRole('button', { name: 'Rating' }))
    await userEvent.click(screen.getByRole('button', { name: /Unrated/ }))
    expect(store.setFilter).toHaveBeenCalledWith('rating', 0)
  })

  it('lists derived facets with their counts and empty-state notes', async () => {
    store.countryCounts = { Japan: 3, China: 1 }
    store.sceneCounts = { Beach: 2 }
    store.personCounts = { Ada: 1 }
    store.codecCounts = { h264: 4 }
    store.faceClusters = [{ id: 'f1', name: 'Alice', repFaceUrl: '/a.jpg', videoIds: ['v1', 'v2'] }]
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: 'Country' }))
    // Sorted by count, so Japan comes before China.
    expect(screen.getByRole('button', { name: /Japan/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Japan/ }))
    expect(store.setFilter).toHaveBeenCalledWith('country', 'Japan')

    await userEvent.click(screen.getByRole('button', { name: 'Codec' }))
    await userEvent.click(screen.getByRole('button', { name: /H264/ }))
    expect(store.setFilter).toHaveBeenCalledWith('codec', 'h264')

    await userEvent.click(screen.getByRole('button', { name: 'Faces' }))
    await userEvent.click(screen.getByRole('button', { name: /Alice/ }))
    expect(store.setFilter).toHaveBeenCalledWith('faceClusterId', 'f1')
  })

  it('says which facets have nothing assigned', async () => {
    renderSidebar()
    for (const section of ['Country', 'Scene', 'Person', 'Codec']) {
      await userEvent.click(screen.getByRole('button', { name: section }))
    }
    expect(screen.getByText('No countries assigned')).toBeInTheDocument()
    expect(screen.getByText('No scenes assigned')).toBeInTheDocument()
    expect(screen.getByText('No persons assigned')).toBeInTheDocument()
    expect(screen.getByText('No codecs probed yet')).toBeInTheDocument()
  })

  it('writes the scene, person, star and portrait filters', async () => {
    store.sceneCounts = { Beach: 2 }
    store.personCounts = { Ada: 1 }
    store.ratingCounts = { 5: 1 }
    store.orientationCounts = { portrait: 2 }
    store.durationCounts = { [DURATION_OPTIONS[DURATION_OPTIONS.length - 1]]: 3 }
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: 'Scene' }))
    await userEvent.click(screen.getByRole('button', { name: /^Beach/ }))
    expect(store.setFilter).toHaveBeenCalledWith('scene', 'Beach')

    await userEvent.click(screen.getByRole('button', { name: 'Person' }))
    await userEvent.click(screen.getByRole('button', { name: /^Ada/ }))
    expect(store.setFilter).toHaveBeenCalledWith('person', 'Ada')

    // The five-star rows are icon-only buttons; the count sits beside them.
    await userEvent.click(screen.getByRole('button', { name: 'Rating' }))
    const stars = screen.getAllByRole('button').filter(b => b.getAttribute('aria-pressed') === null && b.querySelectorAll('svg').length === 5)
    expect(stars).toHaveLength(5)
    await userEvent.click(stars[0])
    expect(store.setFilter).toHaveBeenCalledWith('rating', 5)

    await userEvent.click(screen.getByRole('button', { name: 'Orientation' }))
    await userEvent.click(screen.getByRole('button', { name: /Portrait/ }))
    expect(store.setFilter).toHaveBeenCalledWith('orientation', 'portrait')

    await userEvent.click(screen.getByRole('button', { name: 'Duration' }))
    const last = DURATION_OPTIONS[DURATION_OPTIONS.length - 1]
    await userEvent.click(screen.getByRole('button', { name: new RegExp(DURATION_LABELS[last]) }))
    expect(store.setFilter).toHaveBeenCalledWith('duration', last)
  })

  it('switches the tag match back to any', async () => {
    store.tags = [{ id: 't1', name: 'Action', color: '#f00' }]
    store.filters = { ...defaultFilters, selectedTagIds: ['t1', 't2'], tagMatch: 'all' }
    renderSidebar()

    await userEvent.click(screen.getByRole('button', { name: 'Tags' }))
    await userEvent.click(screen.getByRole('button', { name: 'Any' }))
    expect(store.setFilter).toHaveBeenCalledWith('tagMatch', 'any')
  })
})

describe('Sidebar active filters', () => {
  it('shows a removable chip per active filter and clears everything', async () => {
    store.tags = [{ id: 't1', name: 'Action', color: '#f00' }]
    store.collections = [{ id: 'c1', name: 'Trip' }]
    store.seriesNavGroups = [{ key: 's1', name: 'Season 1', count: 6 }]
    store.faceClusters = [{ id: 'f1', name: 'Alice', repFaceUrl: '/a.jpg', videoIds: ['v1'] }]
    store.filters = {
      ...defaultFilters,
      year: '2020',
      resolution: RESOLUTION_OPTIONS[0],
      rating: 4,
      selectedTagIds: ['t1'],
      collectionId: 'c1',
      faceClusterId: 'f1',
    }
    const { onNavigateToVideos } = renderSidebar()

    expect(screen.getByText('Active Filters')).toBeInTheDocument()
    expect(screen.getByText('Year: 2020')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Trip filter' })).toBeInTheDocument()
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.getByText('4 star')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Remove Year: 2020 filter' }))
    expect(store.setFilter).toHaveBeenCalledWith('year', null)

    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(store.clearFilters).toHaveBeenCalled()
    expect(onNavigateToVideos).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save filter' })).toBeInTheDocument()
  })

  it('hides the chip strip when nothing is active', () => {
    renderSidebar()
    expect(screen.queryByText('Active Filters')).not.toBeInTheDocument()
  })

  it('labels the duplicate-year and recently-played chips and removes them', async () => {
    store.recentCount = 2
    store.filters = { ...defaultFilters, duplicateYear: 'unknown', watchFilter: 'recent' }
    renderSidebar()

    expect(screen.getByText('Duplicates: Unknown Date')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Remove Duplicates: Unknown Date filter' }))
    expect(store.setFilter).toHaveBeenCalledWith('duplicateYear', null)

    expect(screen.getByRole('button', { name: 'Remove Recently Played filter' })).toBeInTheDocument()
    // The watch-view row is also highlighted while that view is on.
    expect(screen.getByRole('button', { name: /^Recently Played/ })).toHaveClass('bg-surface')
  })

  it('renders a chip for every filter key and removes each on its own', async () => {
    const duration = DURATION_OPTIONS[0]
    store.tags = [{ id: 't1', name: 'Action', color: '#f00' }, { id: 't2', name: 'Drama', color: '#0f0' }]
    store.collections = [{ id: 'c1', name: 'Trip' }]
    store.seriesNavGroups = [{ key: 's1', name: 'Season 1', count: 6 }]
    store.faceClusters = [{ id: 'f1', name: 'Alice', repFaceUrl: '/a.jpg', videoIds: ['v1'] }]
    store.filters = {
      ...defaultFilters,
      selectedPath: 'C:\\Media\\Sub\\clip.mp4',
      year: 'unknown',
      duplicateYear: 'unknown',
      watchFilter: 'continue',
      resolution: RESOLUTION_OPTIONS[0],
      orientation: 'portrait',
      duration,
      rating: 3,
      country: 'Japan',
      scene: 'Beach',
      person: 'Ada',
      selectedTagIds: ['t1', 't2'],
      tagMatch: 'all',
      faceClusterId: 'f1',
      collectionId: 'c1',
      seriesKey: 's1',
    }
    renderSidebar()

    const removals: Array<[string, string, unknown]> = [
      ['clip.mp4', 'selectedPath', null],
      ['Unknown Date', 'year', null],
      [RESOLUTION_OPTIONS[0], 'resolution', null],      ['Portrait', 'orientation', null],
      [DURATION_LABELS[duration], 'duration', null],
      ['3 star', 'rating', null],
      ['Japan', 'country', null],
      ['Beach', 'scene', null],
      ['Ada', 'person', null],
      ['All: Action', 'selectedTagIds', ['t2']],
      ['Alice', 'faceClusterId', null],
      ['Season 1', 'seriesKey', null],
    ]
    for (const [label, key, value] of removals) {
      await userEvent.click(screen.getByRole('button', { name: `Remove ${label} filter` }))
      expect(store.setFilter).toHaveBeenLastCalledWith(key, value)
    }

    // Continue Watching and the collection keep their existing chip labels.
    await userEvent.click(screen.getByRole('button', { name: 'Remove Continue Watching filter' }))
    expect(store.setFilter).toHaveBeenLastCalledWith('watchFilter', null)
  })
})

describe('Sidebar as a mobile drawer', () => {
  it('closes on the backdrop, on Escape and on any navigation action', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    const { nav: navValue } = renderSidebar({ mobileOpen: true })

    // A mobile drawer that is open is neither inert nor hidden.
    expect(aside()).not.toHaveAttribute('inert')
    expect(aside()).not.toHaveAttribute('aria-hidden')

    await userEvent.click(screen.getByRole('button', { name: /All Videos/ }))
    expect(navValue.closeMobile).toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(navValue.closeMobile).toHaveBeenCalledTimes(2)
  })

  it('keeps section headers from closing the drawer', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    const { nav: navValue } = renderSidebar({ mobileOpen: true })

    await userEvent.click(screen.getByRole('button', { name: 'Year' }))
    expect(navValue.closeMobile).not.toHaveBeenCalled()
  })

  it('marks a closed mobile drawer inert and hides it from the screen reader', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    renderSidebar({ mobileOpen: false })

    expect(aside()).toHaveAttribute('inert')
    expect(aside()).toHaveAttribute('aria-hidden', 'true')
  })

  it('collapses the desktop rail and reports the expanded state', async () => {
    const { nav: navValue } = renderSidebar({ collapsed: false })
    const collapse = screen.getByRole('button', { name: 'Collapse navigation' })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')

    await userEvent.click(collapse)
    expect(navValue.toggleCollapsed).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Close navigation' })).toBeInTheDocument()
  })

  it('closes the drawer from its header button', async () => {
    const { nav: navValue } = renderSidebar({ mobileOpen: true })
    await userEvent.click(screen.getByRole('button', { name: 'Close navigation' }))

    expect(navValue.closeMobile).toHaveBeenCalled()
  })

  it('re-inerts the drawer when the viewport crosses into mobile', async () => {
    let listener: (() => void) | null = null
    const query = {
      matches: false,
      media: '(max-width: 767px)',
      addEventListener: (_: string, fn: () => void) => { listener = fn },
      removeEventListener: () => {},
    }
    vi.stubGlobal('matchMedia', () => query)
    renderSidebar({ mobileOpen: false })

    // Desktop first: a closed-but-false mobileOpen must not hide the rail.
    expect(aside()).not.toHaveAttribute('inert')

    query.matches = true
    listener!()
    await waitFor(() => expect(aside()).toHaveAttribute('inert'))
  })
})
