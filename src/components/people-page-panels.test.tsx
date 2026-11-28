import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type {
  ClusterNameSuggestion,
  FaceClusterInfo,
  FaceMergeHistoryEntry,
  FaceMergeImpact,
  FaceMergePerson,
  FaceMergeSuggestion,
  OrphanCleanupCandidate,
  OrphanCleanupReport,
} from '@/lib/types'
import { PeoplePage } from './people-page'

// The page's four panels each own an API surface. This suite drives the three
// panels the smoke suite skipped (merge history, orphan cleanup, merge
// suggestions) plus the name-suggestion panel; the visual children stay stubs
// so a panel path does not re-test them.
const mocks = vi.hoisted(() => {
  const state: Record<string, unknown> = {
    faceClusters: [] as unknown[],
    scanPaths: ['C:\\Media'] as string[],
    refreshFaces: vi.fn(),
    refreshVideos: vi.fn(),
    refreshPersons: vi.fn(),
    renameFaceCluster: vi.fn(),
    mergeFaceClusters: vi.fn(),
  }
  return {
    state,
    local: { value: true },
    confirm: vi.fn(),
    toast: vi.fn(),
    // Review hooks are stubbed: their dialog and token flow belong to
    // face-merge-review.test.tsx, and the panels only consume the outcome.
    review: vi.fn(),
    reviewMerge: vi.fn(),
    mergeReviewed: vi.fn(),
    getFaceMergeHistory: vi.fn(),
    undoFaceMerge: vi.fn(),
    getFaceMergeSuggestions: vi.fn(),
    excludeMergeSuggestion: vi.fn(),
    getOrphanCleanup: vi.fn(),
    previewOrphanMerge: vi.fn(),
    mergeOrphans: vi.fn(),
    previewOrphanPurge: vi.fn(),
    purgeOrphans: vi.fn(),
    getClusterNameSuggestions: vi.fn(),
    previewClusterName: vi.fn(),
    applyClusterName: vi.fn(),
  }
})

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_unused, index) => ({ index, start: index * 190, key: index })),
    getTotalSize: () => count * 190,
    measureElement: () => {},
    scrollToOffset: () => {},
    scrollToIndex: () => {},
  }),
}))

