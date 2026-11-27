import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { VideoFile } from '@/lib/types'
import { HistoryPage } from './history-page'

const mocks = vi.hoisted(() => ({
  clearWatchHistory: vi.fn(),
  setVideoWatched: vi.fn(),
  getWatchStats: vi.fn(),
  getWatchHistory: vi.fn(),
  clearWatchLog: vi.fn(),
  saveManyOffline: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
  local: true,
}))

const state = {
  videos: [] as VideoFile[],
  clearWatchHistory: mocks.clearWatchHistory,
  setVideoWatched: mocks.setVideoWatched,
}

vi.mock('@/lib/store', () => ({ useApp: () => state }))
vi.mock('@/lib/api', () => ({
  api: {
    getWatchStats: mocks.getWatchStats,
    getWatchHistory: mocks.getWatchHistory,
    clearWatchLog: mocks.clearWatchLog,
  },
  get isLocalClient() { return mocks.local },
}))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./video-card', () => ({ Thumbnail: () => <span data-testid="thumb" /> }))
vi.mock('./player/offline-button', () => ({ saveManyOffline: mocks.saveManyOffline }))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_unused, index) => ({ index, start: index * 76, key: index })),
    getTotalSize: () => count * 76,
    measureElement: () => {},
  }),
}))

function entry(id: string, name: string, watch: Record<string, unknown>) {
  return { id, name, size: 2 * 1024 ** 3, watch: { lastPlayedAt: Date.UTC(2026, 10, 25, 9), position: 0, duration: 0, watched: false, ...watch } }
}

function stats(overrides: Record<string, unknown> = {}) {
  return {
    totals: { week: 45, month: 3725, all: 7325, plays: 3 },
    daily: [
      { day: '2026-11-24', seconds: 600, plays: 2 },
      { day: '2026-11-25', seconds: 1800, plays: 1 },
    ],
    top: [
      { videoId: 'v9', seconds: 660, plays: 2 },
      // No name anywhere: the snapshot join missed it, so it must be dropped
      // rather than rendered as a bare id.
      { videoId: 'gone', seconds: 5, plays: 1 },
    ],
    ...overrides,
  }
}

function renderPage() {
  return render(<HistoryPage />)
}

