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
  importFaceModel: vi.fn(),
  getBrowseDir: vi.fn(),
  reanalyzeFaces: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: {
    getFaceEngineStatus: (...args: unknown[]) => mocks.getFaceEngineStatus(...args),
    setFaceEnginePaused: (...args: unknown[]) => mocks.setFaceEnginePaused(...args),
    setFaceEngineConfig: (...args: unknown[]) => mocks.setFaceEngineConfig(...args),
    downloadFaceModel: (...args: unknown[]) => mocks.downloadFaceModel(...args),
    importFaceModel: (...args: unknown[]) => mocks.importFaceModel(...args),
    getBrowseDir: (...args: unknown[]) => mocks.getBrowseDir(...args),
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
  mocks.importFaceModel.mockResolvedValue(status({ model: { state: 'ready', receivedBytes: 1, totalBytes: 1 } }))
  mocks.getBrowseDir.mockResolvedValue({
    current: 'C:\\Downloads',
    parent: 'C:\\',
    entries: [{ name: 'buffalo_l.zip', path: 'C:\\Downloads\\buffalo_l.zip', kind: 'zip' }],
  })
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

  it('imports a picked model archive through the zip picker', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ model: { state: 'missing', receivedBytes: 0, totalBytes: 0 } }))
    render(<FaceEnginePanel />)

    await userEvent.click(await screen.findByRole('button', { name: /Import zip/ }))
    expect(await screen.findByRole('dialog', { name: 'Import the model archive (buffalo_l.zip)' })).toBeInTheDocument()
    expect(await screen.findByText('buffalo_l.zip')).toBeInTheDocument()
    await userEvent.click(screen.getByText('buffalo_l.zip'))

    await waitFor(() => expect(mocks.importFaceModel).toHaveBeenCalledWith('C:\\Downloads\\buffalo_l.zip'))
    expect(toast).toHaveBeenCalledWith('Model archive imported — the pipeline can start now', 'success')
    expect(await screen.findByText('model ready')).toBeInTheDocument()
  })

  it('reports a failed model import without flipping the model state', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ model: { state: 'missing', receivedBytes: 0, totalBytes: 0 } }))
    mocks.importFaceModel.mockRejectedValueOnce(new Error('package is missing w600k_r50.onnx'))
    render(<FaceEnginePanel />)

    await userEvent.click(await screen.findByRole('button', { name: /Import zip/ }))
    await userEvent.click(await screen.findByText('buffalo_l.zip'))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not import the model archive: package is missing w600k_r50.onnx', 'error'))
    expect(screen.getByText('model not downloaded')).toBeInTheDocument()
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

  it('turns the nightly window on while carrying the pause state along', async () => {
    mocks.setFaceEngineConfig.mockResolvedValue(status({ nightOnly: true, paused: true }))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Night only/ }))

    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith({
      paused: false,
      nightOnly: true,
      nightStart: 22,
      nightEnd: 7,
    }))
  })

  it('reports a failed night schedule change', async () => {
    mocks.setFaceEngineConfig.mockRejectedValueOnce(new Error('bad window'))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Night only/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not enable the night schedule: bad window', 'error'))
  })

  it('reports a failed settings save', async () => {
    mocks.setFaceEngineConfig.mockRejectedValueOnce(new Error('read-only'))
    render(<FaceEnginePanel />)
    const end = await screen.findByLabelText(/Night end \(hour\)/)
    await userEvent.clear(end)
    await userEvent.type(end, '6')
    await userEvent.tab()

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not save face engine settings: read-only', 'error'))
    expect(screen.queryByText('Face engine settings saved')).not.toBeInTheDocument()
  })

  it('reports a failed model download start', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ model: { state: 'missing', receivedBytes: 0, totalBytes: 0 } }))
    mocks.downloadFaceModel.mockRejectedValueOnce(new Error('proxy down'))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Download model/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not start the model download: proxy down', 'error'))
  })

  it('reports a failed re-analysis queue', async () => {
    mocks.reanalyzeFaces.mockRejectedValueOnce(new Error('queue full'))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Re-analyze all/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not queue re-analysis: queue full', 'error'))
  })

  it('clears the thread cap when the field is emptied', async () => {
    render(<FaceEnginePanel />)
    const threads = await screen.findByLabelText(/Inference threads/)
    await userEvent.clear(threads)
    await userEvent.tab()

    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(
      expect.objectContaining({ threads: null, paused: false, nightOnly: false }),
    ))
  })

  it('commits a valid thread cap and ignores a fractional one', async () => {
    render(<FaceEnginePanel />)
    const threads = await screen.findByLabelText(/Inference threads/)

    await userEvent.clear(threads)
    await userEvent.type(threads, '2.5')
    await userEvent.tab()
    expect(mocks.setFaceEngineConfig).not.toHaveBeenCalled()

    await userEvent.clear(threads)
    await userEvent.type(threads, '6')
    await userEvent.tab()
    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(expect.objectContaining({ threads: 6 })))
  })

  it('shows download progress as a percentage once the total is known', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({
      model: { state: 'downloading', receivedBytes: 250, totalBytes: 1000 },
    }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('downloading model (25%)')).toBeInTheDocument()
  })

  it('shows received megabytes when the total size is unknown', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({
      model: { state: 'downloading', receivedBytes: 2 * 1024 * 1024, totalBytes: 0 },
    }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('downloading model (2 MB)')).toBeInTheDocument()
  })

  it('shows the failure detail of a broken model and re-offers the download', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({
      model: { state: 'error', receivedBytes: 0, totalBytes: 0, error: 'sha256 mismatch' },
    }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('model download failed: sha256 mismatch')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Download model/ })).toBeEnabled()
  })

  it('shows a disabled model as such', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ model: { state: 'disabled', receivedBytes: 0, totalBytes: 0 } }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('model disabled')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Download model/ })).not.toBeInTheDocument()
  })

  it('marks the queue as holding outside the nightly window', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ scheduledHold: true, pendingCount: 3 }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('waiting for night window (22:00–07:00)')).toBeInTheDocument()
    expect(screen.queryByText('3 pending')).not.toBeInTheDocument()
  })

  it('shows the re-analysis counter, the failure count and the last error', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({
      lastError: 'cuDNN not found',
      reanalysis: { running: true, total: 10, completed: 3, failed: 1, startedAt: 1, finishedAt: null, lastError: null },
    }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('cuDNN not found')).toBeInTheDocument()
    const cell = screen.getByText('Re-analysis').parentElement!
    expect(cell).toHaveTextContent('3/10 video(s) · 1 failed · running')
    expect(screen.getByRole('button', { name: /Re-analyze all/ })).toBeDisabled()
  })

  it('drops the failure suffix once a finished re-analysis had no failures', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({
      reanalysis: { running: false, total: 10, completed: 10, failed: 0, startedAt: 1, finishedAt: 2, lastError: null },
    }))
    render(<FaceEnginePanel />)

    const cell = (await screen.findByText('Re-analysis')).parentElement!
    expect(cell).toHaveTextContent('10/10 video(s) · done')
    expect(screen.getByRole('button', { name: /Re-analyze all/ })).toBeEnabled()
  })

  it('shows a bare download failure when the server reported no detail', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ model: { state: 'error', receivedBytes: 0, totalBytes: 0 } }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('model download failed')).toBeInTheDocument()
  })

  it('shows the queue as processing while a video is in flight', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ running: true, currentVideoId: 'v9' }))
    render(<FaceEnginePanel />)

    expect(await screen.findByText('processing…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Re-analyze all/ })).toBeEnabled()
  })

  it('commits a numeric field with Enter instead of leaving it for later', async () => {
    render(<FaceEnginePanel />)
    const start = await screen.findByLabelText(/Night start \(hour\)/)
    await userEvent.clear(start)
    await userEvent.type(start, '23{Enter}')

    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(expect.objectContaining({ nightStart: 23 })))
  })

  it('commits the thread cap with Enter too', async () => {
    render(<FaceEnginePanel />)
    const threads = await screen.findByLabelText(/Inference threads/)
    await userEvent.clear(threads)
    await userEvent.type(threads, '8{Enter}')

    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(expect.objectContaining({ threads: 8 })))
  })

  it('does not start the model download when the confirmation is declined', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ model: { state: 'missing', receivedBytes: 0, totalBytes: 0 } }))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Download model/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.downloadFaceModel).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('reports a failed resume with the opposite wording', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ paused: true }))
    mocks.setFaceEnginePaused.mockRejectedValueOnce(new Error('locked'))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Resume/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not resume the pipeline: locked', 'error'))
    expect(screen.getByRole('button', { name: /Resume/ })).toBeInTheDocument()
  })

  it('reports a failed night schedule removal', async () => {
    mocks.getFaceEngineStatus.mockResolvedValue(status({ nightOnly: true }))
    mocks.setFaceEngineConfig.mockRejectedValueOnce(new Error('stuck'))
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Night only/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not disable the night schedule: stuck', 'error'))
  })

  it('saves each clustering bar on its own', async () => {
    render(<FaceEnginePanel />)

    const join = await screen.findByLabelText(/Auto-join similarity/)
    await userEvent.clear(join)
    await userEvent.type(join, '0.5{Enter}')
    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(expect.objectContaining({ joinSimilarity: 0.5 })))

    const anchor = screen.getByLabelText(/Confirmed-person join/)
    await userEvent.clear(anchor)
    await userEvent.type(anchor, '0.6{Enter}')
    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(expect.objectContaining({ anchorJoinSimilarity: 0.6 })))

    const merge = screen.getByLabelText(/Auto-merge similarity/)
    await userEvent.clear(merge)
    await userEvent.type(merge, '0.7{Enter}')
    await waitFor(() => expect(mocks.setFaceEngineConfig).toHaveBeenCalledWith(expect.objectContaining({ reclusterSimilarity: 0.7 })))
  })

  it('does not queue the re-analysis when the confirmation is declined', async () => {
    render(<FaceEnginePanel />)
    await userEvent.click(await screen.findByRole('button', { name: /Re-analyze all/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.reanalyzeFaces).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })
})