vi.mock('@/lib/use-poll', () => ({ usePoll: () => {} }))
vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/api', () => ({
  api: {
    getFaceMergeHistory: mocks.getFaceMergeHistory,
    undoFaceMerge: mocks.undoFaceMerge,
    getFaceMergeSuggestions: mocks.getFaceMergeSuggestions,
    excludeMergeSuggestion: mocks.excludeMergeSuggestion,
    getOrphanCleanup: mocks.getOrphanCleanup,
    previewOrphanMerge: mocks.previewOrphanMerge,
    mergeOrphans: mocks.mergeOrphans,
    previewOrphanPurge: mocks.previewOrphanPurge,
    purgeOrphans: mocks.purgeOrphans,
    getClusterNameSuggestions: mocks.getClusterNameSuggestions,
    previewClusterName: mocks.previewClusterName,
    applyClusterName: mocks.applyClusterName,
  },
  get isLocalClient() { return mocks.local.value },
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
vi.mock('./face-merge-review', () => ({
  FACE_MERGE_UNDO_HELP: 'merge history survives restarts',
  FaceMergeImpactList: ({ merges }: { merges: FaceMergeImpact[] }) => (
    <div data-testid="impact-list">{merges.length} historical pair(s)</div>
  ),
  useFaceMergeReview: () => ({ review: mocks.review, dialog: null }),
  useReviewedFaceMerge: () => ({
    // The orphan panel destructures `review` and the suggestions panel takes
    // `mergeFaceClusters`; both come from the same hook in the real code.
    review: mocks.reviewMerge,
    reviewMerge: mocks.reviewMerge,
    mergeFaceClusters: mocks.mergeReviewed,
    dialog: null,
  }),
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

function person(id: string, name: string, faces: number, videos: number): FaceMergePerson {
  return { id, name, faceCount: faces, videoCount: videos, faceUrls: [`/api/face/${id}-1.jpg`, `/api/face/${id}-2.jpg`] }
}

function impact(source: string, target: string): FaceMergeImpact {
  return {
    source: { id: 's', name: source, faceUrl: '/s.jpg', faceCount: 2, videoCount: 2, loadedFaceCount: 1, loadedVideoCount: 1 },
    target: { id: 't', name: target, faceUrl: '/t.jpg', faceCount: 5, videoCount: 4, loadedFaceCount: 3, loadedVideoCount: 2 },
    combinedFaceCount: 7,
    combinedVideoCount: 6,
  }
}

function historyEntry(overrides: Partial<FaceMergeHistoryEntry> = {}): FaceMergeHistoryEntry {
  return {
    id: 'h1',
    createdAt: 1_700_000_000_000,
    undoneAt: null,
    merges: [impact('Alice', 'Bob')],
    personUpdates: 3,
    canUndo: true,
    conflict: null,
    ...overrides,
  }
}

function orphan(overrides: Partial<OrphanCleanupCandidate> = {}): OrphanCleanupCandidate {
  return {
    orphanId: 'o1',
    orphanName: 'Person 1',
    faceUrl: '/api/face/o1.jpg',
    videoName: 'clip.mp4',
    targetId: 'c_bob',
    targetName: 'Bob',
    targetFaceUrl: '/api/face/bob.jpg',
    targetFaceCount: 4,
    targetVideoCount: 3,
    similarity: 0.8123,
    band: 'review',
    ...overrides,
  }
}

function orphanReport(overrides: Partial<OrphanCleanupReport> = {}): OrphanCleanupReport {
  return {
    totals: { orphans: 4, mergeHigh: 1, mergeName: 1, review: 1, unmatched: 1 },
    merges: [orphan({ orphanId: 'o2', targetId: 'c_alice', targetName: 'Alice', band: 'high' })],
    review: [orphan()],
    unmatchedIds: ['o3'],
    ...overrides,
  }
}

function suggestion(id: number, distance: number): FaceMergeSuggestion {
  return {
    left: person(`p${id}a`, `Person ${id}`, 3, 2),
    right: person(`p${id}b`, 'Alice', 4, 3),
    distance,
  }
}

function nameSuggestion(overrides: Partial<ClusterNameSuggestion> = {}): ClusterNameSuggestion {
  return {
    clusterId: 'c_p7',
    clusterName: 'Person 7',
    repFaceUrl: '/api/face/c_p7.jpg',
    faceCount: 2,
    videoCount: 3,
    confidence: 'high',
    candidates: [{ name: 'Ada Lovelace', score: 0.9, inCluster: 2, inLibrary: 5 }],
    ...overrides,
  }
}

function setClusters(clusters: FaceClusterInfo[]) {
  mocks.state.faceClusters = clusters
}

function renderPage() {
  render(<PeoplePage onSelectCluster={vi.fn()} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.local.value = true
  setClusters([])
  mocks.state.scanPaths = ['C:\\Media']
  mocks.getFaceMergeHistory.mockResolvedValue({ records: [], hasMore: false })
  mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [], total: 0, offset: 0, computing: false })
  mocks.getOrphanCleanup.mockResolvedValue(orphanReport())
  mocks.getClusterNameSuggestions.mockResolvedValue({ suggestions: [], total: 0 })
  mocks.confirm.mockResolvedValue(true)
  mocks.review.mockImplementation(async (load: () => Promise<unknown>, apply: (token: string) => Promise<unknown>) => {
    // The real hook loads the preview first and only then applies with its token.
    await load()
    return apply('tok')
  })
  mocks.reviewMerge.mockImplementation(async (load: () => Promise<unknown>, commit: (token: string) => Promise<unknown>) => {
    await load()
    return commit('tok')
  })
  mocks.mergeReviewed.mockResolvedValue(true)
  mocks.previewOrphanMerge.mockResolvedValue({ token: 'tok', merges: [], personUpdates: 0 })
  mocks.mergeOrphans.mockResolvedValue({ merged: 1, skipped: [] })
})

describe('Merge history panel', () => {
  it('reports an empty history and reloads without inventing records', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    const panel = await screen.findByRole('region', { name: 'Merge history' })
    expect(within(panel).getByText('No recorded merges yet.')).toBeInTheDocument()
    expect(within(panel).getByText(/Undo restores both albums and their person metadata/)).toBeInTheDocument()

    await userEvent.click(within(panel).getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(mocks.getFaceMergeHistory).toHaveBeenCalledTimes(2))
  })

  it('renders each record with its affected counts and impact details', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeHistory.mockResolvedValue({
      records: [historyEntry({ merges: [impact('Alice', 'Bob'), impact('Carol', 'Bob')], personUpdates: 3 })],
      hasMore: false,
    })
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    const panel = await screen.findByRole('region', { name: 'Merge history' })
    expect(await within(panel).findByText('2 merge pair(s) · 3 video person-label update(s)')).toBeInTheDocument()
    expect(within(panel).getByText('Alice → Bob; Carol → Bob — historical affected counts')).toBeInTheDocument()

    await userEvent.click(within(panel).getByText('Alice → Bob; Carol → Bob — historical affected counts'))
    expect(await within(panel).findByTestId('impact-list')).toHaveTextContent('2 historical pair(s)')
    expect(within(panel).getByRole('button', { name: 'Undo' })).toBeEnabled()
  })

  it('explains why an entry cannot be undone instead of offering the button', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeHistory.mockResolvedValue({
      records: [
        historyEntry({ id: 'h1' }),
        historyEntry({ id: 'h2', canUndo: true, undoneAt: 1_700_000_100_000 }),
        historyEntry({ id: 'h3', canUndo: false, conflict: 'Bob was merged again' }),
        historyEntry({ id: 'h4', canUndo: false, conflict: null }),
      ],
      hasMore: false,
    })
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    const panel = await screen.findByRole('region', { name: 'Merge history' })
    await waitFor(() => expect(within(panel).getAllByText('1 merge pair(s) · 3 video person-label update(s)')).toHaveLength(4))
    // Only the first record is still undoable; the other three explain themselves.
    expect(within(panel).getAllByRole('button', { name: 'Undo' })).toHaveLength(1)
    expect(within(panel).getByText(/^Undone /)).toBeInTheDocument()
    expect(within(panel).getByText('Undo unavailable: Bob was merged again')).toBeInTheDocument()
    expect(within(panel).getByText('Undo unavailable — relevant records have changed.')).toBeInTheDocument()
  })

  it('does nothing when the undo confirmation is declined', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeHistory.mockResolvedValue({ records: [historyEntry()], hasMore: false })
    mocks.confirm.mockResolvedValue(false)
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    const panel = await screen.findByRole('region', { name: 'Merge history' })
    await userEvent.click(await within(panel).findByRole('button', { name: 'Undo' }))

    expect(mocks.confirm).toHaveBeenCalledWith(expect.stringContaining('Alice → Bob'))
    expect(mocks.undoFaceMerge).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('undoes a record, refreshes people and re-reads the history', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeHistory
      .mockResolvedValueOnce({ records: [historyEntry({ personUpdates: 2 })], hasMore: false })
      .mockResolvedValue({ records: [historyEntry({ personUpdates: 2, undoneAt: 1_700_000_100_000 })], hasMore: false })
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    const panel = await screen.findByRole('region', { name: 'Merge history' })
    await userEvent.click(await within(panel).findByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(mocks.undoFaceMerge).toHaveBeenCalledWith('h1'))
    // A record that changed person labels must also refresh the video grid.
    expect((mocks.state.refreshFaces as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
    expect((mocks.state.refreshPersons as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
    expect((mocks.state.refreshVideos as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('Merge undone — albums and person metadata restored', 'success')
    expect(await within(panel).findByText(/^Undone /)).toBeInTheDocument()
  })

  it('reports a failed undo and re-reads the history without hiding the error', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.undoFaceMerge.mockRejectedValue(new Error('records changed'))
    mocks.getFaceMergeHistory.mockResolvedValue({ records: [historyEntry()], hasMore: false })
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    const panel = await screen.findByRole('region', { name: 'Merge history' })
    await userEvent.click(await within(panel).findByRole('button', { name: 'Undo' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Undo failed: records changed. History has been refreshed; review availability before trying again.',
    )
    // The failed record is not treated as undone.
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(within(panel).queryByText(/^Undone /)).not.toBeInTheDocument()
  })

  it('pages through older records from the loaded offset', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    const first = Array.from({ length: 20 }, (_unused, index) => historyEntry({ id: `h${index}` }))
    const more = [historyEntry({ id: 'h20' })]
    mocks.getFaceMergeHistory
      .mockResolvedValueOnce({ records: first, hasMore: true })
      .mockResolvedValueOnce({ records: more, hasMore: false })
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    const panel = await screen.findByRole('region', { name: 'Merge history' })
    await userEvent.click(await within(panel).findByRole('button', { name: 'Load more (20 at a time)' }))

    await waitFor(() => expect(mocks.getFaceMergeHistory).toHaveBeenLastCalledWith(20))
    await waitFor(() => expect(within(panel).queryByRole('button', { name: /Load more/ })).not.toBeInTheDocument())
    expect(within(panel).getAllByText('Undo').length).toBeGreaterThan(0)
  })

  it('surfaces a failed history read as an alert', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeHistory.mockRejectedValue(new Error('disk busy'))
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Merge history' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('History refresh failed: disk busy')
  })
})

describe('Orphan cleanup panel', () => {
  async function openPanel() {
    await userEvent.click(screen.getByRole('button', { name: /Orphan cleanup/ }))
    return screen.getByRole('region', { name: 'Orphan cleanup' })
  }

  it('summarises the scan and offers both bulk actions', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    renderPage()

    const panel = await openPanel()
    expect(await within(panel).findByText('4 fragment(s): 1 high-confidence · 1 name-verified · 1 to review · 1 unmatched')).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Review 1 suggested merge pair(s)' })).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Delete 1 unmatched' })).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Re-scan' })).toBeInTheDocument()
  })

  it('does not offer the purge action to a remote client', async () => {
    mocks.local.value = false
    setClusters([cluster('c_p9', 'Person 9', 1)])
    renderPage()

    const panel = await openPanel()
    await within(panel).findByText('4 fragment(s): 1 high-confidence · 1 name-verified · 1 to review · 1 unmatched')
    expect(within(panel).queryByRole('button', { name: /Delete 1 unmatched/ })).not.toBeInTheDocument()
    // Merging stays available on a remote client.
    expect(within(panel).getByRole('button', { name: 'Review 1 suggested merge pair(s)' })).toBeInTheDocument()
  })

  it('retries a failed scan instead of showing a stale report', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    mocks.getOrphanCleanup.mockRejectedValueOnce(new Error('index busy')).mockResolvedValue(orphanReport())
    renderPage()

    const panel = await openPanel()
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Could not analyze fragments: index busy')
    await userEvent.click(within(panel).getByRole('button', { name: 'Retry' }))
    expect(await within(panel).findByText(/^4 fragment\(s\):/)).toBeInTheDocument()
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('lists borderline matches with their similarity and target, paging ten at a time', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    const review = Array.from({ length: 11 }, (_unused, index) => orphan({
      orphanId: `o${index}`,
      videoName: index === 0 ? '' : `clip ${index}.mp4`,
      similarity: 0.8 + index / 100,
    }))
    mocks.getOrphanCleanup.mockResolvedValue(orphanReport({ review, totals: { orphans: 11, mergeHigh: 0, mergeName: 0, review: 11, unmatched: 0 }, merges: [], unmatchedIds: [] }))
    renderPage()

    const panel = await openPanel()
    expect(await within(panel).findByText(/→ Bob · similarity 0.800 · 3 video\(s\)/)).toBeInTheDocument()
    // A candidate whose video record is gone still identifies itself.
    expect(within(panel).getAllByText('unknown video')).toHaveLength(1)
    expect(within(panel).getAllByRole('button', { name: 'Merge' })).toHaveLength(10)

    await userEvent.click(within(panel).getByRole('button', { name: 'Show more (1 left)' }))
    await waitFor(() => expect(within(panel).getAllByRole('button', { name: 'Merge' })).toHaveLength(11))
  })

  it('remembers an excluded pair only after confirmation and rescans', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    mocks.confirm.mockResolvedValue(false)
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Not the same' }))
    expect(mocks.confirm).toHaveBeenCalledWith(expect.stringContaining('Mark this fragment and "Bob" as different people?'))
    expect(mocks.excludeMergeSuggestion).not.toHaveBeenCalled()

    mocks.confirm.mockResolvedValue(true)
    await userEvent.click(within(panel).getByRole('button', { name: 'Not the same' }))
    await waitFor(() => expect(mocks.excludeMergeSuggestion).toHaveBeenCalledWith('o1', 'c_bob'))
    await waitFor(() => expect(mocks.getOrphanCleanup).toHaveBeenCalledTimes(2))
  })

  it('merges one fragment and rescans, but stays quiet when the review is cancelled', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    mocks.mergeReviewed.mockResolvedValueOnce(false)
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(mocks.mergeReviewed).toHaveBeenCalledWith('o1', 'c_bob'))
    // A cancelled review is not a merge: no success message, no rescan.
    expect(within(panel).queryByText(/^Fragment merged/)).not.toBeInTheDocument()

    mocks.mergeReviewed.mockResolvedValue(true)
    await userEvent.click(within(panel).getByRole('button', { name: 'Merge' }))
    expect(await within(panel).findByText('Fragment merged — details saved in Merge history')).toBeInTheDocument()
  })

  it('bulk-merges through the review and reports what was skipped', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    // The bulk path runs preview → commit; only the commit result carries counts.
    mocks.mergeOrphans.mockResolvedValue({ merged: 1, skipped: [{ orphanId: 'o2', reason: 'changed' }] })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Review 1 suggested merge pair(s)' }))

    expect(await within(panel).findByText('Merged 1 fragment(s); 1 skipped (changed since the scan)')).toBeInTheDocument()
    expect((mocks.state.refreshFaces as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
    expect(mocks.previewOrphanMerge).toHaveBeenCalledWith([{ orphanId: 'o2', targetId: 'c_alice' }])
    expect(mocks.mergeOrphans).toHaveBeenCalledWith([{ orphanId: 'o2', targetId: 'c_alice' }], 'tok')
  })

  it('treats a cancelled bulk review as no action', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    mocks.reviewMerge.mockResolvedValue(null)
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Review 1 suggested merge pair(s)' }))

    await waitFor(() => expect(mocks.reviewMerge).toHaveBeenCalled())
    expect((mocks.state.refreshFaces as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
    expect(within(panel).queryByText(/^Merged /)).not.toBeInTheDocument()
  })

  it('re-checks the purge blast radius before deleting anything', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    mocks.previewOrphanPurge.mockResolvedValue({ clusters: 0, faces: 0, previewToken: 't' })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Delete 1 unmatched' }))

    expect(await within(panel).findByText('Nothing to delete — those fragments changed since the scan')).toBeInTheDocument()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.purgeOrphans).not.toHaveBeenCalled()
  })

  it('purges only on confirmation and reports the survivors', async () => {
    setClusters([cluster('c_p9', 'Person 9', 1)])
    mocks.previewOrphanPurge.mockResolvedValue({ clusters: 1, faces: 1, previewToken: 'tok-purge' })
    mocks.purgeOrphans.mockResolvedValue({ purged: 1, skipped: [] })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Delete 1 unmatched' }))

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(
      expect.stringContaining('Delete 1 unmatched fragment(s) (1 face)?'),
    ))
    await waitFor(() => expect(mocks.purgeOrphans).toHaveBeenCalledWith(['o3'], 'tok-purge'))
    expect(await within(panel).findByText('Deleted 1 fragment(s); 0 skipped (changed since the scan)')).toBeInTheDocument()
    expect((mocks.state.refreshFaces as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
  })
})

