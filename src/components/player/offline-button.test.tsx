import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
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

  it('carries the caveat into the saved state too', () => {
    registryHas.mockReturnValue(true)
    detectOfflinePlaybackSupport.mockReturnValue({ supported: false, reason: 'webkit-media' })
    render(<OfflineSaveButton video={video} />)

    expect(screen.getByRole('button', { name: 'Offline copy saved' })).toHaveAttribute(
      'title',
      'Offline copies are only verified to play in Chromium browsers. (manage it in Settings)',
    )
  })

  it('fills the progress strip while the download runs', async () => {
    let finish!: () => void
    downloadVideoOffline.mockImplementation((_video: unknown, options: { onProgress: (bytes: number) => void }) =>
      new Promise<void>(resolve => {
        finish = resolve
        options.onProgress(512)
      }))
    render(<OfflineSaveButton video={video} />)

    await userEvent.click(screen.getByRole('button', { name: 'Save an offline copy' }))

    const strip = await screen.findByLabelText('Downloading the offline copy')
    expect(strip).toHaveAttribute('title', 'Downloading the offline copy 50%')
    expect(strip.querySelector('span[style]')).toHaveStyle({ width: '50%' })

    finish()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Offline copy saved' })).toBeInTheDocument())
  })

  it('says when the transcode fell back to the original file', async () => {
    downloadVideoOffline.mockImplementation((_video: unknown, options: { onTranscodeFallback: (reason: string) => void }) => {
      options.onTranscodeFallback('no decoder for this container')
      return Promise.resolve()
    })
    render(<OfflineSaveButton video={video} />)

    await userEvent.click(screen.getByRole('button', { name: 'Save an offline copy' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Transcode failed — the original file was saved instead (no decoder for this container). This device may not play it directly.',
      'error',
    ))
    // The copy is still there, so the success line follows the caveat.
    expect(toast).toHaveBeenCalledWith('Offline copy saved', 'success')
    expect(screen.getByRole('button', { name: 'Offline copy saved' })).toBeInTheDocument()
  })

  it('falls back to its own wording when the failure is not an error', async () => {
    downloadVideoOffline.mockRejectedValueOnce('the cache vanished')
    render(<OfflineSaveButton video={video} />)

    await userEvent.click(screen.getByRole('button', { name: 'Save an offline copy' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Saving the offline copy failed', 'error'))
  })

  it('picks up a save made elsewhere through the registry poll', async () => {
    vi.useFakeTimers()
    try {
      render(<OfflineSaveButton video={video} />)
      expect(screen.getByRole('button', { name: 'Save an offline copy' })).toBeInTheDocument()

      // The history page or the settings panel can save the same file.
      registryHas.mockReturnValue(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(1500) })

      expect(screen.getByRole('button', { name: 'Offline copy saved' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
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

  it('names a non-error failure and handles an empty batch', async () => {
    downloadVideoOffline.mockRejectedValueOnce('quota')
    const result = await saveManyOffline([{ id: 'a', name: 'a.mp4', size: 1 }], vi.fn())
    expect(result).toEqual({ saved: 0, failed: [{ name: 'a.mp4', error: 'failed' }] })

    const empty = await saveManyOffline([], vi.fn())
    expect(empty).toEqual({ saved: 0, failed: [] })
  })
})

