import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ShotsModal } from './shots-modal'
import { ApiError } from '@/lib/api'
import type { FaceCatalogEntry, FaceClusterInfo, VideoFile, VideoShot } from '@/lib/types'

// The modal reads shots and faces, saves covers, moves faces and deletes the
// file; every endpoint plus the four store actions is replaced here.
const mocks = vi.hoisted(() => ({
  getVideoShots: vi.fn(),
  regenerateVideoShots: vi.fn(),
  getVideoFaces: vi.fn(),
  moveFaces: vi.fn(),
  getFaceDeleteImpact: vi.fn(),
  deleteFace: vi.fn(),
  reanalyzeFaces: vi.fn(),
  getFaceEngineStatus: vi.fn(),
  refreshFaces: vi.fn(),
  setVideoCover: vi.fn(),
  deleteVideos: vi.fn(),
  flags: { local: true, clusters: [] as FaceClusterInfo[] },
}))

vi.mock('@/lib/api', () => ({
  api: {
    getVideoShots: (...args: unknown[]) => mocks.getVideoShots(...args),
    regenerateVideoShots: (...args: unknown[]) => mocks.regenerateVideoShots(...args),
    getVideoFaces: (...args: unknown[]) => mocks.getVideoFaces(...args),
    moveFaces: (...args: unknown[]) => mocks.moveFaces(...args),
    getFaceDeleteImpact: (...args: unknown[]) => mocks.getFaceDeleteImpact(...args),
    deleteFace: (...args: unknown[]) => mocks.deleteFace(...args),
    reanalyzeFaces: (...args: unknown[]) => mocks.reanalyzeFaces(...args),
    getFaceEngineStatus: (...args: unknown[]) => mocks.getFaceEngineStatus(...args),
  },
  ApiError: class ApiError extends Error {
    status: number
    code?: string
    constructor(message: string, status: number, code?: string) { super(message); this.status = status; this.code = code }
  },
  get isLocalClient() { return mocks.flags.local },
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    refreshFaces: (...args: unknown[]) => mocks.refreshFaces(...args),
    setVideoCover: (...args: unknown[]) => mocks.setVideoCover(...args),
    deleteVideos: (...args: unknown[]) => mocks.deleteVideos(...args),
    faceClusters: mocks.flags.clusters,
  }),
}))

// The name-suggestion dialog talks to the server; not part of this suite.
vi.mock('./person-name-suggestions', () => ({
  PersonNameSuggestionsDialog: () => <div data-testid="name-suggestions" />,
}))

const toast = vi.fn()
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

const video = {
  id: 'v1',
  name: 'Sunrise.mp4',
  path: 'C:\\Media\\Sunrise.mp4',
  meta: {},
} as unknown as VideoFile

function shots(n: number, version = 1): VideoShot[] {
  return Array.from({ length: n }, (_, index) => ({ index, url: `/shots/v1/${version}/${index}.jpg`, time: index * 30 }))
}

function face(id: string, clusterId: string): FaceCatalogEntry {
  return {
    id, videoId: 'v1', videoName: 'Sunrise.mp4', clusterId, clusterName: clusterId === 'c1' ? 'Ada' : 'Grace',
    thumbUrl: `/faces/${id}.jpg`, engine: 'insightface', createdAt: 1,
  }
}

const onClose = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mocks.flags.local = true
  mocks.flags.clusters = []
  mocks.getVideoShots.mockResolvedValue({ shots: shots(3), version: 1, mode: 'random' })
  mocks.regenerateVideoShots.mockResolvedValue({ shots: shots(3, 2), version: 2, mode: 'scene' })
  mocks.getVideoFaces.mockResolvedValue({ faces: [] })
  mocks.moveFaces.mockResolvedValue({ moved: 1, name: 'Grace' })
  mocks.getFaceDeleteImpact.mockResolvedValue({ previewToken: 'pt' })
  mocks.deleteFace.mockResolvedValue({ success: true })
  mocks.reanalyzeFaces.mockResolvedValue({ queued: 1 })
  mocks.getFaceEngineStatus.mockResolvedValue({ running: false, currentVideoId: null })
  mocks.refreshFaces.mockResolvedValue(undefined)
  mocks.setVideoCover.mockResolvedValue(undefined)
  mocks.deleteVideos.mockResolvedValue({ deleted: ['v1'], kept: [] })
})

async function open() {
  render(<ShotsModal video={video} onClose={onClose} />)
  return screen.findByRole('dialog', { name: 'Video shots' })
}

