import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OfflineSection } from './offline-section'

// The offline list lives in the browser's Cache API; the helper module owns
// that work, so it is replaced here.
const listOfflineVideos = vi.fn()
const removeOfflineVideo = vi.fn()
const clearOfflineVideos = vi.fn()
const offlineStorageEstimate = vi.fn()
const detectOfflinePlaybackSupport = vi.fn()
const listDeviceDownloads = vi.fn()
const recordDeviceDownload = vi.fn()
const forgetDeviceDownload = vi.fn()

vi.mock('@/lib/offline', () => ({
  listOfflineVideos: (...args: unknown[]) => listOfflineVideos(...args),
  removeOfflineVideo: (...args: unknown[]) => removeOfflineVideo(...args),
  clearOfflineVideos: (...args: unknown[]) => clearOfflineVideos(...args),
  offlineStorageEstimate: (...args: unknown[]) => offlineStorageEstimate(...args),
  detectOfflinePlaybackSupport: () => detectOfflinePlaybackSupport(),
  OFFLINE_PLAYBACK_UNSUPPORTED_HINT: 'In-app offline copies are only verified to play in Chromium browsers.',
}))
// The notes of "Download to device" live in localStorage; the helper owns that.
vi.mock('@/lib/device-downloads', () => ({
  listDeviceDownloads: (...args: unknown[]) => listDeviceDownloads(...args),
  recordDeviceDownload: (...args: unknown[]) => recordDeviceDownload(...args),
  forgetDeviceDownload: (...args: unknown[]) => forgetDeviceDownload(...args),
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))
vi.mock('@/lib/api', () => ({ getVideoStreamUrl: (videoId: string) => `/video-stream/${videoId}` }))

const notes = [
  { videoId: 'v3', name: 'trip.mp4', size: 2 * 1024 * 1024, startedAt: Date.UTC(2026, 11, 1) },
  { videoId: 'v1', name: 'sunrise.mp4', size: 5 * 1024 * 1024, startedAt: Date.UTC(2026, 11, 2) },
]

beforeEach(() => {
  vi.clearAllMocks()
  detectOfflinePlaybackSupport.mockReturnValue({ supported: true })
  listOfflineVideos.mockResolvedValue([
    { videoId: 'v1', name: 'sunrise.mp4', size: 5 * 1024 * 1024, present: true },
    { videoId: 'v2', name: 'gone.mp4', size: 1024 * 1024, present: false },
  ])
  listDeviceDownloads.mockReturnValue([])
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

  it('names the button the empty state sends the user to', async () => {
    listOfflineVideos.mockResolvedValue([])
    render(<OfflineSection />)
    // The player's control is "Save an offline copy"; an empty state that
    // quotes a label which exists nowhere is a dead end.
    expect(await screen.findByText(/No offline copies yet\. Use "Save an offline copy" on the player page\./)).toBeInTheDocument()
  })

  it('keeps the in-app copies and the device downloads apart', async () => {
    listDeviceDownloads.mockReturnValue(notes)
    render(<OfflineSection />)

    const inapp = await screen.findByTestId('offline-inapp')
    expect(within(inapp).getByText('sunrise.mp4')).toBeInTheDocument()
    expect(within(inapp).getByText('5.0 MB')).toBeInTheDocument()
    // Nothing in the copy list claims a file on the device, and the reverse.
    expect(within(inapp).queryByText('trip.mp4')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'In-app offline copies (Chromium)' })).toBeInTheDocument()

    const device = screen.getByTestId('offline-device')
    expect(screen.getByRole('heading', { name: 'Downloaded to device' })).toBeInTheDocument()
    expect(within(device).getByText('trip.mp4')).toBeInTheDocument()
    expect(within(device).getByText('sunrise.mp4')).toBeInTheDocument()
    // The app cannot read the Downloads folder, and the block says so rather
    // than pretending the notes are the files.
    expect(device).toHaveTextContent(/cannot see that folder/)
    expect(device).not.toHaveTextContent(/offline/i)
  })

  it('offers a noted download again and forgets the note without touching the file', async () => {
    listDeviceDownloads.mockReturnValue(notes)
    render(<OfflineSection />)
    const again = await screen.findByRole('link', { name: 'Download trip.mp4 again' })
    expect(again).toHaveAttribute('download', 'trip.mp4')
    expect(again).toHaveAttribute('href', '/video-stream/v3')

    // jsdom has no navigation; stopping the default action keeps its console
    // quiet while the click still reaches the page's own handler.
    again.addEventListener('click', event => event.preventDefault())
    await userEvent.click(again)
    expect(recordDeviceDownload).toHaveBeenCalledWith({ id: 'v3', name: 'trip.mp4', size: 2 * 1024 * 1024 })
    expect(listDeviceDownloads).toHaveBeenCalledTimes(2)

    const forget = screen.getByRole('button', { name: 'Forget trip.mp4' })
    expect(forget).toHaveAttribute('title', expect.stringContaining('the file itself stays in the Downloads folder'))
    await userEvent.click(forget)
    expect(forgetDeviceDownload).toHaveBeenCalledWith('v3')
    expect(removeOfflineVideo).not.toHaveBeenCalled()
  })

  it('says when no download has been noted yet', async () => {
    render(<OfflineSection />)
    expect(await screen.findByText(/No downloads noted yet\. Use "Download to device" on the player page\./)).toBeInTheDocument()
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

  it('says off Chromium that in-app copies are not offered, and points at the download', async () => {
    listOfflineVideos.mockResolvedValue([])
    detectOfflinePlaybackSupport.mockReturnValue({ supported: false, reason: 'webkit-media' })
    render(<OfflineSection />)

    const hint = await screen.findByTestId('offline-playback-unsupported')
    expect(hint).toHaveTextContent('In-app offline copies are not offered in this browser')
    expect(hint).toHaveTextContent('Use "Download to device" in the player instead')
    // No dead end: the only empty state here is the one that is true.
    expect(screen.getByText('No in-app copies on this browser.')).toBeInTheDocument()
    expect(screen.queryByText(/Save an offline copy/)).not.toBeInTheDocument()
  })

  it('still lets a copy saved by an older build be removed off Chromium', async () => {
    detectOfflinePlaybackSupport.mockReturnValue({ supported: false, reason: 'webkit-media' })
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove sunrise.mp4' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(removeOfflineVideo).toHaveBeenCalledWith('v1'))
  })

  it('falls back to the empty state when the offline list cannot be read', async () => {
    listOfflineVideos.mockRejectedValueOnce(new Error('cache api blocked'))
    render(<OfflineSection />)

    expect(await screen.findByText(/No offline copies yet/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove all' })).not.toBeInTheDocument()
  })

  it('reports a non-error rejection while clearing everything', async () => {
    clearOfflineVideos.mockRejectedValueOnce('cache stuck')
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove all' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Clearing failed', 'error'))
    // The button comes back after the failure instead of staying disabled.
    expect(screen.getByRole('button', { name: 'Remove all' })).toBeEnabled()
  })

  it('formats an estimate in kilobytes and gigabytes', async () => {
    offlineStorageEstimate.mockResolvedValue({ usageBytes: 512 * 1024, quotaBytes: 3 * 1024 ** 3 })
    render(<OfflineSection />)

    expect(await screen.findByText(/Browser storage used 512 KB \/ quota ≈ 3.0 GB/)).toBeInTheDocument()
  })

  it('keeps every copy when the bulk confirmation is cancelled', async () => {
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove all' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(clearOfflineVideos).not.toHaveBeenCalled()
  })

  it('reports a non-error rejection from a single removal', async () => {
    removeOfflineVideo.mockRejectedValueOnce('cache locked')
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove sunrise.mp4' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Removal failed', 'error'))
  })

  it('surfaces the error message when clearing everything fails', async () => {
    clearOfflineVideos.mockRejectedValueOnce(new Error('cache is locked'))
    render(<OfflineSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove all' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('cache is locked', 'error'))
  })

  it('omits the storage line while the estimate is unavailable', async () => {
    offlineStorageEstimate.mockResolvedValueOnce(undefined as never)
    render(<OfflineSection />)

    expect(await screen.findByText('sunrise.mp4')).toBeInTheDocument()
    expect(screen.queryByText(/Browser storage used/)).not.toBeInTheDocument()
  })

  it('stays quiet on a browser where playback was verified', async () => {
    render(<OfflineSection />)

    expect(await screen.findByText('sunrise.mp4')).toBeInTheDocument()
    expect(screen.queryByTestId('offline-playback-unsupported')).not.toBeInTheDocument()
  })
})