describe('Merge suggestions panel', () => {
  async function openPanel() {
    await userEvent.click(screen.getByRole('button', { name: /Merge Suggestions/ }))
    return screen.getByRole('region', { name: 'People merge suggestions' })
  }

  it('explains the manual scan before anything has been requested', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    renderPage()

    const panel = await openPanel()
    expect(within(panel).getByText(/Not scanned yet\./)).toBeInTheDocument()
    expect(mocks.getFaceMergeSuggestions).not.toHaveBeenCalled()

    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))
    await waitFor(() => expect(mocks.getFaceMergeSuggestions).toHaveBeenCalled())
  })

  it('shows the background comparison state while the server grinds', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [], total: 0, offset: 0, computing: true })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))

    expect(await within(panel).findByText(/Comparing people in the background/)).toBeInTheDocument()
    expect(within(panel).queryByText(/No merge suggestions right now/)).not.toBeInTheDocument()
  })

  it('labels the previous snapshot while a recompute is running', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [suggestion(1, 0.1234)], total: 5, offset: 0, computing: true })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))

    expect(await within(panel).findByText(/Recomputing in the background for the latest face data/)).toBeInTheDocument()
    expect(within(panel).getByText('5 candidate pair(s), showing the closest 1; a smaller distance means more similar — this is not a confidence probability.')).toBeInTheDocument()
    expect(within(panel).getByText('Distance 0.123')).toBeInTheDocument()
    expect(within(panel).getByText((_content, node) => node?.textContent === '2 video(s) · 3 faces')).toBeInTheDocument()
    expect(within(panel).getByAltText('Person 1 reference face 1')).toBeInTheDocument()
    // The button stays visible (the list is a real page) but paging is refused
    // while the total is still moving.
    await userEvent.click(within(panel).getByRole('button', { name: /Load more/ }))
    expect(mocks.getFaceMergeSuggestions).toHaveBeenCalledTimes(1)
  })

  it('appends the next page without duplicating the first', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions
      .mockResolvedValueOnce({ suggestions: [suggestion(1, 0.1)], total: 3, offset: 0, computing: false })
      .mockResolvedValueOnce({ suggestions: [suggestion(2, 0.2)], total: 2, offset: 1, computing: false })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))
    await userEvent.click(await within(panel).findByRole('button', { name: 'Load more (2 left)' }))

    await waitFor(() => expect(mocks.getFaceMergeSuggestions).toHaveBeenLastCalledWith(1))
    expect(await within(panel).findByText('Distance 0.200')).toBeInTheDocument()
    // The first page is still there: appended, not replaced.
    expect(within(panel).getByText('Distance 0.100')).toBeInTheDocument()
  })

  it('reports a failed scan as an error rather than an empty list', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions.mockRejectedValue(new Error('disk busy'))
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))

    expect(await within(panel).findByRole('alert')).toHaveTextContent('Could not load merge suggestions: disk busy. Re-check to retry.')
    expect(within(panel).queryByText(/No merge suggestions right now/)).not.toBeInTheDocument()
  })

  it('marks a pair as different only after confirmation, then refreshes', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions
      .mockResolvedValueOnce({ suggestions: [suggestion(1, 0.1)], total: 1, offset: 0, computing: false })
      .mockResolvedValueOnce({ suggestions: [], total: 0, offset: 0, computing: false })
    mocks.confirm.mockResolvedValue(false)
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))
    await userEvent.click(await within(panel).findByRole('button', { name: 'Not the same person' }))

    expect(mocks.confirm).toHaveBeenCalledWith(expect.stringContaining('Mark "Person 1" and "Alice" as different people?'))
    expect(mocks.excludeMergeSuggestion).not.toHaveBeenCalled()

    mocks.confirm.mockResolvedValue(true)
    await userEvent.click(within(panel).getByRole('button', { name: 'Not the same person' }))
    await waitFor(() => expect(mocks.excludeMergeSuggestion).toHaveBeenCalledWith('p1a', 'p1b'))
    expect(await within(panel).findByText('Marked "Person 1" and "Alice" as different people')).toBeInTheDocument()
    await waitFor(() => expect(mocks.getFaceMergeSuggestions).toHaveBeenCalledTimes(2))
  })

  it('keeps a failed exclusion visible as a toast', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [suggestion(1, 0.1)], total: 1, offset: 0, computing: false })
    mocks.excludeMergeSuggestion.mockRejectedValue(new Error('locked'))
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))
    await userEvent.click(await within(panel).findByRole('button', { name: 'Not the same person' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Could not exclude the pair: locked', 'error'))
    expect(within(panel).queryByText(/^Marked /)).not.toBeInTheDocument()
  })

  it('lets the user pick which side survives before merging', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    // A named person wins over an auto-named one regardless of counts.
    const pair: FaceMergeSuggestion = {
      left: person('p1a', 'Alice', 4, 3),
      right: person('p1b', 'Person 1', 9, 8),
      distance: 0.1,
    }
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [pair], total: 1, offset: 0, computing: false })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))
    await userEvent.click(await within(panel).findByRole('button', { name: 'Review & merge' }))

    const dialog = await screen.findByRole('dialog', { name: 'Same person?' })
    // The named side is preselected as the survivor.
    expect(within(dialog).getByRole('radio', { name: /Keep "Alice"/ })).toBeChecked()
    expect(within(dialog).getByText('Merges "Person 1" into "Alice", keeping the latter\'s name and album.')).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('radio', { name: /Keep "Person 1"/ }))
    expect(within(dialog).getByText('Merges "Alice" into "Person 1", keeping the latter\'s name and album.')).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Review merge' }))
    await waitFor(() => expect(mocks.mergeReviewed).toHaveBeenCalledWith('p1a', 'p1b'))
    expect(await within(panel).findByText('Merge completed — details saved in Merge history')).toBeInTheDocument()
    expect(dialog).not.toBeInTheDocument()
  })

  it('closes the merge confirmation without merging on cancel', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [suggestion(1, 0.1)], total: 1, offset: 0, computing: false })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))
    await userEvent.click(await within(panel).findByRole('button', { name: 'Review & merge' }))
    const dialog = await screen.findByRole('dialog', { name: 'Same person?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(dialog).not.toBeInTheDocument()
    expect(mocks.mergeReviewed).not.toHaveBeenCalled()
  })

  it('shows a failed merge inside the confirmation instead of closing it', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    mocks.getFaceMergeSuggestions.mockResolvedValue({ suggestions: [suggestion(1, 0.1)], total: 1, offset: 0, computing: false })
    mocks.mergeReviewed.mockRejectedValue(new Error('locked by another merge'))
    renderPage()

    const panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Scan for merge suggestions' }))
    await userEvent.click(await within(panel).findByRole('button', { name: 'Review & merge' }))
    const dialog = await screen.findByRole('dialog', { name: 'Same person?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Review merge' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Merge failed: locked by another merge')
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Review merge' })).toBeEnabled()
  })
})

