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
