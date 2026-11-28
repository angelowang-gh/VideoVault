import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Collection, VideoFile } from '@/lib/types'
import { CollectionsPage } from './collections-page'

const mocks = vi.hoisted(() => {
  const createCollection = vi.fn()
  const renameCollection = vi.fn()
  const deleteCollection = vi.fn()
  const removeFromCollection = vi.fn()
  const setCollectionOrder = vi.fn()
  const state: Record<string, unknown> = {
    collections: [] as unknown[],
    videos: [] as unknown[],
    collectionCounts: {} as Record<string, number>,
    createCollection,
    renameCollection,
    deleteCollection,
    removeFromCollection,
    setCollectionOrder,
  }
  return {
    state,
    createCollection,
    renameCollection,
    deleteCollection,
    removeFromCollection,
    setCollectionOrder,
    getVideos: vi.fn(),
    getCollectionImpact: vi.fn(),
    confirm: vi.fn(),
    toast: vi.fn(),
    canManage: vi.fn(() => true),
  }
})

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/api', () => ({
  api: { getVideos: mocks.getVideos, getCollectionImpact: mocks.getCollectionImpact },
  canManage: mocks.canManage,
}))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('@/lib/use-touch', () => ({ useIsTouchDevice: () => false }))
vi.mock('./video-card', () => ({ Thumbnail: () => <span data-testid="thumb" /> }))

function video(id: string, name: string): VideoFile {
  return { id, name, meta: {} } as unknown as VideoFile
}

function collection(id: string, name: string, videoIds: string[]): Collection {
  return {
    id,
    name,
    createdAt: Date.UTC(2026, 3, 1),
    items: videoIds.map(videoId => ({ videoId })),
  } as unknown as Collection
}

function renderPage(onSelectCollection = vi.fn()) {
  render(<CollectionsPage onSelectCollection={onSelectCollection} />)
  return onSelectCollection
}

/** The row of the card that shows a given collection name. */
function card(name: string) {
  return screen.getByText(name).closest('div.overflow-hidden.rounded-lg') as HTMLElement
}