describe('AI name suggestions panel', () => {
  async function openPanel() {
    await userEvent.click(screen.getByRole('button', { name: /AI Name Suggestions/ }))
    return screen.getByRole('region', { name: 'AI name suggestions' })
  }

  it('reports a failed analysis and retries from the panel', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    mocks.getClusterNameSuggestions.mockRejectedValueOnce(new Error('index busy')).mockResolvedValue({ suggestions: [], total: 0 })
    renderPage()

    const panel = await openPanel()
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Could not load name suggestions: index busy. Re-analyze to retry.')

    await userEvent.click(within(panel).getByRole('button', { name: 'Re-analyze' }))
    expect(await within(panel).findByText(/No inferrable names/)).toBeInTheDocument()
  })

  it('renders candidates with their evidence and confidence labels', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    mocks.getClusterNameSuggestions.mockResolvedValue({
      suggestions: [
        nameSuggestion({
          candidates: [
            { name: 'Ada Lovelace', score: 0.9, inCluster: 2, inLibrary: 5 },
            { name: 'Ada', score: 0.6, inCluster: 1, inLibrary: 3 },
          ],
        }),
        nameSuggestion({ clusterId: 'c_p8', clusterName: 'Person 8', confidence: 'medium', candidates: [{ name: 'Grace Hopper', score: 0.5, inCluster: 1, inLibrary: 2 }] }),
        nameSuggestion({ clusterId: 'c_p9', clusterName: 'Person 9', confidence: 'low', candidates: [{ name: 'Alan Turing', score: 0.2, inCluster: 1, inLibrary: 1 }] }),
      ],
      total: 3,
    })
    renderPage()

    const panel = await openPanel()
    expect(await within(panel).findByText('Ada Lovelace')).toBeInTheDocument()
    expect(within(panel).getByText('high confidence')).toBeInTheDocument()
    expect(within(panel).getByText('medium confidence')).toBeInTheDocument()
    expect(within(panel).getByText('low confidence')).toBeInTheDocument()
    expect(within(panel).getByText('3 video(s) · name appears in 2 of them (5 across the library) · alternatives: Ada')).toBeInTheDocument()
    // Only one candidate is high confidence.
    expect(within(panel).getByRole('button', { name: 'Apply all high confidence (1)' })).toBeEnabled()
    expect(within(panel).getAllByRole('button', { name: 'Apply' })).toHaveLength(3)
  })

  it('applies one name and reports whether it renamed or merged', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    mocks.getClusterNameSuggestions.mockResolvedValue({ suggestions: [nameSuggestion()], total: 1 })
    mocks.applyClusterName.mockResolvedValue({ merged: false, videos: 4, cluster: { id: 'c_p7', name: 'Ada Lovelace' } })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Apply' }))

    expect(await within(panel).findByText('Renamed "Person 7" to "Ada Lovelace"; the person label on 4 video(s) was updated')).toBeInTheDocument()
    expect(mocks.previewClusterName).toHaveBeenCalledWith('c_p7', 'Ada Lovelace', 'Person 7')
    expect(mocks.applyClusterName).toHaveBeenCalledWith('c_p7', 'Ada Lovelace', 'Person 7', 'tok')
    expect((mocks.state.refreshFaces as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
    expect((mocks.state.refreshVideos as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
    expect((mocks.state.refreshPersons as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
  })

  it('explains a rename that became a merge with an identified person', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    mocks.getClusterNameSuggestions.mockResolvedValue({ suggestions: [nameSuggestion({ candidates: [{ name: 'Alice', score: 0.9, inCluster: 2, inLibrary: 6 }] })], total: 1 })
    mocks.applyClusterName.mockResolvedValue({ merged: true, videos: 2, cluster: { id: 'c_alice', name: 'Alice' } })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Apply' }))

    expect(await within(panel).findByText(
      'Merged "Person 7" into "Alice" — the name matched an identified person, so both halves became one',
    )).toBeInTheDocument()
  })

  it('stops after a cancelled review and keeps the failure inline', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    mocks.getClusterNameSuggestions.mockResolvedValue({ suggestions: [nameSuggestion()], total: 1 })
    renderPage()

    mocks.review.mockResolvedValueOnce(null)
    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(mocks.review).toHaveBeenCalled())
    // A cancelled review refreshes nothing and claims nothing.
    expect((mocks.state.refreshFaces as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
    expect(within(panel).queryByText(/^Renamed /)).not.toBeInTheDocument()

    mocks.review.mockRejectedValueOnce(new Error('preview refused'))
    await userEvent.click(within(panel).getByRole('button', { name: 'Apply' }))
    expect(await within(panel).findByText('Apply failed: preview refused')).toBeInTheDocument()
  })

  it('bulk-applies the high-confidence rows and counts skips and failures', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    mocks.getClusterNameSuggestions.mockResolvedValue({
      suggestions: [
        nameSuggestion({ clusterId: 'c_p7', clusterName: 'Person 7', candidates: [{ name: 'Ada', score: 0.9, inCluster: 2, inLibrary: 4 }] }),
        nameSuggestion({ clusterId: 'c_p8', clusterName: 'Person 8', candidates: [{ name: 'Grace', score: 0.8, inCluster: 2, inLibrary: 3 }] }),
        nameSuggestion({ clusterId: 'c_p9', clusterName: 'Person 9', candidates: [{ name: 'Alan', score: 0.7, inCluster: 2, inLibrary: 2 }] }),
      ],
      total: 3,
    })
    mocks.review
      .mockImplementationOnce(async (_load: unknown, apply: (token: string) => Promise<unknown>) => apply('t1'))
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('locked'))
    mocks.applyClusterName.mockResolvedValue({ merged: false, videos: 1, cluster: { id: 'c_p7', name: 'Ada' } })
    renderPage()

    const panel = await openPanel()
    await userEvent.click(await within(panel).findByRole('button', { name: 'Apply all high confidence (3)' }))

    expect(await within(panel).findByText(
      'Applied 1/3 names; 0 reviewed merges; 1 skipped; 1 failed. Last error: locked. Failed rows can be retried individually.',
    )).toBeInTheDocument()
    expect((mocks.state.refreshFaces as ReturnType<typeof vi.fn>)).toHaveBeenCalled()
  })
})