describe('ShotsModal', () => {
  it('loads the screenshots with their count in the title', async () => {
    await open()

    expect(await screen.findByText('Sunrise.mp4')).toBeInTheDocument()
    expect(screen.getByText('Random Shots (3)')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Zoom shot 2/ })).toBeInTheDocument()
  })

  it('marks a shot as the cover and confirms the save', async () => {
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Set shot 1 as cover' }))

    await waitFor(() => expect(mocks.setVideoCover).toHaveBeenCalledWith('v1', 0, 1))
    expect(await screen.findByRole('status')).toHaveTextContent('Cover updated')
  })

  it('reports a failed cover save', async () => {
    mocks.setVideoCover.mockRejectedValueOnce(new Error('write protected'))
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Set shot 1 as cover' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to save cover: write protected')
  })

  it('regenerates and switches to the scene-detection mode', async () => {
    await open()
    await screen.findByText('Random Shots (3)')
    await userEvent.click(screen.getByRole('button', { name: /Regenerate/ }))

    await waitFor(() => expect(mocks.regenerateVideoShots).toHaveBeenCalledWith('v1'))
    expect(await screen.findByText('Scene Chapter Shots (3)')).toBeInTheDocument()
    expect(screen.getByText('scene detection')).toBeInTheDocument()
  })

  it('shows the failure state with a retry on the host', async () => {
    mocks.regenerateVideoShots.mockResolvedValueOnce({ shots: shots(3), version: 1, mode: 'random' })
    mocks.getVideoShots.mockRejectedValueOnce(new Error('ffmpeg is missing'))
    await open()

    expect(await screen.findByText('ffmpeg is missing')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    // Retrying means regenerating the cache, not re-reading a stale index.
    await waitFor(() => expect(mocks.regenerateVideoShots).toHaveBeenCalledWith('v1'))
  })

  it('explains a host-only generation to a LAN client instead of offering a retry', async () => {
    mocks.flags.local = false
    mocks.getVideoShots.mockRejectedValueOnce(new ApiError('nope', 409, 'shots-host-generation'))
    render(<ShotsModal video={video} onClose={onClose} />)

    expect(await screen.findByText(/Screenshots have not been generated on the host machine yet/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    // Host-only actions are hidden entirely on a LAN client.
    expect(screen.queryByRole('button', { name: /Regenerate/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete this video file' })).not.toBeInTheDocument()
  })

  it('deletes the video file to the recycle bin and closes', async () => {
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete this video file' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.deleteVideos).toHaveBeenCalledWith(['v1']))
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps the modal open when the file could not be deleted', async () => {
    mocks.deleteVideos.mockResolvedValueOnce({ deleted: [], kept: [{ id: 'v1', error: 'file is locked' }] })
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete this video file' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The file could not be deleted: file is locked'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('moves a detected face to another person', async () => {
    mocks.flags.clusters = [
      { id: 'c2', name: 'Grace', faceCount: 1, videoIds: ['v1'], repFaceUrl: '/faces/c2.jpg' },
    ]
    mocks.getVideoFaces.mockResolvedValue({ faces: [face('f1', 'c1')] })
    await open()

    const select = await screen.findByRole('combobox', { name: /Move this face to another person/ })
    await userEvent.selectOptions(select, 'c2')

    await waitFor(() => expect(mocks.moveFaces).toHaveBeenCalledWith(['f1'], { clusterId: 'c2' }))
    expect(toast).toHaveBeenCalledWith('Face moved to "Grace"', 'success')
    expect(mocks.refreshFaces).toHaveBeenCalled()
  })

  it('creates a new person from a detected face', async () => {
    mocks.getVideoFaces.mockResolvedValue({ faces: [face('f1', 'c1')] })
    await open()
    const select = await screen.findByRole('combobox', { name: /Move this face to another person/ })
    await userEvent.selectOptions(select, '__new__')

    await waitFor(() => expect(mocks.moveFaces).toHaveBeenCalledWith(['f1'], {}))
    expect(toast).toHaveBeenCalledWith('Face moved to the new person "Grace"', 'success')
  })

  it('removes a face as a false positive using the impact token', async () => {
    mocks.getVideoFaces.mockResolvedValue({ faces: [face('f1', 'c1')] })
    await open()
    await userEvent.click(await screen.findByRole('button', { name: /False positive/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.deleteFace).toHaveBeenCalledWith('f1', true, 'pt'))
    expect(toast).toHaveBeenCalledWith('Face removed and marked as false positive', 'success')
  })

  it('reports a failed face removal', async () => {
    mocks.getVideoFaces.mockResolvedValue({ faces: [face('f1', 'c1')] })
    mocks.deleteFace.mockRejectedValueOnce(new Error('403'))
    await open()
    await userEvent.click(await screen.findByRole('button', { name: /False positive/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not remove the face: 403', 'error'))
  })

  it('queues a per-video face re-analysis', async () => {
    mocks.getVideoFaces.mockResolvedValue({ faces: [face('f1', 'c1')] })
    await open()
    await userEvent.click(await screen.findByRole('button', { name: /Re-analyze faces/ }))

    await waitFor(() => expect(mocks.reanalyzeFaces).toHaveBeenCalledWith(['v1']))
    expect(await screen.findByRole('button', { name: /Re-analyzing/ })).toBeInTheDocument()
  })

  it('reports a rejected re-analysis queue request', async () => {
    mocks.getVideoFaces.mockResolvedValue({ faces: [face('f1', 'c1')] })
    mocks.reanalyzeFaces.mockRejectedValueOnce(new Error('queue full'))
    await open()
    await userEvent.click(await screen.findByRole('button', { name: /Re-analyze faces/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not queue re-analysis: queue full', 'error'))
    expect(await screen.findByRole('button', { name: /Re-analyze faces/ })).toBeInTheDocument()
  })

  it('opens the zoom preview and steps with the arrow keys', async () => {
    await open()
    await userEvent.click(await screen.findByRole('button', { name: /Zoom shot 1/ }))

    const preview = await screen.findByRole('dialog', { name: 'Shot preview' })
    expect(preview).toBeInTheDocument()
    expect(screen.getByText(/1 \/ 3/)).toBeInTheDocument()

    await userEvent.keyboard('{ArrowRight}')
    expect(await screen.findByText(/2 \/ 3/)).toBeInTheDocument()

    // Escape closes the viewer but not the modal around it: the preview dialog
    // owns Escape while it is open (the shell must not close underneath it).
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByText(/2 \/ 3/)).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    // With the viewer gone, the next Escape does close the modal.
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
  })

  it('reports an empty face list without inventing faces', async () => {
    await open()
    expect(await screen.findByText('No faces detected in this video yet.')).toBeInTheDocument()
  })
})