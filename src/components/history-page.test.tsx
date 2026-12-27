import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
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
  offlineSupported: true,
}))

const state = {
  videos: [] as VideoFile[],
  memberRevision: 0,
  clearWatchHistory: mocks.clearWatchHistory,
  setVideoWatched: mocks.setVideoWatched,
}

vi.mock('@/lib/store', () => ({
  useApp: () => state,
  // The history page reads the library rows, the member revision and two
  // actions through narrow subscriptions.
  useLibraryData: () => ({ videos: state.videos }),
  useMemberRevision: () => state.memberRevision,
  useStoreActions: () => ({ clearWatchHistory: state.clearWatchHistory, setVideoWatched: state.setVideoWatched }),
}))
vi.mock('@/lib/api', () => ({
  api: {
    getWatchStats: mocks.getWatchStats,
    getWatchHistory: mocks.getWatchHistory,
    clearWatchLog: mocks.clearWatchLog,
  },
  get isLocalClient() { return mocks.local },
}))
vi.mock('@/lib/offline', () => ({
  detectOfflinePlaybackSupport: () => ({ supported: mocks.offlineSupported }),
}))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./video-card', () => ({ Thumbnail: () => <span data-testid="thumb" /> }))
vi.mock('./player/offline-button', () => ({ saveManyOffline: mocks.saveManyOffline }))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize, getItemKey, getScrollElement }: {
    count: number
    estimateSize: (index: number) => number
    getItemKey: (index: number) => string
    getScrollElement: () => unknown
  }) => {
    // Drive the callbacks the page hands in, the way the real hook would.
    getScrollElement()
    const rowHeight = estimateSize(0)
    return {
      getVirtualItems: () => Array.from({ length: count }, (_unused, index) => ({ index, start: index * rowHeight, key: getItemKey(index) })),
      getTotalSize: () => count * rowHeight,
      measureElement: () => {},
    }
  },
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
    mocks.offlineSupported = true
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

  it('hides the bulk cache where in-app copies are not offered', async () => {
    mocks.offlineSupported = false
    renderPage()

    await screen.findAllByText('Trip abroad.mp4')
    // The button writes the copies the player's "Save an offline copy" writes;
    // off Chromium that button is gone, so this one is too.
    expect(screen.queryByRole('button', { name: /Cache recent plays/ })).not.toBeInTheDocument()
    expect(mocks.saveManyOffline).not.toHaveBeenCalled()
  })

  it('stays usable when the statistics request fails', async () => {
    mocks.getWatchStats.mockRejectedValueOnce(new Error('stats log offline'))
    renderPage()

    expect(await screen.findByText('2 entries')).toBeInTheDocument()
    // Without stats there is nothing to reset, and no chart to show.
    expect(screen.getByRole('button', { name: /Clear stats only/ })).toBeDisabled()
    expect(screen.queryByRole('region', { name: 'Watch statistics' })).not.toBeInTheDocument()
  })

  it('falls back to the loaded window, newest first, when the history request fails', async () => {
    mocks.getWatchHistory.mockRejectedValueOnce(new Error('offline'))
    state.videos = [
      { id: 'v1', name: 'Concert.mp4', size: 1024, meta: {}, watch: { lastPlayedAt: 100, position: 5, duration: 10, watched: false } },
      { id: 'v2', name: 'Later.mp4', size: 1024, meta: {}, watch: { lastPlayedAt: 200, position: 0, duration: 0, watched: false } },
    ] as unknown as VideoFile[]
    renderPage()

    expect(await screen.findByText('2 entries')).toBeInTheDocument()
    const buttons = screen.getAllByTitle('Remove from history (clears progress and watched flag)')
    expect(buttons[0].closest('div.group')).toHaveTextContent('Later.mp4')
    expect(buttons[1].closest('div.group')).toHaveTextContent('Concert.mp4')
  })

  it('reports a non-error rejection when the log cannot be cleared', async () => {
    mocks.clearWatchLog.mockRejectedValueOnce('boom')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /Clear stats only/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Couldn't clear the log", 'error'))
    // The reset button comes back rather than staying stuck in the busy state.
    expect(screen.getByRole('button', { name: /Clear stats only/ })).toBeEnabled()
  })

  it('reports a non-error rejection when the history cannot be cleared', async () => {
    mocks.clearWatchHistory.mockRejectedValueOnce('nope')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Clear history' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Couldn't clear history", 'error'))
    expect(screen.getByRole('button', { name: 'Clear history' })).toBeEnabled()
  })

  it('renders a row that stopped before any duration was known', async () => {
    mocks.getWatchHistory.mockResolvedValue({
      entries: [entry('v5', 'Untimed.mkv', { position: 0, duration: 0, watched: false })],
    })
    renderPage()

    const row = (await screen.findByText('Untimed.mkv')).closest('div.group') as HTMLElement
    expect(within(row).getByText('Stopped at 0:00')).toBeInTheDocument()
    // No total, no percentage and no progress bar without a duration.
    expect(within(row).queryByText(/（/)).not.toBeInTheDocument()
    expect(row.querySelector('[style*="width: 0%"]')).toBeNull()
  })

  it('renders the statistics block with no days and no top list', async () => {
    mocks.getWatchStats.mockResolvedValue(stats({
      daily: [], top: [],
      totals: { week: 0, month: 0, all: 0, plays: 1 },
    }))
    renderPage()

    expect(await screen.findByText(/Last 0 days/)).toBeInTheDocument()
    expect(screen.getAllByText('0 sec')).toHaveLength(3)
    expect(screen.queryByText(/Top .* by watch time/)).not.toBeInTheDocument()
  })

  it('shows the running cache label and keeps the button disabled', async () => {    let release!: (value: { saved: number; failed: string[] }) => void
    let report!: (done: number, total: number) => void
    mocks.saveManyOffline.mockImplementation((_rows: unknown, onProgress: typeof report) => {
      report = onProgress
      return new Promise(resolve => { release = resolve })
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /Cache recent plays/ }))
    await waitFor(() => expect(mocks.saveManyOffline).toHaveBeenCalled())

    report(1, 2)
    const running = await screen.findByRole('button', { name: /Caching recent plays 1\/2/ })
    expect(running).toBeDisabled()

    release({ saved: 2, failed: [] })
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Cached 2/2 recently played', 'success'))
    expect(screen.getByRole('button', { name: /Cache recent plays/ })).toBeEnabled()
  })

  it('labels every seventh bar and drops sub-second and unnamed top entries', async () => {
    state.videos = [{ id: 'v1', name: 'Concert.mp4', size: 1, meta: {}, watch: null }] as unknown as VideoFile[]
    const daily = Array.from({ length: 8 }, (_unused, i) => ({
      day: `2026-11-${String(18 + i).padStart(2, '0')}`,
      seconds: i === 0 ? 0 : 60,
      plays: 1,
    }))
    mocks.getWatchStats.mockResolvedValue(stats({
      daily,
      top: [
        { videoId: 'v1', seconds: 90, plays: 1 },
        { videoId: 'v9', seconds: 0, plays: 2 },
      ],
      totals: { week: 1, month: 1, all: 1, plays: 5 },
    }))
    renderPage()

    // Only the first bar and today keep their date; the six in between stay blank.
    expect(await screen.findByText('11/18')).toBeInTheDocument()
    expect(screen.getByText('11/25')).toBeInTheDocument()
    // A zero-second session is below the one-second floor, so only one row is left.
    expect(await screen.findByText('Top 1 by watch time')).toBeInTheDocument()
  })

  // Both requests are refired on a member switch and after every mutation,
  // so an answer can land out of order or belong to a member no longer on
  // screen. These hold an answer back until a test lets it land.
  type History = { entries: ReturnType<typeof entry>[] }
  interface Held<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void }
  function deferred<T>(): Held<T> {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }
  // Resolving inside act and then awaiting the same promise guarantees the
  // page's own .then has run before the assertion, so a "still absent"
  // check cannot pass merely because the answer was never delivered.
  async function answer<T>(held: Held<T>, value: T) {
    await act(async () => { held.resolve(value); await held.promise })
  }
  async function fail<T>(held: Held<T>) {
    await act(async () => { held.reject(new Error('502')); await held.promise.catch(() => {}) })
  }
  // The page falls back to the library's loaded rows while the history
  // answer is missing; this row makes that fallback visible by name.
  const gridName = 'Grid window only.mp4'
  function withGridWindow() {
    state.videos = [{ id: 'grid', name: gridName, size: 1, meta: {}, watch: { lastPlayedAt: 1, position: 1, duration: 2, watched: false } }] as unknown as VideoFile[]
  }

  describe('when an answer arrives out of order', () => {
    // Whichever answer lands last must be the one for the member on screen and
    // the latest state of the data. These hold an earlier answer back until a
    // later one has already landed.

    it('keeps the new member\'s history when the previous member\'s answer lands last', async () => {
      const old = deferred<History>()
      const fresh = deferred<History>()
      mocks.getWatchHistory.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
      const { rerender } = renderPage()
      state.memberRevision += 1
      rerender(<HistoryPage />)

      await answer(fresh, { entries: [entry('new', 'Fresh member.mp4', { watched: true, position: 1, duration: 1 })] })
      expect(await screen.findByText('Fresh member.mp4')).toBeInTheDocument()

      await answer(old, { entries: [entry('old', 'Previous member.mp4', { watched: true, position: 1, duration: 1 })] })

      expect(screen.queryByText('Previous member.mp4')).not.toBeInTheDocument()
      expect(screen.getByText('Fresh member.mp4')).toBeInTheDocument()
    })

    it('keeps the new member\'s statistics when the previous member\'s answer lands last', async () => {
      const old = deferred<ReturnType<typeof stats>>()
      const fresh = deferred<ReturnType<typeof stats>>()
      mocks.getWatchStats.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
      const { rerender } = renderPage()
      state.memberRevision += 1
      rerender(<HistoryPage />)

      await answer(fresh, stats({ totals: { week: 10, month: 20, all: 30, plays: 28 } }))
      expect(await screen.findByText('28')).toBeInTheDocument()

      await answer(old, stats({ totals: { week: 10, month: 20, all: 30, plays: 71 } }))

      expect(screen.queryByText('71')).not.toBeInTheDocument()
      expect(screen.getByText('28')).toBeInTheDocument()
    })

    it('a late failure for the previous member does not drop the new member\'s history to the grid window', async () => {
      withGridWindow()
      const old = deferred<History>()
      const fresh = deferred<History>()
      mocks.getWatchHistory.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
      const { rerender } = renderPage()
      state.memberRevision += 1
      rerender(<HistoryPage />)

      await answer(fresh, { entries: [entry('new', 'Fresh member.mp4', { watched: true, position: 1, duration: 1 })] })
      expect(await screen.findByText('Fresh member.mp4')).toBeInTheDocument()
      expect(screen.queryByText(gridName)).not.toBeInTheDocument()

      await fail(old)

      expect(screen.getByText('Fresh member.mp4')).toBeInTheDocument()
      expect(screen.queryByText(gridName)).not.toBeInTheDocument()
    })

    it('a cleared history is not brought back by the slow answer that was already running', async () => {
      // No member switch: the first history request is still in flight when
      // the viewer clears, and the refresh after the mutation answers first.
      withGridWindow()
      const slow = deferred<History>()
      mocks.getWatchHistory.mockReturnValueOnce(slow.promise).mockResolvedValue({ entries: [] })
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Clear history' }))
      await waitFor(() => expect(mocks.clearWatchHistory).toHaveBeenCalled())
      expect(await screen.findByText('No play history yet')).toBeInTheDocument()

      await answer(slow, { entries: [entry('old', 'Already cleared.mp4', { watched: true, position: 1, duration: 1 })] })

      expect(screen.queryByText('Already cleared.mp4')).not.toBeInTheDocument()
      expect(screen.getByText('No play history yet')).toBeInTheDocument()
    })
  })

  // The store replaces its rows before it bumps the member revision, so by the
  // time the page hears of a switch only its two answers are still the
  // previous member's. They must not stay on screen under the new member
  // until that member's own answers land.
  describe('while the member switches', () => {
    it('drops the previous member\'s statistics and history until the new member\'s answers arrive', async () => {
      // The loaded window is the fallback while an answer is missing, and
      // the statistics block only renders beside a non-empty list — so a row
      // is put there to keep both halves of the page observable.
      withGridWindow()
      mocks.getWatchStats.mockResolvedValueOnce(stats({ totals: { week: 45, month: 3725, all: 7325, plays: 71 } }))
      const { rerender } = renderPage()
      expect(await screen.findByText('71')).toBeInTheDocument()
      expect(screen.getByText('Concert.mp4')).toBeInTheDocument()
      expect(screen.queryByText(gridName)).not.toBeInTheDocument()

      // The switch refires both requests; the new member's answers are held.
      const freshHistory = deferred<History>()
      const freshStats = deferred<ReturnType<typeof stats>>()
      mocks.getWatchHistory.mockReturnValueOnce(freshHistory.promise)
      mocks.getWatchStats.mockReturnValueOnce(freshStats.promise)
      state.memberRevision += 1
      rerender(<HistoryPage />)

      expect(screen.queryByText('71')).not.toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Watch statistics' })).not.toBeInTheDocument()
      expect(screen.queryByText('Concert.mp4')).not.toBeInTheDocument()
      expect(screen.queryByText('Trip abroad.mp4')).not.toBeInTheDocument()
      // The loaded window stands in meanwhile, exactly as on the first load.
      expect(screen.getByText(gridName)).toBeInTheDocument()

      await answer(freshStats, stats({ totals: { week: 10, month: 20, all: 30, plays: 28 } }))
      await answer(freshHistory, { entries: [entry('new', 'Fresh member.mp4', { watched: true, position: 1, duration: 1 })] })

      expect(await screen.findByText('Fresh member.mp4')).toBeInTheDocument()
      expect(screen.getByText('28')).toBeInTheDocument()
    })

    it('keeps the current member\'s statistics on screen while a refresh after a change is in flight', async () => {
      const { rerender } = renderPage()
      expect(await screen.findByText('3')).toBeInTheDocument()

      // No switch: the numbers on screen are the member's own until the
      // refresh replaces them, so they do not blink away.
      const pending = deferred<ReturnType<typeof stats>>()
      mocks.getWatchStats.mockReturnValueOnce(pending.promise)
      await userEvent.click(screen.getByRole('button', { name: 'Clear stats only' }))
      await waitFor(() => expect(mocks.clearWatchLog).toHaveBeenCalled())
      rerender(<HistoryPage />)

      expect(screen.getByRole('region', { name: 'Watch statistics' })).toBeInTheDocument()
      expect(screen.getByText('3')).toBeInTheDocument()
    })
  })
})

