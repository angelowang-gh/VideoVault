import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { FaceClusterInfo } from '@/lib/types'
import { PeoplePage } from './people-page'

// The page's four panels each own an API surface. Only the panels this suite
// drives are exercised; the heavy child (engine panel, cluster manager) is a
// stub so a page-path test does not re-test those components.
const mocks = vi.hoisted(() => {
  const state: Record<string, unknown> = {
    faceClusters: [] as unknown[],
    scanPaths: ['C:\\Media'],
    refreshFaces: vi.fn(),
    refreshVideos: vi.fn(),
    refreshPersons: vi.fn(),
    renameFaceCluster: vi.fn(),
    mergeFaceClusters: vi.fn(),
    deleteFaceCluster: vi.fn(),
  }
  return {
    state,
    refreshFaces: state.refreshFaces as ReturnType<typeof vi.fn>,
    renameFaceCluster: state.renameFaceCluster as ReturnType<typeof vi.fn>,
    getFaceMergeSuggestions: vi.fn(),
    getFaceMergeHistory: vi.fn(),
    getClusterNameSuggestions: vi.fn(),
    getOrphanCleanup: vi.fn(),
    excludeMergeSuggestion: vi.fn(),
    toast: vi.fn(),
    confirm: vi.fn(),
  }
})

// Same convention as video-grid.test.tsx: jsdom has no layout, so the real
// windowing layer mounts zero rows for a zero-height scroll box. Rendering every
// row is the honest stub; virtualization itself is covered by the Playwright
// suite. What this suite pins is the bucketing and the rename/merge wiring.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_unused, index) => ({ index, start: index * 190, key: index })),
    getTotalSize: () => count * 190,
    measureElement: () => {},
    scrollToOffset: () => {},
    scrollToIndex: () => {},
  }),
}))

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/api', () => ({
  api: {
    getFaceMergeSuggestions: mocks.getFaceMergeSuggestions,
    getFaceMergeHistory: mocks.getFaceMergeHistory,
    getClusterNameSuggestions: mocks.getClusterNameSuggestions,
    getOrphanCleanup: mocks.getOrphanCleanup,
    excludeMergeSuggestion: mocks.excludeMergeSuggestion,
  },
  isLocalClient: true,
}))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./face-engine-panel', () => ({ FaceEnginePanel: () => <div data-testid="engine-panel" /> }))
vi.mock('./face-cluster-manager', () => ({
  FaceClusterManager: ({ cluster, onClose }: { cluster: FaceClusterInfo; onClose: () => void }) => (
    <div role="dialog" aria-label="Manage faces">
      {cluster.name}
      <button onClick={onClose}>close manager</button>
    </div>
  ),
}))

function cluster(id: string, name: string, faceCount: number): FaceClusterInfo {
  return {
    id,
    name,
    faceCount,
    videoIds: Array.from({ length: faceCount }, (_, i) => `${id}_v${i}`),
    repFaceUrl: `/api/face/${id}.jpg`,
  }
}

function setClusters(clusters: FaceClusterInfo[]) {
  mocks.state.faceClusters = clusters
}

function renderPage(onSelectCluster = vi.fn()) {
  render(<PeoplePage onSelectCluster={onSelectCluster} />)
  return onSelectCluster
}

describe('PeoplePage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    setClusters([])
    mocks.state.scanPaths = ['C:\\Media']
    mocks.renameFaceCluster.mockResolvedValue(undefined)
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [], total: 0, offset: 0, computing: false })
  })

  it('explains itself when no face has been detected yet', async () => {
    renderPage()
    expect(await screen.findByText('No faces detected yet')).toBeInTheDocument()
    expect(screen.queryByText('Identified people')).not.toBeInTheDocument()
  })

  it('buckets named people, the unnamed pool and single-face fragments', async () => {
    setClusters([
      cluster('c_alice', 'Alice', 4),
      cluster('c_bob', 'Bob', 3),
      cluster('c_p7', 'Person 7', 2),
      cluster('c_p9', 'Person 9', 1),
    ])
    const onSelectCluster = renderPage()

    // Named people get their own expanded card list; the header counts only
    // reviewable people (identified + unnamed), not the fragments.
    const identified = (await screen.findByText('Identified people')).closest('section')!
    expect(within(identified).getAllByRole('img')).toHaveLength(2)
    const header = screen.getByRole('heading', { name: 'People' }).parentElement!
    expect(within(header).getByText('3')).toBeInTheDocument()
    expect(within(header).getByText(/^2 identified$/)).toBeInTheDocument()
    expect(within(header).getByText(/^1 unconfirmed$/)).toBeInTheDocument()

    // The unnamed pool renders; the unconfirmed fragment stays collapsed.
    expect(await screen.findByAltText('Person 7')).toBeInTheDocument()
    const unconfirmed = screen.getByText('Unconfirmed faces').closest('section')!
    expect(within(unconfirmed).getByRole('button')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByAltText('Person 9')).not.toBeInTheDocument()

    await userEvent.click(within(unconfirmed).getByRole('button'))
    expect(await screen.findByAltText('Person 9')).toBeInTheDocument()

    // Browsing a person is a card click, not a rename.
    await userEvent.click(screen.getByAltText('Alice'))
    expect(onSelectCluster).toHaveBeenCalledWith('c_alice')
  })

  it('renames a person from the unnamed pool in edit mode', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }))
    await userEvent.click(await screen.findByTitle('Rename'))
    const input = screen.getByDisplayValue('Person 7')
    await userEvent.clear(input)
    await userEvent.type(input, 'Ada Lovelace')
    await userEvent.click(screen.getByTitle('Save'))

    await waitFor(() => expect(mocks.renameFaceCluster).toHaveBeenCalledWith('c_p7', 'Ada Lovelace'))
    expect(screen.queryByDisplayValue('Ada Lovelace')).not.toBeInTheDocument()
  })

  it('asks before a rename would collide with an existing name', async () => {
    setClusters([cluster('c_alice', 'Alice', 4), cluster('c_bob', 'Bob', 3)])
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }))
    await userEvent.click(within(
      (await screen.findByAltText('Alice')).closest('div.group')!,
    ).getByTitle('Rename'))
    const input = screen.getByDisplayValue('Alice')
    await userEvent.clear(input)
    await userEvent.type(input, 'Bob')
    await userEvent.click(screen.getByTitle('Save'))

    const dialog = await screen.findByRole('dialog', { name: /Duplicate person name detected/ })
    expect(within(dialog).getByText(/an existing person with that name was found/)).toBeInTheDocument()
    // The collision must not silently rename, and it must not merge either.
    expect(mocks.renameFaceCluster).not.toHaveBeenCalled()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Rename only, keep both' }))
    await waitFor(() => expect(mocks.renameFaceCluster).toHaveBeenCalledWith('c_alice', 'Bob'))
    expect(dialog).not.toBeInTheDocument()
  })

  it('surfaces a failed merge-suggestion scan instead of an empty list', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    mocks.getFaceMergeSuggestions.mockRejectedValue(new Error('disk busy'))
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Merge Suggestions/ }))
    await userEvent.click(await screen.findByRole('button', { name: /Scan for merge suggestions/ }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load merge suggestions: disk busy')
    // A failed scan is not reported as "no suggestions".
    expect(screen.queryByText(/No merge suggestions right now/)).not.toBeInTheDocument()
  })
})
