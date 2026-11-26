import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OfflineSection } from './offline-section'

// The offline list lives in the browser's Cache API; the helper module owns
// that work, so it is replaced here.
const listOfflineVideos = vi.fn()
const removeOfflineVideo = vi.fn()
const clearOfflineVideos = vi.fn()
const offlineStorageEstimate = vi.fn()
const detectOfflinePlaybackSupport = vi.fn()

vi.mock('@/lib/offline', () => ({
  listOfflineVideos: (...args: unknown[]) => listOfflineVideos(...args),
  removeOfflineVideo: (...args: unknown[]) => removeOfflineVideo(...args),
  clearOfflineVideos: (...args: unknown[]) => clearOfflineVideos(...args),
  offlineStorageEstimate: (...args: unknown[]) => offlineStorageEstimate(...args),
  detectOfflinePlaybackSupport: () => detectOfflinePlaybackSupport(),
  OFFLINE_PLAYBACK_UNSUPPORTED_HINT: 'Offline copies are only verified to play in Chromium browsers.',
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

beforeEach(() => {
  vi.clearAllMocks()
  detectOfflinePlaybackSupport.mockReturnValue({ supported: true })
  listOfflineVideos.mockResolvedValue([
    { videoId: 'v1', name: 'sunrise.mp4', size: 5 * 1024 * 1024, present: true },
    { videoId: 'v2', name: 'gone.mp4', size: 1024 * 1024, present: false },
  ])
  offlineStorageEstimate.mockResolvedValue({ usageBytes: 6 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 })
  removeOfflineVideo.mockResolvedValue(undefined)
  clearOfflineVideos.mockResolvedValue(undefined)
})

describe('OfflineSection', () => {
  it('lists the offline copies with their sizes', async () => {
    render(<OfflineSection />)

    expect(await screen.findByText('sunrise.mp4')).toBeInTheDocument()
    expect(screen.getByText('5.0 MB')).toBeInTheDocument()
    // A copy the browser evicted is still listed, but marked.
    expect(screen.getByText('evicted')).toBeInTheDocument()
    expect(screen.getByText(/Browser storage used 6.0 MB \/ quota/)).toBeInTheDocument()
  })

  it('says so when there is nothing saved', async () => {
    listOfflineVideos.mockResolvedValue([])
    render(<OfflineSection />)
    expect(await screen.findByText(/No offline copies yet/)).toBeInTheDocument()
  })

  it('removes one copy after the reader confirms', async () => {
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove sunrise.mp4' }))

    expect(await screen.findByText('Remove the offline copy of "sunrise.mp4"?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(removeOfflineVideo).toHaveBeenCalledWith('v1'))
    expect(toast).toHaveBeenCalledWith('Offline copy removed', 'success')
  })

  it('keeps the copy when the confirmation is cancelled', async () => {
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove sunrise.mp4' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(removeOfflineVideo).not.toHaveBeenCalled()
  })

  it('removes every copy after a confirmation', async () => {
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove all' }))
    expect(await screen.findByText('Remove every offline copy on this device?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(clearOfflineVideos).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('All offline copies removed', 'success')
  })

  it('reports a failed removal', async () => {
    removeOfflineVideo.mockRejectedValueOnce(new Error('cache is locked'))
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove sunrise.mp4' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('cache is locked', 'error'))
  })

  it('warns that playback is unverified off Chromium', async () => {
    detectOfflinePlaybackSupport.mockReturnValue({ supported: false, reason: 'webkit-media' })
    render(<OfflineSection />)

    expect(await screen.findByTestId('offline-playback-unsupported')).toBeInTheDocument()
  })

  it('stays quiet on a browser where playback was verified', async () => {
    render(<OfflineSection />)

    expect(await screen.findByText('sunrise.mp4')).toBeInTheDocument()
    expect(screen.queryByTestId('offline-playback-unsupported')).not.toBeInTheDocument()
  })
})
