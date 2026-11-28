import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FaceClusterManager } from './face-cluster-manager'
import type { FaceCatalogEntry, FaceClusterInfo, SimilarClusterInfo } from '@/lib/types'

// The manager reads the face catalog and similar-group suggestions from the
// API and commits through the store; the reviewed-merge wrapper is replaced
// by a pass-through so the suite asserts this dialog's behaviour directly.
const mocks = vi.hoisted(() => ({
  getClusterFaces: vi.fn(),
  getSimilarClusters: vi.fn(),
  moveFaces: vi.fn(),
  getFaceDeleteImpact: vi.fn(),
  deleteFace: vi.fn(),
  excludeMergeSuggestion: vi.fn(),
  refreshFaces: vi.fn(),
  storeMerge: vi.fn(),
  flags: { local: true, mergeOk: true, clusters: [] as FaceClusterInfo[] },
}))

vi.mock('@/lib/api', () => ({
  api: {
    getClusterFaces: (...args: unknown[]) => mocks.getClusterFaces(...args),
    getSimilarClusters: (...args: unknown[]) => mocks.getSimilarClusters(...args),
    moveFaces: (...args: unknown[]) => mocks.moveFaces(...args),
    getFaceDeleteImpact: (...args: unknown[]) => mocks.getFaceDeleteImpact(...args),
    deleteFace: (...args: unknown[]) => mocks.deleteFace(...args),
    excludeMergeSuggestion: (...args: unknown[]) => mocks.excludeMergeSuggestion(...args),
  },
  get isLocalClient() { return mocks.flags.local },
}))

const cluster: FaceClusterInfo = { id: 'c1', name: 'Ada', faceCount: 2, videoIds: ['v1'], repFaceUrl: '/faces/c1.jpg' }
const other: FaceClusterInfo = { id: 'c2', name: 'Grace', faceCount: 1, videoIds: ['v2'], repFaceUrl: '/faces/c2.jpg' }

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    faceClusters: mocks.flags.clusters,
    refreshFaces: (...args: unknown[]) => mocks.refreshFaces(...args),
    mergeFaceClusters: (...args: unknown[]) => mocks.storeMerge(...args),
  }),
}))

vi.mock('./face-merge-review', () => ({
  useReviewedFaceMerge: (commit: (source: string, target: string) => Promise<unknown>) => ({
    mergeFaceClusters: async (source: string, target: string) => {
      await commit(source, target)
      return mocks.flags.mergeOk
    },
    dialog: null,
  }),
}))

const toast = vi.fn()
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

function face(id: string, videoName: string): FaceCatalogEntry {
  return { id, videoId: `vid-${id}`, videoName, clusterId: 'c1', clusterName: 'Ada', thumbUrl: `/thumb/${id}.jpg`, engine: 'insightface', createdAt: 1 }
}

const similar: SimilarClusterInfo = { id: 's1', name: 'Grace-2', faceUrl: '/faces/s1.jpg', faceCount: 2, videoCount: 2, similarity: 0.82, anchored: false }

const onClose = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mocks.flags.local = true
  mocks.flags.mergeOk = true
  mocks.flags.clusters = [cluster, other]
  mocks.getClusterFaces.mockResolvedValue({ faces: [face('f1', 'A.mp4'), face('f2', 'B.mp4')], engine: 'insightface' })
  mocks.getSimilarClusters.mockResolvedValue({ clusters: [similar] })
  mocks.moveFaces.mockResolvedValue({ moved: 2, name: 'Grace' })
  mocks.getFaceDeleteImpact.mockResolvedValue({ previewToken: 'pt' })
  mocks.deleteFace.mockResolvedValue({ success: true })
  mocks.excludeMergeSuggestion.mockResolvedValue({ success: true })
  mocks.refreshFaces.mockResolvedValue(undefined)
  mocks.storeMerge.mockResolvedValue(undefined)
})

async function openManager() {
  render(<FaceClusterManager cluster={cluster} onClose={onClose} />)
  return screen.findByRole('dialog', { name: 'Manage faces of Ada' })
}

