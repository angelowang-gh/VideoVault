import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AddToCollectionButton } from './add-to-collection'

// Membership writes are manager-only and must never lie: a failed add has to
// surface, a toggle has to know whether it is adding or removing, and the
// create field has to create-then-add in one shot.

const mocks = vi.hoisted(() => ({
  addToCollection: vi.fn(),
  removeFromCollection: vi.fn(),
  createCollection: vi.fn(),
  toast: vi.fn(),
  manager: true,
  state: {} as Record<string, unknown>,
}))

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, canManage: () => mocks.manager }
})
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))

function seed(collections: Array<{ id: string; name: string; items: Array<{ videoId: string }> }>) {
  Object.assign(mocks.state, {
    collections: collections.map(c => ({ ...c, createdAt: 0 })),
    addToCollection: mocks.addToCollection,
    removeFromCollection: mocks.removeFromCollection,
    createCollection: mocks.createCollection,
  })
  return mocks.state as Record<string, any>
}

async function openPanel() {
  await userEvent.click(screen.getByRole('button', { name: /to a collection/ }))
  return screen.findByText('Add to collection')
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.state)) delete mocks.state[key]
  mocks.manager = true
  mocks.addToCollection.mockResolvedValue(undefined)
  mocks.removeFromCollection.mockResolvedValue(undefined)
  mocks.createCollection.mockResolvedValue({ id: 'new', name: 'Fresh', items: [] })
})

describe('AddToCollectionButton', () => {
  it('renders nothing for a viewer', () => {
    mocks.manager = false
    seed([])
    const { container } = render(<AddToCollectionButton videoIds={['v1']} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('names how many videos it will add', () => {
    seed([])
    render(<AddToCollectionButton videoIds={['v1']} />)
    expect(screen.getByRole('button', { name: 'Add this video to a collection' })).toBeInTheDocument()

    render(<AddToCollectionButton videoIds={['v1', 'v2', 'v3']} />)
    expect(screen.getAllByRole('button', { name: 'Add 3 videos to a collection' }).length).toBeGreaterThan(0)
  })

  it('explains an empty library and creates the first collection', async () => {
    seed([])
    render(<AddToCollectionButton videoIds={['v1']} />)
    await openPanel()

    expect(screen.getByText('No collections yet — create one below')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()

    await userEvent.type(screen.getByPlaceholderText('New collection name'), 'Holidays')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(mocks.createCollection).toHaveBeenCalledWith('Holidays'))
    expect(mocks.addToCollection).toHaveBeenCalledWith('new', ['v1'])
    expect(mocks.toast).toHaveBeenCalledWith('Created collection "Fresh" with 1 video(s)', 'success')
    // The panel closes on success so the next click is a fresh decision.
    expect(screen.queryByText('Add to collection')).not.toBeInTheDocument()
  })

  it('creates on Enter from the name field', async () => {
    seed([])
    render(<AddToCollectionButton videoIds={['v1']} />)
    await openPanel()

    await userEvent.type(screen.getByPlaceholderText('New collection name'), 'Trips{Enter}')
    await waitFor(() => expect(mocks.createCollection).toHaveBeenCalledWith('Trips'))
  })

  it('keeps the panel open and says why a create failed', async () => {
    mocks.createCollection.mockRejectedValue(new Error('name already used'))
    seed([])
    render(<AddToCollectionButton videoIds={['v1']} />)
    await openPanel()

    await userEvent.type(screen.getByPlaceholderText('New collection name'), 'Trips')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Failed to create collection: name already used', 'error'))
    expect(screen.getByText('Add to collection')).toBeInTheDocument()
  })

  it('adds when the videos are missing and removes when they are already all in', async () => {
    seed([
      { id: 'c1', name: 'Trips', items: [] },
      { id: 'c2', name: 'Family', items: [{ videoId: 'v1' }, { videoId: 'v2' }] },
    ])
    render(<AddToCollectionButton videoIds={['v1', 'v2']} />)
    await openPanel()

    await userEvent.click(screen.getByRole('button', { name: /Trips/ }))
    await waitFor(() => expect(mocks.addToCollection).toHaveBeenCalledWith('c1', ['v1', 'v2']))
    expect(mocks.toast).toHaveBeenCalledWith('Added to collection "Trips"', 'success')

    await userEvent.click(screen.getByRole('button', { name: /Family/ }))
    await waitFor(() => expect(mocks.removeFromCollection).toHaveBeenCalledWith('c2', ['v1', 'v2']))
    expect(mocks.toast).toHaveBeenCalledWith('Removed from collection "Family"', 'success')
  })

  it('only treats a collection as containing the videos when every one of them is inside', async () => {
    seed([{ id: 'c1', name: 'Partial', items: [{ videoId: 'v1' }] }])
    render(<AddToCollectionButton videoIds={['v1', 'v2']} />)
    await openPanel()

    await userEvent.click(screen.getByRole('button', { name: /Partial/ }))
    await waitFor(() => expect(mocks.addToCollection).toHaveBeenCalledWith('c1', ['v1', 'v2']))
    expect(mocks.removeFromCollection).not.toHaveBeenCalled()
  })

  it('surfaces a rejected membership write', async () => {
    mocks.addToCollection.mockRejectedValue(new Error('collection is full'))
    seed([{ id: 'c1', name: 'Trips', items: [] }])
    render(<AddToCollectionButton videoIds={['v1']} />)
    await openPanel()

    await userEvent.click(screen.getByRole('button', { name: /Trips/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Failed to update collection: collection is full', 'error'))
  })

  it('closes on Escape from a field inside the panel', async () => {
    seed([{ id: 'c1', name: 'Trips', items: [] }])
    render(<AddToCollectionButton videoIds={['v1']} />)
    await openPanel()

    await userEvent.type(screen.getByPlaceholderText('New collection name'), '{Escape}')
    expect(screen.queryByText('Add to collection')).not.toBeInTheDocument()
  })

  it('closes when the backdrop is clicked', async () => {
    seed([{ id: 'c1', name: 'Trips', items: [] }])
    render(<AddToCollectionButton videoIds={['v1']} />)
    await openPanel()

    // The panel is portalled to <body> to escape the card's overflow clip, so
    // the backdrop is not inside the component's container.
    const backdrop = document.querySelector('div[aria-hidden="true"].fixed') as Element
    expect(backdrop).not.toBeNull()
    await userEvent.click(backdrop)
    expect(screen.queryByText('Add to collection')).not.toBeInTheDocument()
  })

  it('closes instead of chasing its anchor when the page scrolls', async () => {
    seed([{ id: 'c1', name: 'Trips', items: [] }])
    render(<AddToCollectionButton videoIds={['v1']} />)
    await openPanel()

    window.dispatchEvent(new Event('scroll'))
    await waitFor(() => expect(screen.queryByText('Add to collection')).not.toBeInTheDocument())
  })
})