import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OfflineSaveButton, saveManyOffline } from './offline-button'

// The offline helper owns the Cache API work; the suite replaces it and only
// checks what the button does with the result.
const { registryHas, downloadVideoOffline, downloadOfflineExtras, detectOfflinePlaybackSupport } = vi.hoisted(() => ({
  registryHas: vi.fn(),
  downloadVideoOffline: vi.fn(),
  downloadOfflineExtras: vi.fn(),
  detectOfflinePlaybackSupport: vi.fn(),
}))

vi.mock('@/lib/offline', () => ({
  registryHas: (id: string) => registryHas(id),
  downloadVideoOffline: (...args: unknown[]) => downloadVideoOffline(...(args as [])),
  downloadOfflineExtras: (...args: unknown[]) => downloadOfflineExtras(...(args as [])),
  progressFraction: () => 0.5,
  OFFLINE_MAX_FILE_BYTES: 1024 * 1024 * 1024,
  detectOfflinePlaybackSupport: () => detectOfflinePlaybackSupport(),
  OFFLINE_PLAYBACK_UNSUPPORTED_HINT: 'Offline copies are only verified to play in Chromium browsers.',
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

const video = { id: 'v1', name: 'sunrise.mp4', size: 1024, meta: { codec: 'h264' }, extension: 'mp4' }

beforeEach(() => {
  vi.clearAllMocks()
  registryHas.mockReturnValue(false)
  downloadVideoOffline.mockResolvedValue(undefined)
  downloadOfflineExtras.mockResolvedValue(undefined)
  detectOfflinePlaybackSupport.mockReturnValue({ supported: true })
})

describe('OfflineSaveButton', () => {
  it('offers the download when nothing is saved yet', () => {
    render(<OfflineSaveButton video={video} />)
    expect(screen.getByRole('button', { name: 'Save an offline copy' })).toBeInTheDocument()
  })

  it('shows the saved state when the registry already holds the file', () => {
    registryHas.mockReturnValue(true)
    render(<OfflineSaveButton video={video} />)
    expect(screen.getByRole('button', { name: 'Offline copy saved' })).toBeInTheDocument()
  })

  it('downloads the file and reports success', async () => {
    render(<OfflineSaveButton video={video} />)

    await userEvent.click(screen.getByRole('button', { name: 'Save an offline copy' }))
    await waitFor(() => expect(downloadVideoOffline).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Offline copy saved', 'success'))
  })

  it('refuses a file that is over the offline limit', async () => {
    const { OFFLINE_MAX_FILE_BYTES } = await import('@/lib/offline')
    render(<OfflineSaveButton video={{ ...video, size: OFFLINE_MAX_FILE_BYTES + 1 }} />)

    await userEvent.click(screen.getByRole('button', { name: 'Save an offline copy' }))
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('exceeds the offline limit'), 'error')
    expect(downloadVideoOffline).not.toHaveBeenCalled()
  })

  it('reports a failed download instead of pretending it was saved', async () => {
    downloadVideoOffline.mockRejectedValueOnce(new Error('network died'))
    render(<OfflineSaveButton video={video} />)

    await userEvent.click(screen.getByRole('button', { name: 'Save an offline copy' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('network died', 'error'))
  })

  it('warns in the label, not in a failed download, where the copy may not decode', async () => {
    detectOfflinePlaybackSupport.mockReturnValue({ supported: false, reason: 'webkit-media' })
    render(<OfflineSaveButton video={video} />)

    const button = screen.getByRole('button', { name: 'Save an offline copy (may not play offline in this browser)' })
    // Still actionable — a copy is still a copy — but the caveat is announced
    // before the click and repeated once the download finishes.
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute('title', expect.stringContaining('may not play offline'))

    await userEvent.click(button)
    await waitFor(() => expect(downloadVideoOffline).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      expect.stringContaining('may not play it offline'),
      'success',
    ))
  })
})

describe('saveManyOffline', () => {
  it('counts the saved files and keeps the failures', async () => {
    downloadVideoOffline
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('too big'))
    const onItemDone = vi.fn()

    const result = await saveManyOffline(
      [{ id: 'a', name: 'a.mp4', size: 1 }, { id: 'b', name: 'b.mp4', size: 2 }],
      onItemDone,
    )

    expect(result.saved).toBe(1)
    expect(result.failed).toEqual([{ name: 'b.mp4', error: 'too big' }])
    expect(onItemDone).toHaveBeenCalledWith(1, 2, 'a.mp4')
  })
})
