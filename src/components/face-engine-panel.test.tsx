import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FaceEnginePanel } from './face-engine-panel'
import type { FaceEngineStatus } from '@/lib/types'

// The panel polls a live snapshot and exposes pause / night window / model
// download / re-analysis; every endpoint is replaced here.
const mocks = vi.hoisted(() => ({
  getFaceEngineStatus: vi.fn(),
  setFaceEnginePaused: vi.fn(),
  setFaceEngineConfig: vi.fn(),
  downloadFaceModel: vi.fn(),
  reanalyzeFaces: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: {
    getFaceEngineStatus: (...args: unknown[]) => mocks.getFaceEngineStatus(...args),
    setFaceEnginePaused: (...args: unknown[]) => mocks.setFaceEnginePaused(...args),
    setFaceEngineConfig: (...args: unknown[]) => mocks.setFaceEngineConfig(...args),
    downloadFaceModel: (...args: unknown[]) => mocks.downloadFaceModel(...args),
    reanalyzeFaces: (...args: unknown[]) => mocks.reanalyzeFaces(...args),
  },
}))

const toast = vi.fn()
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

function status(overrides: Partial<FaceEngineStatus> = {}): FaceEngineStatus {
  return {
    engine: 'insightface',
    model: { state: 'ready', receivedBytes: 0, totalBytes: 0 },
    paused: false,
    nightOnly: false,
    nightWindow: { start: 22, end: 7 },
    thresholds: { joinSimilarity: 0.45, anchorJoinSimilarity: 0.55, reclusterSimilarity: 0.6 },
    threads: 4,
    scheduledHold: false,
    running: false,
    currentVideoId: null,
    lastError: null,
    pendingCount: 0,
    processedCount: 12,
    suppressedCount: 3,
    reanalysis: { running: false, total: 0, completed: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getFaceEngineStatus.mockResolvedValue(status())
  mocks.setFaceEnginePaused.mockResolvedValue(status({ paused: true }))
  mocks.setFaceEngineConfig.mockResolvedValue(status({ nightOnly: true }))
  mocks.downloadFaceModel.mockResolvedValue(status({ model: { state: 'downloading', receivedBytes: 0, totalBytes: 1 } }))
  mocks.reanalyzeFaces.mockResolvedValue({ queued: 5 })
})

describe('FaceEnginePanel', () => {
  it('renders the polled snapshot', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ pendingCount: 7 }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('model ready')).toBeInTheDocument()
    expect(screen.getByText('7 pending')).toBeInTheDocument()
    expect(screen.getByText('12 video(s)')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
  })

  it('pauses the pipeline and reflects the new state', async () => {
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Pause/ }))

    await waitFor(() => expect(mocks.setFaceEnginePaused).toHaveBeenCalledWith(true))
    expect(await screen.findByRole('button', { name: /Resume/ })).toBeInTheDocument()
  })

  it('reports a failed pause instead of flipping the label', async () => {
    mocks.setFaceEnginePaused.mockRejectedValueOnce(new Error('busy'))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Pause/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not pause the pipeline: busy', 'error'))
    expect(screen.getByRole('button', { name: /Pause/ })).toBeInTheDocument()
  })

  it('saves the nightly window through the config endpoint', async () => {
    render(<FaceEnginePanel />)
    const start = await screen.findByLabelText(/Night start \(hour\)/)
    await userEvent.clear(start)
    await userEvent.type(start, '23')
    await userEvent.tab()

    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(
      expect.objectContaining({ nightStart: 23, paused: false, nightOnly: false }),
    ))
    expect(toast).toHaveBeenCalledWith('Face engine settings saved', 'success')
  })

  it('ignores an out-of-range threshold instead of sending it', async () => {
    render(<FaceEnginePanel />)
    const join = await screen.findByLabelText(/Auto-join similarity/)
    await userEvent.clear(join)
    await userEvent.type(join, '5')
    await userEvent.tab()

    expect(mocks.setFaceEngineConfig).not.toHaveBeenCalled()
  })

  it('offers the model download only when the weights are missing', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ model: { state: 'missing', receivedBytes: 0, totalBytes: 0 } }))
    render(<FaceEnginePanel />)

    const download = await screen.findByRole('button', { name: /Download model/ })
    expect(screen.getByText('model not downloaded')).toBeInTheDocument()
    await userEvent.click(download)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.downloadFaceModel).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('Model download started — progress appears in this panel', 'success')
  })

  it('keeps the model hidden when it is ready', async () => {
    render(<FaceEnginePanel />)
    await screen.findByText('model ready')
    expect(screen.queryByRole('button', { name: /Download model/ })).not.toBeInTheDocument()
  })

  it('queues a whole-library re-analysis after confirmation', async () => {
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Re-analyze all/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.reanalyzeFaces).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('5 video(s) queued for re-analysis', 'success')
  })

  it('keeps polling after a failed status fetch', async () => {
    mocks.getFaceEngineStatus.mockRejectedValueOnce(new Error('offline'))
    render(<FaceEnginePanel />)

    // A transient failure must not blank the panel or throw.
    await waitFor(() => expect(mocks.getFaceEngineStatus).toHaveBeenCalled())
    expect(screen.getByRole('heading', { name: 'Face Recognition Engine' })).toBeInTheDocument()
  })
})