describe('HistoryPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.local = true
    state.videos = []
    mocks.confirm.mockResolvedValue(true)
    mocks.clearWatchHistory.mockResolvedValue(undefined)
    mocks.setVideoWatched.mockResolvedValue(undefined)
    mocks.clearWatchLog.mockResolvedValue({ cleared: 3 })
    mocks.saveManyOffline.mockResolvedValue({ saved: 2, failed: [] })
    mocks.getWatchStats.mockResolvedValue(stats())
    mocks.getWatchHistory.mockResolvedValue({
      entries: [
        entry('v1', 'Concert.mp4', { watched: true, position: 3500, duration: 3600 }),
        entry('v9', 'Trip abroad.mp4', { position: 600, duration: 1800 }),
      ],
    })
  })

  it('lists the whole library history, not just the loaded grid window', async () => {
    // The store holds one video; the server history knows two.
    state.videos = [{ id: 'v1', name: 'Concert.mp4', size: 2 * 1024 ** 3, watch: null, meta: { cover: { version: 7 } } } as unknown as VideoFile]
    renderPage()

    expect(await screen.findByText('2 entries')).toBeInTheDocument()
    // Row plus the top-watch-time link: the stats block names it from history,
    // which is how an id outside the loaded window gets a readable title.
    expect(await screen.findAllByText('Trip abroad.mp4')).toHaveLength(2)
    expect(screen.getByText('Concert.mp4')).toBeInTheDocument()
    expect(mocks.getWatchHistory).toHaveBeenCalled()
  })

  it('shows an empty history without offering to clear it', async () => {
    mocks.getWatchHistory.mockResolvedValue({ entries: [] })
    renderPage()

    expect(await screen.findByText('No play history yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear history' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Cache recent plays/ })).toBeDisabled()
  })

  it('renders a watched badge and a resume position with its percentage', async () => {
    renderPage()

    const watchedRow = (await screen.findByText('Concert.mp4')).closest('div.group') as HTMLElement
    expect(within(watchedRow).getAllByText('Watched').length).toBeGreaterThan(0)

    // The statistics block repeats these names, so rows are located by action.
    const rows = screen.getAllByTitle('Remove from history (clears progress and watched flag)')
      .map(button => button.closest('div.group') as HTMLElement)
    const resumeRow = rows.find(node => node.textContent?.includes('Trip abroad.mp4'))!
    // 600 of 1800 seconds → stopped at 10:00 of a 30:00 file, 33%.
    expect(within(resumeRow).getByText(/Stopped at 10:00 \/ 30:00（33%）/)).toBeInTheDocument()
    expect(resumeRow.querySelector('[style*="width: 33%"]')).not.toBeNull()
    expect(within(resumeRow).getByText(/2 GB/)).toBeInTheDocument()
  })

  it('aggregates the play-event log and drops top entries it cannot name', async () => {
    renderPage()

    expect(await screen.findByRole('region', { name: 'Watch statistics' })).toBeInTheDocument()
    expect(screen.getByText('45 sec')).toBeInTheDocument()
    expect(screen.getByText('1 h 2 min')).toBeInTheDocument()
    expect(screen.getByText('2 h 2 min')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
    // The unnameable id is filtered out, so the list says Top 1.
    expect(await screen.findByText('Top 1 by watch time')).toBeInTheDocument()
    expect(screen.queryByText('gone')).not.toBeInTheDocument()
    expect(screen.getByTitle('11/25: 30 min · 1 play')).toBeInTheDocument()
  })

  it('clears only the statistics log when asked, keeping progress', async () => {
    renderPage()

    const clearStats = await screen.findByRole('button', { name: /Clear stats only/ })
    expect(clearStats).toBeEnabled()
    await userEvent.click(clearStats)

    await waitFor(() => expect(mocks.clearWatchLog).toHaveBeenCalled())
    expect(mocks.confirm.mock.calls[0][0]).toContain('Video progress and watched flags are kept')
    expect(mocks.toast).toHaveBeenCalledWith('3 recorded sessions removed', 'info')
    expect(mocks.clearWatchHistory).not.toHaveBeenCalled()
  })

  it('disables the stats reset when nothing has been recorded', async () => {
    mocks.getWatchStats.mockResolvedValue(stats({ totals: { week: 0, month: 0, all: 0, plays: 0 } }))
    renderPage()
    expect(await screen.findByRole('button', { name: /Clear stats only/ })).toBeDisabled()
  })

  it('clears history only after naming how many entries it removes', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Clear history' }))

    await waitFor(() => expect(mocks.clearWatchHistory).toHaveBeenCalled())
    expect(mocks.confirm.mock.calls[0][0]).toContain('Clear all 2 history entries?')
    // Both the log and the list are refetched after the mutation.
    await waitFor(() => expect(mocks.getWatchHistory).toHaveBeenCalledTimes(2))
    expect(mocks.getWatchStats).toHaveBeenCalledTimes(2)
  })

  it('reports a rejected clear instead of failing silently', async () => {
    mocks.clearWatchHistory.mockRejectedValueOnce(new Error('403: host only'))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Clear history' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Couldn't clear history: 403: host only", 'error'))
    expect(mocks.getWatchHistory).toHaveBeenCalledTimes(1)
  })

  it('removes one entry through the watched flag', async () => {
    renderPage()
    const removeButtons = await screen.findAllByTitle('Remove from history (clears progress and watched flag)')
    await userEvent.click(removeButtons[1])

    await waitFor(() => expect(mocks.setVideoWatched).toHaveBeenCalledWith('v9', false))
    expect(mocks.confirm.mock.calls[0][0]).toContain('Remove "Trip abroad.mp4" from history?')
  })

  it('prefetches the five most recent plays and reports a partial cache', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /Cache recent plays/ }))

    await waitFor(() => expect(mocks.saveManyOffline).toHaveBeenCalledWith(
      [
        { id: 'v1', name: 'Concert.mp4', size: 2 * 1024 ** 3 },
        { id: 'v9', name: 'Trip abroad.mp4', size: 2 * 1024 ** 3 },
      ],
      expect.any(Function),
    ))
    expect(mocks.toast).toHaveBeenCalledWith('Cached 2/2 recently played', 'success')

    mocks.saveManyOffline.mockResolvedValueOnce({ saved: 1, failed: ['v9'] })
    await userEvent.click(screen.getByRole('button', { name: /Cache recent plays/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Cached 1/2 recently played, 1 failed', 'error'))
  })

  it('hides the destructive host-only actions from remote clients', async () => {
    mocks.local = false
    renderPage()

    await screen.findAllByText('Trip abroad.mp4')
    expect(screen.queryByRole('button', { name: 'Clear history' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Clear stats only/ })).not.toBeInTheDocument()
    // Prefetching for offline viewing is still allowed: it writes only this device.
    expect(screen.getByRole('button', { name: /Cache recent plays/ })).toBeEnabled()
  })
})
