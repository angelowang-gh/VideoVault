import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SAVED_FILTERS_CHANGED_EVENT, SaveSmartFilterButton, SmartFiltersSection } from './smart-filters'
import type { SavedFilterInfo } from '@/lib/types'

// Saved searches are the sidebar's "smart collections": they must apply exactly
// the criteria they store, show a live membership count, and never write for a
// viewer.

const mocks = vi.hoisted(() => ({
  getSavedFilters: vi.fn(),
  getVideos: vi.fn(),
  deleteSavedFilter: vi.fn(),
  updateSavedFilter: vi.fn(),
  createSavedFilter: vi.fn(),
  applyFilters: vi.fn(),
  toast: vi.fn(),
  toastUndo: vi.fn(),
  manager: true,
  state: {} as Record<string, unknown>,
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    canManage: () => mocks.manager,
    api: {
      ...actual.api,
      getSavedFilters: mocks.getSavedFilters,
      getVideos: mocks.getVideos,
      deleteSavedFilter: mocks.deleteSavedFilter,
      updateSavedFilter: mocks.updateSavedFilter,
      createSavedFilter: mocks.createSavedFilter,
    },
  }
})
vi.mock('@/lib/store', () => ({
  useApp: () => mocks.state,
  // The filters UI reads the view domain and applies through stable actions.
  useViewPrefs: () => ({
    filters: mocks.state.filters,
    sortField: mocks.state.sortField,
    sortDirection: mocks.state.sortDirection,
    shuffleSeed: mocks.state.shuffleSeed,
  }),
  useStoreActions: () => ({ applyFilters: mocks.applyFilters }),
}))
vi.mock('./ui/toast', () => ({ toast: mocks.toast, toastUndo: mocks.toastUndo }))

function saved(over: Partial<SavedFilterInfo> = {}): SavedFilterInfo {
  return { id: 's1', name: 'Japan 2020', criteria: { country: 'Japan', year: '2020' }, createdAt: 0, position: 0, ...over }
}

function emptyFilters() {
  return {
    searchQuery: '', selectedTagIds: [], tagMatch: 'any' as const, selectedPath: null, year: null,
    duplicateYear: null, watchFilter: null, resolution: null, orientation: null, rating: null,
    duration: null, country: null, scene: null, person: null, faceClusterId: null,
    collectionId: null, seriesKey: null, codec: null, favorite: null,
  }
}

function seed(over: Record<string, unknown> = {}) {
  Object.assign(mocks.state, {
    applyFilters: mocks.applyFilters,
    filters: emptyFilters(),
    sortField: 'default',
    sortDirection: 'desc',
    shuffleSeed: null,
    ...over,
  })
  return mocks.state as Record<string, any>
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.state)) delete mocks.state[key]
  mocks.manager = true
  mocks.getSavedFilters.mockResolvedValue([saved()])
  mocks.getVideos.mockResolvedValue({ videos: [], total: 12 })
  mocks.deleteSavedFilter.mockResolvedValue(undefined)
  mocks.updateSavedFilter.mockResolvedValue(undefined)
  mocks.createSavedFilter.mockResolvedValue(undefined)
})

