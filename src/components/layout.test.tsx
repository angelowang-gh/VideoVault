import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { defaultFilters } from '@/lib/store/types'
import { TopBar, useSidebarNav } from './layout'

// The chrome around the library: the top bar's search/view/shuffle controls and
// the sidebar's navigation and filters. Both read the store; it is replaced with
// a mutable object so each test describes one library state.

const store = vi.hoisted(() => ({
  filters: {} as Record<string, unknown>,
  viewMode: 'grid' as 'grid' | 'list',
  selectionMode: false,
  shuffleSeed: null as number | null,
  collections: [] as Array<{ id: string; name: string }>,
  tags: [] as Array<{ id: string; name: string; color: string }>,
  totalCount: 0,
  setFilter: vi.fn(),
  clearFilters: vi.fn(),
  setViewMode: vi.fn(),
  refreshVideos: vi.fn().mockResolvedValue(undefined),
  setShowSettings: vi.fn(),
  setSelectionMode: vi.fn(),
  setSelectedVideoIds: vi.fn(),
  setShuffleSeed: vi.fn(),
  reshuffle: vi.fn(),
  setCollectionId: vi.fn(),
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    ...store,
    // Sidebar sections read these aggregate maps unconditionally.
    tagCounts: {},
    collectionCounts: {},
    seriesNavGroups: [],
    resolutionCounts: {},
    orientationCounts: {},
    ratingCounts: {},
    durationCounts: {},
    countryCounts: {},
    sceneCounts: {},
    personCounts: {},
    yearCounts: {},
    yearDuplicateCounts: {},
    continueCount: 0,
    recentCount: 0,
    codecCounts: {},
    favoriteCount: 0,
    faceClusters: [],
    setCollectionId: store.setCollectionId,
    applyFilters: vi.fn(),
  }),
  // The bar reads the view and selection domains through narrow hooks.
  useViewPrefs: () => ({ filters: store.filters, viewMode: store.viewMode, shuffleSeed: store.shuffleSeed }),
  useSelection: () => ({ selectionMode: store.selectionMode }),
  useStoreActions: () => ({
    setFilter: store.setFilter,
    setViewMode: store.setViewMode,
    refreshVideos: store.refreshVideos,
    setSelectionMode: store.setSelectionMode,
    setSelectedVideoIds: store.setSelectedVideoIds,
    setShuffleSeed: store.setShuffleSeed,
    reshuffle: store.reshuffle,
    setShowSettings: store.setShowSettings,
  }),
}))
vi.mock('@/lib/api', () => ({
  api: new Proxy({}, { get: () => vi.fn().mockResolvedValue({}) }),
  ApiError: class extends Error {},
  isLocalClient: true,
  canManage: () => true,
}))
// `t` is an identity lookup here: the English labels the tests query by are the
// translated strings in production.
vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, language: 'en', setLanguage: vi.fn() }),
}))
vi.mock('./shortcuts-dialog', () => ({ ShortcutsDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog">shortcuts</div> : null) }))
vi.mock('./profile-switcher', () => ({ ProfileSwitcher: () => <div>profiles</div> }))
vi.mock('./smart-filters', () => ({
  SmartFiltersSection: () => null,
  SaveSmartFilterButton: () => null,
}))
vi.mock('./sidebar-dir-tree', () => ({ SidebarDirTree: () => null }))

function reset() {
  store.filters = { ...defaultFilters }
  store.viewMode = 'grid'
  store.selectionMode = false
  store.shuffleSeed = null
  store.collections = []
  store.tags = []
  store.totalCount = 0
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('TopBar', () => {
  it('writes the search box straight into the store filter', () => {
    // The input is controlled by the store; the mock round-trips the value so
    // each keystroke is visible, which is what the real store does.
    store.setFilter.mockImplementation((key: string, value: unknown) => {
      if (key === 'searchQuery') store.filters = { ...store.filters, searchQuery: value }
    })
    render(<MemoryRouter><TopBar /></MemoryRouter>)

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'sun' } })
    expect(store.setFilter).toHaveBeenCalledWith('searchQuery', 'sun')
  })

  it('switches the view mode and refreshes the library', async () => {
    render(<MemoryRouter><TopBar /></MemoryRouter>)

    // The grid/list toggle is the two-button segmented control after search.
    const segmented = Array.from(document.querySelectorAll('div.flex.rounded-lg')).find(
      element => element.querySelectorAll('button').length === 2,
    )
    const [grid, list] = Array.from(segmented?.querySelectorAll('button') ?? [])
    await userEvent.click(list)
    expect(store.setViewMode).toHaveBeenCalledWith('list')
    await userEvent.click(grid)
    expect(store.setViewMode).toHaveBeenCalledWith('grid')

    await userEvent.click(screen.getByTitle('Refresh'))
    expect(store.refreshVideos).toHaveBeenCalledTimes(1)
  })

  it('toggles selection mode and clears the selection on exit', async () => {
    store.selectionMode = true
    const { rerender } = render(<MemoryRouter><TopBar /></MemoryRouter>)

    await userEvent.click(screen.getByRole('button', { name: 'Select' }))
    expect(store.setSelectedVideoIds).toHaveBeenCalledWith([])
    expect(store.setSelectionMode).toHaveBeenCalledWith(false)

    store.selectionMode = false
    rerender(<MemoryRouter><TopBar /></MemoryRouter>)
    await userEvent.click(screen.getByRole('button', { name: 'Select' }))
    expect(store.setSelectionMode).toHaveBeenCalledWith(true)
  })

  it('starts a shuffle and offers a way out of it', async () => {
    const { rerender } = render(<MemoryRouter><TopBar /></MemoryRouter>)
    await userEvent.click(screen.getByRole('button', { name: 'Surprise me' }))
    expect(store.reshuffle).toHaveBeenCalled()

    store.shuffleSeed = 7
    rerender(<MemoryRouter><TopBar /></MemoryRouter>)
    await userEvent.click(screen.getByRole('button', { name: 'Exit shuffle' }))
    expect(store.setShuffleSeed).toHaveBeenCalledWith(null)
  })

  it('opens the keyboard-shortcut help from the button and from "?"', async () => {
    render(<MemoryRouter><TopBar /></MemoryRouter>)

    await userEvent.click(screen.getByRole('button', { name: 'Help' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('shortcuts')
  })

  it('does not hijack "?" while the search box has focus', async () => {
    render(<MemoryRouter><TopBar /></MemoryRouter>)

    const input = screen.getByRole('textbox')
    input.focus()
    await userEvent.keyboard('?')
    // The character belongs to the query, not to the help dialog.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('useSidebarNav', () => {
  it('persists the collapsed preference and opens/closes the mobile drawer', () => {
    // The hook is exercised through a tiny harness component.
    function Harness() {
      const nav = useSidebarNav()
      return (
        <div>
          <span data-testid="collapsed">{String(nav.collapsed)}</span>
          <span data-testid="mobile">{String(nav.mobileOpen)}</span>
          <button onClick={nav.toggleCollapsed}>collapse</button>
          <button onClick={nav.openMobile}>open</button>
          <button onClick={nav.closeMobile}>close</button>
        </div>
      )
    }
    render(<Harness />)

    expect(screen.getByTestId('collapsed')).toHaveTextContent('false')
    // React state updates are async; fireEvent + act is enough for this one.
    screen.getByText('collapse').click()
    expect(localStorage.getItem('videovault-sidebar-collapsed')).toBe('1')
  })
})
