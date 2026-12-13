import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TopBar } from './topbar'
import type { SidebarNav } from './use-sidebar-nav'

// The bar owns the global search box, the help shortcut, the view-mode toggle
// and the shuffle scope; the store is replaced here so each of them can be
// observed on its own.
const mocks = vi.hoisted(() => ({
  canManage: true,
  filters: { searchQuery: '' } as { searchQuery: string },
  viewMode: 'grid' as 'grid' | 'list',
  selectionMode: false,
  shuffleSeed: null as number | null,
  refreshVideos: vi.fn(),
  setFilter: vi.fn(),
  setViewMode: vi.fn(),
  setShowSettings: vi.fn(),
  setSelectionMode: vi.fn(),
  setSelectedVideoIds: vi.fn(),
  setShuffleSeed: vi.fn(),
  reshuffle: vi.fn(),
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({ setShowSettings: mocks.setShowSettings }),
  // The bar reads the view and selection domains through narrow hooks.
  useViewPrefs: () => ({ filters: mocks.filters, viewMode: mocks.viewMode, shuffleSeed: mocks.shuffleSeed }),
  useSelection: () => ({ selectionMode: mocks.selectionMode }),
  useStoreActions: () => ({
    refreshVideos: mocks.refreshVideos,
    setFilter: mocks.setFilter,
    setViewMode: mocks.setViewMode,
    setShowSettings: mocks.setShowSettings,
    setSelectionMode: mocks.setSelectionMode,
    setSelectedVideoIds: mocks.setSelectedVideoIds,
    setShuffleSeed: mocks.setShuffleSeed,
    reshuffle: mocks.reshuffle,
  }),
}))
vi.mock('@/lib/api', () => ({ get canManage() { return () => mocks.canManage } }))
vi.mock('../shortcuts-dialog', () => ({
  ShortcutsDialog: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? <div data-testid="shortcuts"><button onClick={onClose}>close-help</button></div> : null,
}))
vi.mock('../profile-switcher', () => ({ ProfileSwitcher: () => <div data-testid="profiles" /> }))

function nav(overrides: Partial<SidebarNav> = {}): SidebarNav {
  return {
    collapsed: false,
    openMobile: vi.fn(),
    toggleCollapsed: vi.fn(),
    ...overrides,
  } as SidebarNav
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.canManage = true
  mocks.filters = { searchQuery: '' }
  mocks.viewMode = 'grid'
  mocks.selectionMode = false
  mocks.shuffleSeed = null
  mocks.refreshVideos.mockResolvedValue(undefined)
})

afterEach(cleanup)