describe('CollectionsPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.canManage.mockReturnValue(true)
    mocks.state.collections = []
    mocks.state.videos = []
    mocks.state.collectionCounts = {}
    mocks.getVideos.mockResolvedValue({ videos: [], nextCursor: null })
    mocks.confirm.mockResolvedValue(true)
    mocks.createCollection.mockResolvedValue(collection('c9', 'Weekend', []))
    mocks.deleteCollection.mockResolvedValue(undefined)
    mocks.setCollectionOrder.mockResolvedValue(undefined)
  })

  it('tells an empty library how to make its first collection', async () => {
    renderPage()
    expect(await screen.findByText('No collections yet')).toBeInTheDocument()
    expect(screen.getByText(/Create one with "New Collection"/)).toBeInTheDocument()
  })

  it('lists collections by name and opens one in the grid', async () => {
    mocks.state.collections = [collection('c2', 'Road trip', ['v1']), collection('c1', 'Ana select', ['v2'])]
    mocks.state.collectionCounts = { c1: 3, c2: 12 }
    const onSelectCollection = renderPage()

    const names = (await screen.findAllByText(/Road trip|Ana select/))
      .filter(node => node.tagName === 'P')
      .map(node => node.textContent)
    expect(names.slice(0, 2)).toEqual(['Ana select', 'Road trip'])
    expect(screen.getByText('2')).toBeInTheDocument()
    expect(within(card('Road trip')).getByText(/12 video\(s\)/)).toBeInTheDocument()

    await userEvent.click(within(card('Road trip')).getByText('Road trip'))
    expect(onSelectCollection).toHaveBeenCalledWith('c2')
  })

  it('fetches the whole collection on expand and marks rows that left the library', async () => {
    mocks.state.collections = [collection('c1', 'Ana select', ['v1', 'v2', 'v3'])]
    mocks.state.videos = [video('v1', 'In the grid.mp4')]
    // Paged fetch: v2 arrives on the first page, v3 is genuinely gone.
    mocks.getVideos
      .mockResolvedValueOnce({ videos: [video('v2', 'From server.mp4')], nextCursor: 'p2' })
      .mockResolvedValueOnce({ videos: [], nextCursor: null })

    renderPage()
    await userEvent.click(await screen.findByTitle('Expand collection'))

    expect(await screen.findByText('From server.mp4')).toBeInTheDocument()
    expect(screen.getByText('In the grid.mp4')).toBeInTheDocument()
    expect(screen.getByText(/video no longer in the library/)).toBeInTheDocument()
    // Both pages are requested in collection order, so the numbering is the
    // stored order rather than whatever window the grid happens to hold.
    await waitFor(() => expect(mocks.getVideos).toHaveBeenCalledTimes(2))
    expect(mocks.getVideos).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: 'p2' }))
    expect(within(screen.getByText('From server.mp4').closest('li')!).getByTitle('Move up')).toBeEnabled()
  })

  it('keeps a failed expand retryable instead of caching it as empty', async () => {
    mocks.state.collections = [collection('c1', 'Ana select', ['v1'])]
    mocks.getVideos.mockRejectedValueOnce(new Error('network down'))

    renderPage()
    await userEvent.click(await screen.findByTitle('Expand collection'))

    const error = await screen.findByText(/Could not load this collection: network down/)
    expect(screen.queryByText(/video no longer in the library/)).not.toBeInTheDocument()
    expect(mocks.getVideos).toHaveBeenCalledTimes(1)

    mocks.getVideos.mockResolvedValueOnce({ videos: [video('v1', 'Back online.mp4')], nextCursor: null })
    await userEvent.click(within(error.closest('div')!).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Back online.mp4')).toBeInTheDocument()
  })

  it('creates a collection and expands it right away', async () => {
    const created = collection('c9', 'Weekend', [])
    // The store appends the new collection on create, so the freshly expanded
    // card is already part of the list this render sees.
    mocks.state.collections = [created]
    mocks.createCollection.mockResolvedValue(created)
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /New Collection/ }))
    expect(screen.getByRole('button', { name: /Create/ })).toBeDisabled()
    await userEvent.type(screen.getByPlaceholderText('Collection name'), '  Weekend  ')
    await userEvent.click(screen.getByRole('button', { name: /Create/ }))

    await waitFor(() => expect(mocks.createCollection).toHaveBeenCalledWith('Weekend'))
    expect(mocks.toast).toHaveBeenCalledWith('Created collection "Weekend"', 'success')
    // An empty collection explains itself rather than rendering a blank list.
    expect(await screen.findByText(/No videos yet\. Use "Add to collection"/)).toBeInTheDocument()
  })

  it('names the real entry count before deleting, using the server impact', async () => {
    const target = collection('c1', 'Ana select', ['v1', 'v2'])
    mocks.state.collections = [target]
    mocks.getCollectionImpact.mockResolvedValue({ name: 'Ana select', itemCount: 421, previewToken: 'tok-1' })

    renderPage()
    await userEvent.click(await screen.findByTitle('Delete collection'))

    await waitFor(() => expect(mocks.deleteCollection).toHaveBeenCalledWith('c1', 'tok-1'))
    expect(mocks.confirm.mock.calls[0][0]).toContain('421 entries will be removed with it')
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Collection "Ana select" deleted with 421 entries (video files are untouched)', 'info'))
  })

  it('does not delete when the confirmation is dismissed', async () => {
    mocks.state.collections = [collection('c1', 'Ana select', ['v1'])]
    mocks.getCollectionImpact.mockResolvedValue({ name: 'Ana select', itemCount: 1, previewToken: 'tok-1' })
    mocks.confirm.mockResolvedValue(false)

    renderPage()
    await userEvent.click(await screen.findByTitle('Delete collection'))

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled())
    expect(mocks.deleteCollection).not.toHaveBeenCalled()
    expect(mocks.confirm.mock.calls[0][0]).toContain('1 entry will be removed')
  })

  it('hides the delete affordance for clients that may not manage the library', async () => {
    mocks.canManage.mockReturnValue(false)
    mocks.state.collections = [collection('c1', 'Ana select', ['v1'])]
    renderPage()

    await screen.findByText('Ana select')
    expect(screen.queryByTitle('Delete collection')).not.toBeInTheDocument()
    expect(screen.getByTitle('Rename collection')).toBeInTheDocument()
  })
})