describe('SmartFiltersSection', () => {
  it('stays out of the sidebar when the list is empty or unreadable', async () => {
    mocks.getSavedFilters.mockResolvedValue([])
    const { container } = render(<SmartFiltersSection />)
    await waitFor(() => expect(container).toBeEmptyDOMElement())

    mocks.getSavedFilters.mockRejectedValue(new Error('offline'))
    render(<SmartFiltersSection />)
    await waitFor(() => expect(mocks.getSavedFilters).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Smart collections')).not.toBeInTheDocument()
  })

  it('shows a live membership count and a zero when the count read fails', async () => {
    mocks.getSavedFilters.mockResolvedValue([
      saved({ id: 's1' }),
      saved({ id: 's2', name: 'Beach', criteria: { scene: 'Beach' } }),
    ])
    mocks.getVideos.mockImplementation(({ query }: { query: Record<string, string> }) =>
      query.scene === 'Beach' ? Promise.reject(new Error('count failed')) : Promise.resolve({ videos: [], total: 12 }))
    render(<SmartFiltersSection />)

    expect(await screen.findByText('Japan 2020')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('12')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('0')).toBeInTheDocument())
    expect(mocks.getVideos).toHaveBeenCalledWith({ limit: 1, query: { country: 'Japan', year: '2020' } })
  })

  it('applies the stored criteria and closes the surrounding popover', async () => {
    const onApply = vi.fn()
    seed()
    render(<SmartFiltersSection onApply={onApply} />)

    await userEvent.click(await screen.findByRole('button', { name: /Japan 2020/ }))
    expect(mocks.applyFilters).toHaveBeenCalledWith(expect.objectContaining({ country: 'Japan', year: '2020' }))
    expect(onApply).toHaveBeenCalled()
  })

  // L0 (risk-tier review): a smart collection is only a saved search, and
  // the name plus criteria recreate it exactly, so deletion is immediate with
  // an Undo — no dialog per click.
  it('deletes at once with an Undo offer, with no confirmation', async () => {
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    await userEvent.click(screen.getByRole('button', { name: 'Delete smart collection' }))
    await waitFor(() => expect(mocks.deleteSavedFilter).toHaveBeenCalledWith('s1'))
    expect(mocks.toastUndo).toHaveBeenCalledTimes(1)
    expect(mocks.toastUndo.mock.calls[0][0]).toBe('Deleted smart collection "Japan 2020"')
  })

  it('Undo recreates the collection with its name and criteria', async () => {
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    await userEvent.click(screen.getByRole('button', { name: 'Delete smart collection' }))
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalledTimes(1))

    const undo = mocks.toastUndo.mock.calls[0][1] as () => Promise<void>
    await undo()
    expect(mocks.createSavedFilter).toHaveBeenCalledWith('Japan 2020', { country: 'Japan', year: '2020' })
  })

  it('deletes and re-reads the list through the change event', async () => {
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    await userEvent.click(screen.getByRole('button', { name: 'Delete smart collection' }))
    await waitFor(() => expect(mocks.deleteSavedFilter).toHaveBeenCalledWith('s1'))
    await waitFor(() => expect(mocks.getSavedFilters).toHaveBeenCalledTimes(2))
  })

  it('reports a rejected delete and offers no Undo for it', async () => {
    mocks.deleteSavedFilter.mockRejectedValue(new Error('filter is in use'))
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    await userEvent.click(screen.getByRole('button', { name: 'Delete smart collection' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('filter is in use', 'error'))
    expect(mocks.toastUndo).not.toHaveBeenCalled()
  })

  it('renames through Enter and refuses an empty name', async () => {
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    await userEvent.click(screen.getByRole('button', { name: 'Rename smart collection' }))
    const input = screen.getByLabelText('Smart collection name')
    await userEvent.clear(input)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    await userEvent.type(input, 'Japan trip{Enter}')
    await waitFor(() => expect(mocks.updateSavedFilter).toHaveBeenCalledWith('s1', { name: 'Japan trip' }))
    await waitFor(() => expect(mocks.getSavedFilters).toHaveBeenCalledTimes(2))
  })

  it('abandons a rename on Escape', async () => {
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    await userEvent.click(screen.getByRole('button', { name: 'Rename smart collection' }))
    await userEvent.type(screen.getByLabelText('Smart collection name'), '{Escape}')
    expect(screen.queryByLabelText('Smart collection name')).not.toBeInTheDocument()
    expect(mocks.updateSavedFilter).not.toHaveBeenCalled()
  })

  it('reports a rejected rename', async () => {
    mocks.updateSavedFilter.mockRejectedValue(new Error('name already taken'))
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    await userEvent.click(screen.getByRole('button', { name: 'Rename smart collection' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('name already taken', 'error'))
  })

  it('keeps saving and managing away from a viewer but still applies filters', async () => {
    mocks.manager = false
    render(<SmartFiltersSection />)

    const item = await screen.findByRole('button', { name: /Japan 2020/ })
    expect(item).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Rename smart collection' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete smart collection' })).not.toBeInTheDocument()
  })

  it('reloads when another surface announces a change', async () => {
    render(<SmartFiltersSection />)
    await screen.findByText('Japan 2020')

    window.dispatchEvent(new Event(SAVED_FILTERS_CHANGED_EVENT))
    await waitFor(() => expect(mocks.getSavedFilters).toHaveBeenCalledTimes(2))
  })
})

describe('SaveSmartFilterButton', () => {
  it('renders nothing without real query criteria', () => {
    seed()
    const { container } = render(<SaveSmartFilterButton />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing for a viewer even with criteria', () => {
    mocks.manager = false
    seed({ filters: { ...emptyFilters(), searchQuery: 'sunrise' } })
    const { container } = render(<SaveSmartFilterButton />)
    expect(container).toBeEmptyDOMElement()
  })

  it('appears once a search is typed and saves it verbatim', async () => {
    seed({ filters: { ...emptyFilters(), searchQuery: 'sunrise', country: 'Japan' }, sortField: 'name' })
    render(<SaveSmartFilterButton />)

    await userEvent.click(screen.getByRole('button', { name: /Save as smart list/ }))
    await userEvent.type(screen.getByLabelText('Smart collection name'), 'Sunrise in Japan{Enter}')

    await waitFor(() => expect(mocks.createSavedFilter).toHaveBeenCalled())
    const [name, criteria] = mocks.createSavedFilter.mock.calls[0]
    expect(name).toBe('Sunrise in Japan')
    expect(criteria).toMatchObject({ searchQuery: 'sunrise', country: 'Japan', sort: 'name', dir: 'desc' })
    expect(mocks.toast).toHaveBeenCalledWith('Smart collection "Sunrise in Japan" saved', 'success')
    // The affordance collapses back to its button after a successful save.
    expect(screen.getByRole('button', { name: /Save as smart list/ })).toBeInTheDocument()
  })

  it('keeps the form open and reports why the save failed', async () => {
    mocks.createSavedFilter.mockRejectedValue(new Error('database is read-only'))
    seed({ filters: { ...emptyFilters(), searchQuery: 'sunrise' } })
    render(<SaveSmartFilterButton />)

    await userEvent.click(screen.getByRole('button', { name: /Save as smart list/ }))
    await userEvent.type(screen.getByLabelText('Smart collection name'), 'Mine{Enter}')

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('database is read-only', 'error'))
    expect(screen.getByLabelText('Smart collection name')).toBeInTheDocument()
  })

  it('refuses an empty name and abandons the form on Escape', async () => {
    seed({ filters: { ...emptyFilters(), searchQuery: 'sunrise' } })
    render(<SaveSmartFilterButton />)

    await userEvent.click(screen.getByRole('button', { name: /Save as smart list/ }))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    await userEvent.type(screen.getByLabelText('Smart collection name'), '{Escape}')
    expect(screen.getByRole('button', { name: /Save as smart list/ })).toBeInTheDocument()
    expect(mocks.createSavedFilter).not.toHaveBeenCalled()
  })
})