describe('TopBar', () => {
  it('opens the help dialog from the tappable button and the ? shortcut', async () => {
    render(<TopBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Help' }))
    expect(screen.getByTestId('shortcuts')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'close-help' }))
    expect(screen.queryByTestId('shortcuts')).not.toBeInTheDocument()

    await userEvent.keyboard('?')
    expect(screen.getByTestId('shortcuts')).toBeInTheDocument()
  })

  it('never hijacks a bare ? typed into a field', async () => {
    render(<TopBar />)
    const search = screen.getByPlaceholderText(/Search — words/)
    await userEvent.click(search)
    await userEvent.keyboard('?')

    expect(screen.queryByTestId('shortcuts')).not.toBeInTheDocument()
    expect(mocks.setFilter).toHaveBeenCalledWith('searchQuery', '?')
  })

  it('opens the help dialog from the syntax button inside the search box', async () => {
    render(<TopBar />)
    await userEvent.click(screen.getByRole('button', { name: 'Search syntax and keyboard shortcuts' }))

    expect(screen.getByTestId('shortcuts')).toBeInTheDocument()
  })

  it('focuses the search box on ctrl+k', async () => {
    render(<TopBar />)
    const search = screen.getByPlaceholderText(/Search — words/)
    expect(search).not.toHaveFocus()

    await userEvent.keyboard('{Control>}k{/Control}')
    expect(search).toHaveFocus()
  })

  it('writes the query straight into the filter', async () => {
    render(<TopBar />)
    await userEvent.type(screen.getByPlaceholderText(/Search — words/), 'n')

    expect(mocks.setFilter).toHaveBeenCalledWith('searchQuery', 'n')
  })

  it('offers the drawer and the reopen control only when the sidebar needs them', async () => {
    const props = nav({ collapsed: true })
    render(<TopBar nav={props} />)

    await userEvent.click(screen.getByRole('button', { name: 'Open navigation' }))
    await userEvent.click(screen.getByRole('button', { name: 'Show navigation' }))
    expect(props.openMobile).toHaveBeenCalledTimes(1)
    expect(props.toggleCollapsed).toHaveBeenCalledTimes(1)
  })

  it('hides the reopen control while the sidebar is expanded', () => {
    render(<TopBar nav={nav()} />)

    expect(screen.getByRole('button', { name: 'Open navigation' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show navigation' })).not.toBeInTheDocument()
  })

  it('spins the refresh button until the reload settles', async () => {
    let settle = () => {}
    mocks.refreshVideos.mockImplementation(() => new Promise<void>(resolve => { settle = resolve }))
    const { container } = render(<TopBar />)

    await userEvent.click(screen.getByTitle('Refresh'))
    expect(mocks.refreshVideos).toHaveBeenCalled()
    expect(container.querySelector('.animate-spin')).not.toBeNull()

    settle()
    await waitFor(() => expect(container.querySelector('.animate-spin')).toBeNull())
  })

  it('toggles selection mode and clears the selection when leaving it', async () => {
    const { rerender } = render(<TopBar />)
    await userEvent.click(screen.getByRole('button', { name: 'Select' }))

    expect(mocks.setSelectionMode).toHaveBeenCalledWith(true)
    expect(mocks.setSelectedVideoIds).not.toHaveBeenCalled()

    mocks.selectionMode = true
    rerender(<TopBar />)
    await userEvent.click(screen.getByRole('button', { name: 'Select' }))

    expect(mocks.setSelectedVideoIds).toHaveBeenCalledWith([])
    expect(mocks.setSelectionMode).toHaveBeenLastCalledWith(false)
  })

  it('hides the manager-only controls for a viewer', () => {
    mocks.canManage = false
    render(<TopBar />)

    expect(screen.queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
  })

  it('switches the view mode', async () => {
    render(<TopBar />)

    // The two mode buttons carry icons only, so they are found by position.
    const [grid, list] = screen.getAllByRole('button').filter(b => b.className.includes('rounded-md p-1.5'))
    await userEvent.click(grid)
    await userEvent.click(list)

    expect(mocks.setViewMode).toHaveBeenNthCalledWith(1, 'grid')
    expect(mocks.setViewMode).toHaveBeenNthCalledWith(2, 'list')
  })

  it('reshuffles and offers an exit once a seed is active', async () => {
    const { rerender } = render(<TopBar />)
    const surprise = screen.getByRole('button', { name: /Surprise me/ })
    expect(surprise).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(surprise)
    expect(mocks.reshuffle).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Exit shuffle' })).not.toBeInTheDocument()

    mocks.shuffleSeed = 7
    rerender(<TopBar />)
    expect(screen.getByRole('button', { name: /Surprise me/ })).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Exit shuffle' }))
    expect(mocks.setShuffleSeed).toHaveBeenCalledWith(null)
  })

  it('keeps icon-only phone controls named and wraps the bar instead of clipping it', () => {
    const { container } = render(<TopBar />)
    // The labels collapse under sm, so aria-label is the only name a phone
    // user gets — the mobile suite clicks these by name.
    expect(screen.getByRole('button', { name: /^Select$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Add Folder$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Grid view' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'List view' })).toBeInTheDocument()
    expect(container.querySelector('header')?.className).toContain('flex-wrap')
    expect(screen.getByPlaceholderText(/Search — words/).parentElement?.className).toContain('min-w-0')
  })

  it('opens the settings panel from Add Folder', async () => {
    render(<TopBar />)
    await userEvent.click(screen.getByRole('button', { name: /Add Folder/ }))

    expect(mocks.setShowSettings).toHaveBeenCalledWith(true)
  })
})
