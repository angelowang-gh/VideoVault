import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { FaceClusterInfo, FaceMergePreview, OrphanCleanupCandidate, OrphanCleanupReport } from '@/lib/types'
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
    previewOrphanMerge: vi.fn(),
    mergeOrphans: vi.fn(),
    previewOrphanPurge: vi.fn(),
    purgeOrphans: vi.fn(),
    previewFaceMerge: vi.fn(),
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
    previewOrphanMerge: mocks.previewOrphanMerge,
    mergeOrphans: mocks.mergeOrphans,
    previewOrphanPurge: mocks.previewOrphanPurge,
    purgeOrphans: mocks.purgeOrphans,
    previewFaceMerge: mocks.previewFaceMerge,
  },
  isLocalClient: true,
}))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./face-engine-panel', () => ({ FaceEnginePanel: () => <div data-testid="engine-panel" /> }))
vi.mock('./face-cluster-manager', () => ({
  FaceClusterManager: ({ cluster, onClose }: { cluster: FaceClusterInfo; onClose: () => void }) => (
    <div role="dialog" aria-label="Manage faces" data-manager={cluster.id}>
      {/* A scratch field whose DOM state survives only while this instance
          lives: remounting for another cluster resets it. */}
      <input aria-label="manager scratch" defaultValue="" />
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

function orphanPair(id: string, targetName: string): OrphanCleanupCandidate {
  return {
    orphanId: id,
    orphanName: `Fragment ${id}`,
    faceUrl: `/api/face/${id}.jpg`,
    videoName: 'clip.mp4',
    targetId: `t_${id}`,
    targetName,
    targetFaceUrl: `/api/face/${targetName}.jpg`,
    targetFaceCount: 5,
    targetVideoCount: 2,
    similarity: 0.72,
    band: 'review',
  }
}

function cleanupReport(): OrphanCleanupReport {
  return {
    totals: { orphans: 3, mergeHigh: 1, mergeName: 0, review: 1, unmatched: 1 },
    merges: [orphanPair('o1', 'Alice')],
    review: [orphanPair('o2', 'Bob')],
    unmatchedIds: ['u1'],
  }
}

function mergePreview(): FaceMergePreview {
  return {
    token: 'tok-1',
    merges: [{
      source: { id: 'c_alice', name: 'Alice', faceCount: 4, videoCount: 2, loadedFaceCount: 4, loadedVideoCount: 2, faceUrl: '/api/face/c_alice.jpg' },
      target: { id: 'c_bob', name: 'Bob', faceCount: 3, videoCount: 2, loadedFaceCount: 3, loadedVideoCount: 2, faceUrl: '/api/face/c_bob.jpg' },
      combinedFaceCount: 7,
      combinedVideoCount: 4,
    }],
    personUpdates: 0,
  }
}

function suggestion() {
  return {
    left: { id: 'c_alice', name: 'Alice', faceCount: 4, videoCount: 2, faceUrls: ['/api/face/a.jpg'] },
    right: { id: 'c_bob', name: 'Bob', faceCount: 3, videoCount: 2, faceUrls: ['/api/face/b.jpg'] },
    distance: 0.31,
  }
}

describe('PeoplePage cleanup and dialogs', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    setClusters([cluster('c_p7', 'Person 7', 2), cluster('c_p9', 'Person 9', 1)])
    mocks.state.scanPaths = ['C:\\Media']
    mocks.renameFaceCluster.mockResolvedValue(undefined)
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [], total: 0, offset: 0, computing: false })
    mocks.getOrphanCleanup.mockResolvedValue(cleanupReport())
    mocks.confirm.mockResolvedValue(true)
  })

  async function openCleanup() {
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: /Orphan cleanup/ }))
    await screen.findByText(/3 fragment\(s\)/)
  }

  it('mounts a fresh manager dialog when another group is opened while one is open', async () => {
    setClusters([cluster('c_alice', 'Alice', 4), cluster('c_bob', 'Bob', 3)])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }))

    await userEvent.click(within((await screen.findByAltText('Alice')).closest('div.group')!).getByRole('button', { name: 'Manage faces' }))
    expect(await screen.findByRole('dialog', { name: 'Manage faces' })).toHaveAttribute('data-manager', 'c_alice')
    // The user has typed into this dialog's own state…
    const scratch = screen.getByRole('textbox', { name: 'manager scratch' })
    await userEvent.type(scratch, 'typed')

    // …and opens another group's manager without closing the first. That is a
    // different dialog, not the same one with new props: its scratch field is
    // empty. Without the key, React keeps the old instance alive — the typed
    // state and any in-flight request of Alice's manager would leak into Bob's.
    await userEvent.click(within((await screen.findByAltText('Bob')).closest('div.group')!).getByRole('button', { name: 'Manage faces' }))
    expect(await screen.findByRole('dialog', { name: 'Manage faces' })).toHaveAttribute('data-manager', 'c_bob')
    expect(screen.getByRole('textbox', { name: 'manager scratch' })).toHaveValue('')
  })

  async function openConflict() {
    setClusters([cluster('c_alice', 'Alice', 4), cluster('c_bob', 'Bob', 3), cluster('c_p9', 'Person 9', 1)])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }))
    await userEvent.click(within(
      (await screen.findByAltText('Alice')).closest('div.group')!,
    ).getByTitle('Rename'))
    const input = screen.getByDisplayValue('Alice')
    await userEvent.clear(input)
    await userEvent.type(input, 'Bob')
    await userEvent.click(screen.getByTitle('Save'))
    return screen.findByRole('dialog', { name: /Duplicate person name detected/ })
  }

  it('folds the identified list away again', async () => {
    setClusters([cluster('c_alice', 'Alice', 4), cluster('c_bob', 'Bob', 3), cluster('c_p9', 'Person 9', 1)])
    renderPage()
    const section = (await screen.findByText('Identified people')).closest('section')!
    expect(screen.getByAltText('Alice')).toBeInTheDocument()

    await userEvent.click(within(section).getByRole('button'))

    expect(within(section).getByRole('button')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByAltText('Alice')).not.toBeInTheDocument()
  })

  it('re-scans the orphan report on demand', async () => {
    await openCleanup()

    await userEvent.click(screen.getByRole('button', { name: 'Re-scan' }))

    await waitFor(() => expect(mocks.getOrphanCleanup).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/3 fragment\(s\)/)).toBeInTheDocument()
  })

  it('names a bulk merge that never reached the server', async () => {
    mocks.previewOrphanMerge.mockRejectedValue(new Error('disk busy'))
    await openCleanup()

    await userEvent.click(screen.getByRole('button', { name: /Review 1 suggested merge pair/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Bulk merge failed: disk busy', 'error'))
    expect(mocks.mergeOrphans).not.toHaveBeenCalled()
  })

  it('names a single merge the server refused to preview', async () => {
    mocks.previewFaceMerge.mockRejectedValue(new Error('cluster locked'))
    await openCleanup()

    await userEvent.click(screen.getByRole('button', { name: 'Merge' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Merge failed: cluster locked', 'error'))
    expect(mocks.state.mergeFaceClusters).not.toHaveBeenCalled()
  })

  it('names a pair the server could not remember as different', async () => {
    mocks.excludeMergeSuggestion.mockRejectedValue(new Error('disk busy'))
    await openCleanup()

    await userEvent.click(screen.getByTitle('Never suggest merging these two'))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Could not exclude the pair: disk busy', 'error'))
  })

  it('keeps the report when the purge is refused', async () => {
    mocks.previewOrphanPurge.mockResolvedValue({ clusters: 1, faces: 1, previewToken: 'p1' })
    mocks.purgeOrphans.mockRejectedValue(new Error('locked'))
    await openCleanup()

    await userEvent.click(screen.getByRole('button', { name: /Delete 1 unmatched/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Delete failed: locked', 'error'))
    // The report stays up so the viewer can retry instead of seeing an empty panel.
    expect(screen.getByText(/3 fragment\(s\)/)).toBeInTheDocument()
  })

  it('keeps asking while the server is still comparing', async () => {
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [], total: 0, offset: 0, computing: true })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Merge Suggestions/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Scan for merge suggestions' }))

    expect(await screen.findByText(/Comparing people in the background/)).toBeInTheDocument()
    await waitFor(() => expect(mocks.getFaceMergeSuggestions.mock.calls.length).toBeGreaterThan(1))
  })

  it('re-runs the comparison from the header', async () => {
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [suggestion()], total: 1, offset: 0, computing: false })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Merge Suggestions/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Scan for merge suggestions' }))
    expect(await screen.findByText(/1 candidate pair/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Scan / Re-check' }))

    await waitFor(() => expect(mocks.getFaceMergeSuggestions).toHaveBeenCalledTimes(2))
  })

  it('lets Escape close the duplicate-name dialog without renaming', async () => {
    const dialog = await openConflict()

    const event = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Duplicate person name detected/ })).not.toBeInTheDocument())
    expect(mocks.renameFaceCluster).not.toHaveBeenCalled()
  })

  it('closes the duplicate-name dialog on a backdrop click', async () => {
    const dialog = await openConflict()

    fireEvent.click(dialog)

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Duplicate person name detected/ })).not.toBeInTheDocument())
    expect(mocks.renameFaceCluster).not.toHaveBeenCalled()
  })

  it('leaves edit mode when the name did not actually change', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }))
    await userEvent.click(await screen.findByTitle('Rename'))
    await userEvent.click(screen.getByTitle('Save'))

    expect(screen.queryByDisplayValue('Person 7')).not.toBeInTheDocument()
    expect(mocks.renameFaceCluster).not.toHaveBeenCalled()
  })

  it('merges into the existing person once the server confirms the cost', async () => {
    mocks.previewFaceMerge.mockResolvedValue(mergePreview())
    const dialog = await openConflict()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Review merge' }))
    const review = await screen.findByRole('dialog', { name: 'Review merge' })
    expect(within(review).getByText(/Alice → Bob/)).toBeInTheDocument()

    await userEvent.click(within(review).getByRole('button', { name: 'Confirm merge' }))

    await waitFor(() => expect(mocks.state.mergeFaceClusters).toHaveBeenCalledWith('c_alice', 'c_bob', 'tok-1'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Duplicate person name detected/ })).not.toBeInTheDocument())
    expect(mocks.renameFaceCluster).not.toHaveBeenCalled()
  })

  it('names a page of suggestions that could not be loaded', async () => {
    mocks.getFaceMergeSuggestions
      .mockResolvedValueOnce({ suggestions: [suggestion()], total: 3, offset: 0, computing: false })
      .mockRejectedValueOnce(new Error('disk busy'))
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Merge Suggestions/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Scan for merge suggestions' }))
    expect(await screen.findByText(/3 candidate pair/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Load more \(2 left\)/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Could not load more suggestions: disk busy', 'error'))
  })

  it('keeps the collision dialog open when the merge preview fails', async () => {
    mocks.previewFaceMerge.mockRejectedValue(new Error('cluster locked'))
    const dialog = await openConflict()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Review merge' }))

    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Operation failed: cluster locked'))
    expect(screen.getByRole('dialog', { name: /Duplicate person name detected/ })).toBeInTheDocument()
    expect(mocks.state.mergeFaceClusters).not.toHaveBeenCalled()
  })
})