describe('FaceClusterManager', () => {
  it('loads the face grid and tracks the selection', async () => {
    await openManager()
    await userEvent.click(await screen.findByTitle('A.mp4'))
    await userEvent.click(screen.getByTitle('B.mp4'))

    expect(screen.getByText(/2 face\(s\) · server engine · 2 selected/)).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Move selected faces to another person' })).toBeEnabled()
  })

  it('moves the selected faces to another person and refreshes', async () => {
    await openManager()
    await userEvent.click(await screen.findByTitle('A.mp4'))
    await userEvent.click(screen.getByTitle('B.mp4'))
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Move selected faces to another person' }), 'c2')

    await waitFor(() => expect(mocks.moveFaces).toHaveBeenCalledWith(['f1', 'f2'], { clusterId: 'c2' }))
    expect(toast).toHaveBeenCalledWith('2 face(s) moved to "Grace"', 'success')
    expect(mocks.refreshFaces).toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTitle('A.mp4')).toHaveAttribute('aria-pressed', 'false'))
  })

  it('reports a failed move and keeps the selection for retry', async () => {
    mocks.moveFaces.mockRejectedValueOnce(new Error('boom'))
    await openManager()
    await userEvent.click(await screen.findByTitle('A.mp4'))
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Move selected faces to another person' }), 'c2')

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Move failed: boom', 'error'))
    expect(screen.getByText(/2 face\(s\) · server engine · 1 selected/)).toBeInTheDocument()
  })

  it('marks false positives after confirmation, using the impact preview token', async () => {
    await openManager()
    await userEvent.click(await screen.findByTitle('A.mp4'))
    await userEvent.click(screen.getByRole('button', { name: /Mark false positive \(1\)/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.deleteFace).toHaveBeenCalledWith('f1', true, 'pt'))
    expect(mocks.getFaceDeleteImpact).toHaveBeenCalledWith('f1', true)
    expect(toast).toHaveBeenCalledWith('1 face(s) removed and marked as false positives', 'success')
  })

  it('keeps only the failed rows selected after a partial removal', async () => {
    mocks.deleteFace.mockImplementation(async (id: string) => {
      if (id === 'f2') throw new Error('403')
      return { success: true }
    })
    await openManager()
    await userEvent.click(await screen.findByTitle('A.mp4'))
    await userEvent.click(screen.getByTitle('B.mp4'))
    await userEvent.click(screen.getByRole('button', { name: /Mark false positive \(2\)/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      '1 face(s) removed, 1 failed — the failed rows are still selected for a retry', 'error'))
    expect(screen.getByText(/2 face\(s\) · server engine · 1 selected/)).toBeInTheDocument()
    expect(screen.getByTitle('B.mp4 (selected)')).toBeInTheDocument()
  })

  it('excludes a similar pair after confirmation and drops the card', async () => {
    await openManager()
    await userEvent.click(await screen.findByRole('button', { name: /Not same/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.excludeMergeSuggestion).toHaveBeenCalledWith('c1', 's1'))
    await waitFor(() => expect(screen.queryByText('Grace-2')).not.toBeInTheDocument())
  })

  it('shows an empty group when loading faces fails', async () => {
    mocks.getClusterFaces.mockRejectedValueOnce(new Error('offline'))
    await openManager()

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not load faces: offline', 'error'))
    expect(screen.getByText('No faces left in this group.')).toBeInTheDocument()
  })

  it('merges the whole group into another person and closes', async () => {
    await openManager()
    await screen.findByTitle('A.mp4')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Merge this person into another person' }), 'c2')

    await waitFor(() => expect(mocks.storeMerge).toHaveBeenCalledWith('c1', 'c2'))
    expect(toast).toHaveBeenCalledWith('Merge completed — details saved in Merge history', 'success')
    expect(onClose).toHaveBeenCalled()
  })

  it('hides the false-positive action for LAN clients', async () => {
    mocks.flags.local = false
    await openManager()
    await screen.findByTitle('A.mp4')

    expect(screen.queryByRole('button', { name: /Mark false positive/ })).not.toBeInTheDocument()
  })

  it('absorbs a suggested group and reloads both lists', async () => {
    await openManager()
    await userEvent.click(await screen.findByRole('button', { name: 'Merge in' }))

    await waitFor(() => expect(mocks.storeMerge).toHaveBeenCalledWith('s1', 'c1'))
    expect(toast).toHaveBeenCalledWith('Merge completed — details saved in Merge history', 'success')
    await waitFor(() => expect(mocks.getClusterFaces).toHaveBeenCalledTimes(2))
    expect(mocks.getSimilarClusters).toHaveBeenCalledTimes(2)
    // The dialog stays open: absorbing a suggestion is not a full merge-out.
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reports a failed suggestion merge', async () => {
    mocks.storeMerge.mockRejectedValueOnce(new Error('server busy'))
    await openManager()
    await userEvent.click(await screen.findByRole('button', { name: 'Merge in' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Merge failed: server busy', 'error'))
    expect(mocks.getClusterFaces).toHaveBeenCalledTimes(1)
  })

  it('reports a failed exclusion', async () => {
    mocks.excludeMergeSuggestion.mockRejectedValueOnce(new Error('403'))
    await openManager()
    await userEvent.click(await screen.findByRole('button', { name: /Not same/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not exclude the pair: 403', 'error'))
    expect(screen.getByText('Grace-2')).toBeInTheDocument()
  })

  it('reports a failed merge into a chosen person', async () => {
    mocks.storeMerge.mockRejectedValueOnce(new Error('locked'))
    await openManager()
    await screen.findByTitle('A.mp4')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Merge this person into another person' }), 'c2')

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Merge failed: locked', 'error'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps the dialog open when the reviewed merge was declined', async () => {
    mocks.flags.mergeOk = false
    await openManager()
    await screen.findByTitle('A.mp4')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Merge this person into another person' }), 'c2')

    await waitFor(() => expect(mocks.storeMerge).toHaveBeenCalledWith('c1', 'c2'))
    expect(onClose).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('does not reload when the reviewed suggestion merge was declined', async () => {
    mocks.flags.mergeOk = false
    await openManager()
    await userEvent.click(await screen.findByRole('button', { name: /Merge in/ }))

    await waitFor(() => expect(mocks.storeMerge).toHaveBeenCalledWith('s1', 'c1'))
    expect(mocks.getClusterFaces).toHaveBeenCalledTimes(1)
    expect(mocks.getSimilarClusters).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
  })

  it('selects every face at once and clears the batch', async () => {
    await openManager()
    await screen.findByTitle('A.mp4')

    await userEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByText(/2 face\(s\) · server engine · 2 selected/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Select all' })).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: /Clear \(2\)/ }))
    expect(screen.getByText(/2 face\(s\) · server engine/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Clear \(/ })).not.toBeInTheDocument()
  })

  it('splits the selection into a brand-new person', async () => {
    mocks.getClusterFaces.mockResolvedValue({
      faces: [face('f1', 'A.mp4'), { ...face('f3', 'C.mp4'), videoName: undefined }],
      engine: 'insightface',
    })
    await openManager()
    await userEvent.click(await screen.findByTitle('A.mp4'))
    // A face from a video the index no longer names falls back to its id.
    await userEvent.click(screen.getByTitle('vid-f3'))
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Move selected faces to another person' }), '__new__')

    await waitFor(() => expect(mocks.moveFaces).toHaveBeenCalledWith(['f1', 'f3'], {}))
    expect(toast).toHaveBeenCalledWith('2 face(s) moved to "Grace"', 'success')
  })

  it('closes on cancel and on a backdrop click, but not on an inner click', async () => {
    await openManager()
    await screen.findByTitle('A.mp4')
    const dialog = screen.getByRole('dialog', { name: 'Manage faces of Ada' })

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(onClose).toHaveBeenCalledTimes(1)

    await userEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(2)

    await userEvent.click(screen.getByTitle('A.mp4'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('refuses to close while a batch is in flight', async () => {
    mocks.moveFaces.mockImplementation(() => new Promise(() => {}))
    await openManager()
    await userEvent.click(await screen.findByTitle('A.mp4'))
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Move selected faces to another person' }), 'c2')

    await waitFor(() => expect(screen.getByRole('button', { name: 'Close face manager' })).toBeDisabled())
    const dialog = screen.getByRole('dialog', { name: 'Manage faces of Ada' })
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await userEvent.click(dialog)

    expect(onClose).not.toHaveBeenCalled()
  })

  it('lists named people before unnamed groups in numeric order', async () => {
    mocks.flags.clusters = [
      cluster,
      { id: 'c9', name: 'Person 2', faceCount: 1, videoIds: ['v9'], repFaceUrl: '/f/c9.jpg' },
      { id: 'c4', name: 'Person 12', faceCount: 1, videoIds: ['v4'], repFaceUrl: '/f/c4.jpg' },
      { id: 'c3', name: 'Zoe', faceCount: 1, videoIds: ['v3'], repFaceUrl: '/f/c3.jpg' },
    ]
    await openManager()
    await screen.findByTitle('A.mp4')

    const merge = screen.getByRole('combobox', { name: 'Merge this person into another person' })
    const labels = Array.from(merge.querySelectorAll('option')).map(o => o.textContent)
    expect(labels).toEqual(['Merge this person into…', 'Zoe', 'Person 2', 'Person 12'])
  })
})