describe('Person cards', () => {
  it('opens the face manager from edit mode and closes it again', async () => {
    setClusters([cluster('c_alice', 'Alice', 4)])
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: /Edit/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Manage faces' }))
    expect(await screen.findByRole('dialog', { name: 'Manage faces' })).toHaveTextContent('Alice')

    await userEvent.click(screen.getByRole('button', { name: 'close manager' }))
    expect(screen.queryByRole('dialog', { name: 'Manage faces' })).not.toBeInTheDocument()
  })

  it('leaves the name untouched on Escape or Cancel', async () => {
    setClusters([cluster('c_p7', 'Person 7', 2)])
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }))
    await userEvent.click(screen.getByTitle('Rename'))
    const input = screen.getByDisplayValue('Person 7')
    await userEvent.clear(input)
    await userEvent.type(input, 'Ada')
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByDisplayValue('Ada')).not.toBeInTheDocument()
    expect((mocks.state.renameFaceCluster as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()

    await userEvent.click(screen.getByTitle('Rename'))
    await userEvent.type(screen.getByDisplayValue('Person 7'), 'Ada')
    await userEvent.click(screen.getByTitle('Cancel'))
    expect((mocks.state.renameFaceCluster as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })
})

describe('Person section paging', () => {
  it('shows 300 cards first and reveals the rest on demand', async () => {
    // Named people live in a collapsible section that pages in blocks of 300;
    // the unnamed pool is windowed separately and would render every row.
    const named = Array.from({ length: 301 }, (_unused, index) => cluster(`c_n${index}`, `Name ${index}`, 2))
    setClusters(named)
    renderPage()

    expect(await screen.findByText('Name 0')).toBeInTheDocument()
    expect(screen.queryByText('Name 300')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Show more (1 left)' }))
    expect(await screen.findByText('Name 300')).toBeInTheDocument()
  })
})