describe('CollectionsPage card actions', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.canManage.mockReturnValue(true)
    mocks.state.collections = []
    mocks.state.videos = []
    mocks.state.collectionCounts = {}
    mocks.getVideos.mockResolvedValue({ videos: [], nextCursor: null })
    mocks.confirm.mockResolvedValue(true)
    mocks.renameCollection.mockResolvedValue(undefined)
    mocks.removeFromCollection.mockResolvedValue(undefined)
    mocks.setCollectionOrder.mockResolvedValue(undefined)
  })

  async function expandFirst(name: string, videos: VideoFile[] = []) {
    const onSelect = renderPage()
    const names = await screen.findAllByText(name)
    expect(names.length).toBeGreaterThan(0)
    mocks.getVideos.mockResolvedValue({ videos, nextCursor: null })
    await userEvent.click(screen.getByTitle('Expand collection'))
    return onSelect
  }

  it('renames a collection from Save and reports it', async () => {
    mocks.state.collections = [collection('c1', 'Ana select', [])]
    renderPage()
    await userEvent.click(await screen.findByTitle('Rename collection'))

    const input = screen.getByRole('textbox')
    expect(input).toHaveValue('Ana select')
    await userEvent.clear(input)
    await userEvent.type(input, 'Favourites')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.renameCollection).toHaveBeenCalledWith('c1', 'Favourites'))
    expect(mocks.toast).toHaveBeenCalledWith('Collection renamed', 'success')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('commits the rename on Enter and ignores a blank name', async () => {
    mocks.state.collections = [collection('c1', 'Ana select', [])]
    renderPage()
    await userEvent.click(await screen.findByTitle('Rename collection'))

    const input = screen.getByRole('textbox')
    await userEvent.clear(input)
    await userEvent.type(input, '   {Enter}')
    expect(mocks.renameCollection).not.toHaveBeenCalled()

    await userEvent.type(input, 'Best of{Enter}')
    await waitFor(() => expect(mocks.renameCollection).toHaveBeenCalledWith('c1', 'Best of'))
  })

  it('reports a failed rename and keeps the editor open', async () => {
    mocks.state.collections = [collection('c1', 'Ana select', [])]
    mocks.renameCollection.mockRejectedValueOnce(new Error('name taken'))
    renderPage()
    await userEvent.click(await screen.findByTitle('Rename collection'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Rename failed: name taken', 'error'))
    expect(screen.getByRole('textbox')).toBeInTheDocument()
  })

  it('closes the editor without writing on Cancel', async () => {
    mocks.state.collections = [collection('c1', 'Ana select', [])]
    renderPage()
    await userEvent.click(await screen.findByTitle('Rename collection'))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(mocks.renameCollection).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('reorders items with the stored order and disables the outer arrows', async () => {
    mocks.state.collections = [collection('c1', 'Trip', ['v1', 'v2', 'v3'])]
    await expandFirst('Trip', [video('v1', 'a.mp4'), video('v2', 'b.mp4'), video('v3', 'c.mp4')])

    const upButtons = await screen.findAllByTitle('Move up')
    const downButtons = screen.getAllByTitle('Move down')
    expect(upButtons[0]).toBeDisabled()
    expect(downButtons[2]).toBeDisabled()

    await userEvent.click(upButtons[1])
    await waitFor(() => expect(mocks.setCollectionOrder).toHaveBeenCalledWith('c1', ['v2', 'v1', 'v3']))
  })

  it('reports a failed reorder', async () => {
    mocks.state.collections = [collection('c1', 'Trip', ['v1', 'v2'])]
    mocks.setCollectionOrder.mockRejectedValueOnce(new Error('read-only'))
    await expandFirst('Trip', [video('v1', 'a.mp4'), video('v2', 'b.mp4')])

    await userEvent.click((await screen.findAllByTitle('Move down'))[0])
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Reorder failed: read-only', 'error'))
  })

  it('removes an entry and names it in the confirmation toast', async () => {
    mocks.state.collections = [collection('c1', 'Trip', ['v1', 'v2'])]
    await expandFirst('Trip', [video('v1', 'a.mp4'), video('v2', 'b.mp4')])

    await userEvent.click((await screen.findAllByTitle('Remove from collection'))[1])
    await waitFor(() => expect(mocks.removeFromCollection).toHaveBeenCalledWith('c1', ['v2']))
    expect(mocks.toast).toHaveBeenCalledWith('Removed "b.mp4" from "Trip"', 'success')
  })

  it('reports a failed removal', async () => {
    mocks.state.collections = [collection('c1', 'Trip', ['v1'])]
    mocks.removeFromCollection.mockRejectedValueOnce(new Error('gone'))
    await expandFirst('Trip', [video('v1', 'a.mp4')])

    await userEvent.click((await screen.findAllByTitle('Remove from collection'))[0])
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Remove failed: gone', 'error'))
  })

  it('windows a very large collection and reveals the rest on demand', async () => {
    const ids = Array.from({ length: 201 }, (_, index) => `v${index}`)
    mocks.state.collections = [collection('c1', 'Big', ids)]
    await expandFirst('Big', [])

    const rows = () => document.querySelectorAll('ol li').length
    // 200 item rows plus the "show all" row.
    expect(rows()).toBe(201)
    const showAll = await screen.findByRole('button', { name: /Show all 201 entries/ })

    await userEvent.click(showAll)
    await waitFor(() => expect(screen.queryByRole('button', { name: /Show all 201 entries/ })).not.toBeInTheDocument())
    expect(rows()).toBe(201)
  })

  it('opens the first stored entry in a new tab for Play all', async () => {
    const tab = { opener: null as unknown, location: { href: '' }, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    mocks.state.collections = [collection('c1', 'Trip', ['v1', 'v2'])]
    mocks.state.videos = [video('v1', 'a.mp4'), video('v2', 'b.mp4')]
    try {
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: /Play all/ }))

      await waitFor(() => expect(tab.location.href).toBe('/video/v1?collection=c1'))
      expect(tab.opener).toBeNull()
      expect(mocks.getVideos).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })

  it('asks the server for the head when the grid window does not hold it', async () => {
    const tab = { opener: null as unknown, location: { href: '' }, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    mocks.state.collections = [collection('c1', 'Trip', ['v1', 'v2'])]
    mocks.state.videos = []
    mocks.getVideos.mockResolvedValue({ videos: [video('v1', 'first.mp4')], nextCursor: null })
    try {
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: /Play all/ }))

      await waitFor(() => expect(tab.location.href).toBe('/video/v1?collection=c1'))
      expect(mocks.getVideos).toHaveBeenCalledWith({ limit: 1, query: { collectionId: 'c1' } })
    } finally {
      open.mockRestore()
    }
  })

  it('closes the tab and reports a failed head lookup', async () => {
    const tab = { opener: null as unknown, location: { href: '' }, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    mocks.state.collections = [collection('c1', 'Trip', ['v1'])]
    mocks.state.videos = []
    mocks.getVideos.mockRejectedValueOnce(new Error('offline'))
    try {
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: /Play all/ }))

      await waitFor(() => expect(tab.close).toHaveBeenCalled())
      expect(mocks.toast).toHaveBeenCalledWith('Could not load the collection: offline', 'error')
      expect(tab.location.href).toBe('')
    } finally {
      open.mockRestore()
    }
  })

  it('explains a collection with nothing to play', async () => {
    const tab = { opener: null as unknown, location: { href: '' }, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    mocks.state.collections = [collection('c1', 'Empty', [])]
    try {
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: /Play all/ }))

      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('This collection has no playable videos', 'info'))
      expect(tab.close).toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })
})
