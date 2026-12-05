import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'
import { DuplicatesPage } from './duplicates-page'

const mocks = vi.hoisted(() => {
  const checkAllDuplicates = vi.fn()
  // The store members the page reads. The scan button's state is the engine's:
  // a request asked for before the library snapshot is known is kept and sent
  // later, and only what the engine refuses disables the button.
  const freshScanState = () => ({
    videos: [] as VideoFile[],
    scanPaths: ['D:\\Videos'] as string[],
    duplicateScan: null as {
      generation?: string; running: boolean; paused?: boolean; groups: string[][]
    } | null,
    duplicateError: '' as string,
    duplicateControlError: null as string | null,
    duplicateQueueError: null as string | null,
    duplicateCheckAllBusy: false as boolean,
    duplicateCheckAllError: null as string | null,
    checkAllDuplicates,
  })
  return {
    state: freshScanState() as ReturnType<typeof freshScanState>,
    freshScanState,
    checkAllDuplicates,
    getVideosByIds: vi.fn(),
    resolveDuplicates: vi.fn(),
    confirm: vi.fn(),
    toast: vi.fn(),
    canManage: vi.fn(() => true),
  }
})

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/api', () => ({
  api: { getVideosByIds: mocks.getVideosByIds, resolveDuplicates: mocks.resolveDuplicates },
  canManage: mocks.canManage,
  getThumbnailUrl: (id: string, version?: number) => `/api/thumbnails/${id}${version ? `?v=${version}` : ''}`,
}))
vi.mock('./ui/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ui/toast')>()),
  toast: mocks.toast,
}))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))

const GB = 1024 ** 3

function video(id: string, name: string, extra: Partial<VideoFile> = {}): VideoFile {
  return {
    id,
    name,
    path: `D:\\Videos\\${name}`,
    size: 125_000_000,
    meta: { resolution: '1920x1080', codec: 'h264', duration: 1000, cover: { version: 3 } },
    ...extra,
  } as unknown as VideoFile
}

function renderPage() {
  return render(<MemoryRouter><DuplicatesPage /></MemoryRouter>)
}

describe('DuplicatesPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.canManage.mockReturnValue(true)
    // A fresh state object per test: the page reads the store through this one
    // reference, and a test that replaces `videos` must not leak into the next.
    mocks.state = mocks.freshScanState()
    mocks.confirm.mockResolvedValue(true)
    mocks.getVideosByIds.mockResolvedValue([])
    mocks.resolveDuplicates.mockResolvedValue({ deleted: ['v2'], kept: ['v1'] })
    mocks.checkAllDuplicates.mockResolvedValue(undefined)
  })

  it('is not shown at all to a client that may not manage the library', async () => {
    mocks.canManage.mockReturnValue(false)
    const { container } = renderPage()
    await waitFor(() => expect(container).toBeEmptyDOMElement())
    expect(screen.queryByText('Duplicates')).not.toBeInTheDocument()
  })

  it('invites a scan when nothing is confirmed yet', async () => {
    renderPage()
    expect(await screen.findByText('No identical files found.')).toBeInTheDocument()
    expect(screen.getByText(/No confirmed duplicate groups yet/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Scan for duplicates/ }))
    expect(mocks.checkAllDuplicates).toHaveBeenCalled()
  })

  it('stays clickable while the library snapshot is still on its way', async () => {
    // No generation yet: the engine keeps the request and sends it when the
    // snapshot arrives. Disabling the button here is what the old page did not
    // do either — it took the click and the engine dropped it.
    mocks.state.duplicateScan = null
    renderPage()

    const scanButton = await screen.findByRole('button', { name: 'Scan for duplicates' })
    expect(scanButton).toBeEnabled()
    expect(scanButton).toHaveAttribute('title', 'Check the whole library for identical files, ignoring the current filters')

    await userEvent.click(scanButton)
    expect(mocks.checkAllDuplicates).toHaveBeenCalledTimes(1)
  })

  it('shows a request made before the snapshot arrived as waiting, not as idle', () => {
    mocks.state.duplicateScan = null
    mocks.state.duplicateCheckAllBusy = true
    renderPage()

    const scanButton = screen.getByRole('button', { name: 'Waiting for the library…' })
    expect(scanButton).toBeDisabled()
    expect(scanButton).toHaveAttribute('aria-busy', 'true')
    expect(scanButton).toHaveAttribute('title', 'Waiting for the library snapshot; the check starts as soon as it arrives')
  })

  it('says why a check-all did not run, where the button that asked for it is', () => {
    // "Library updated — click Check all again" used to exist only in the
    // sidebar's tooltip and its screen-reader-only status.
    mocks.state.duplicateScan = { generation: 'g2', running: false, groups: [] }
    mocks.state.duplicateCheckAllError = 'Library updated — click "Check all" again'
    mocks.state.duplicateQueueError = 'On-demand submit failed, retrying: connection reset'
    renderPage()

    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('Library updated — click "Check all" again')).toBeInTheDocument()
    expect(within(alert).getByText('On-demand submit failed, retrying: connection reset')).toBeInTheDocument()
    const scanButton = screen.getByRole('button', { name: 'Scan for duplicates' })
    expect(scanButton).toBeEnabled()
    expect(scanButton).toHaveAttribute('title', 'Library updated — click "Check all" again')
  })

  it('disables the button with the reason when the check is paused or there is no folder', () => {
    mocks.state.duplicateScan = { generation: 'g1', running: false, paused: true, groups: [] }
    const { unmount } = renderPage()
    const pausedButton = screen.getByRole('button', { name: 'Scan for duplicates' })
    expect(pausedButton).toBeDisabled()
    expect(pausedButton).toHaveAttribute('title', 'Resume the check first: Scan for duplicates does not unpause it')
    unmount()

    mocks.state = mocks.freshScanState()
    mocks.state.scanPaths = []
    renderPage()
    const noFolderButton = screen.getByRole('button', { name: 'Scan for duplicates' })
    expect(noFolderButton).toBeDisabled()
    expect(noFolderButton).toHaveAttribute('title', 'Add a video folder first')
  })

  it('compares copies side by side and fetches the ones outside the loaded window', async () => {
    mocks.state.videos = [video('v1', 'Concert 1080p.mp4')]
    mocks.state.duplicateScan = { running: false, groups: [['v1', 'v2']] }
    mocks.getVideosByIds.mockResolvedValue([
      video('v2', 'Concert 4K.mp4', {
        size: 2 * GB,
        meta: { resolution: '3840x2160', codec: 'hevc', duration: 1000 } as unknown as VideoFile['meta'],
      }),
    ])
    renderPage()

    expect(await screen.findByText('Group 1 · 2 copies')).toBeInTheDocument()
    // v2 is not in the loaded grid window: the batch endpoint resolves it.
    await waitFor(() => expect(mocks.getVideosByIds).toHaveBeenCalledWith(['v2']))
    expect(await screen.findByText('Concert 4K.mp4')).toBeInTheDocument()
    expect(screen.getByText('2.0 GB')).toBeInTheDocument()
    expect(screen.getByText('hevc')).toBeInTheDocument()
    // The loaded copy keeps its own row; only the fetched member changes shape.
    expect(screen.queryByText(/^v2$/)).not.toBeInTheDocument()
    // 125 MB over 1000 s is exactly 1.0 Mbps; 1000 s renders as 16:40.
    expect(screen.getAllByText('1.0 Mbps')).toHaveLength(1)
    expect(screen.getAllByText('16:40')).toHaveLength(2)
    expect(screen.getAllByAltText('')[0]).toHaveAttribute('src', '/api/thumbnails/v1?v=3')
  })

  it('recycles the donors with the merge flags the user left checked', async () => {
    mocks.state.videos = [video('v1', 'Concert 1080p.mp4'), video('v2', 'Concert copy.mp4')]
    mocks.state.duplicateScan = { running: false, groups: [['v1', 'v2']] }
    renderPage()

    await userEvent.click(await screen.findByLabelText('watch progress'))
    await userEvent.click(screen.getByRole('button', { name: /Keep first, recycle the rest/ }))

    await waitFor(() => expect(mocks.resolveDuplicates).toHaveBeenCalledWith({
      keepVideoId: 'v1',
      deleteVideoIds: ['v2'],
      migrate: { tags: true, rating: true, favorite: true, watch: false },
    }))
    expect(mocks.confirm.mock.calls[0][0]).toContain('Merge tags, ratings, favorites into the keeper first')
    expect(mocks.toast).toHaveBeenCalledWith(
      'Kept 1, recycled 1 copy(ies) — restorable from the recycle bin', 'success')
    await waitFor(() => expect(mocks.checkAllDuplicates).toHaveBeenCalled())
  })

  it('does not rescan when the recycle call fails', async () => {
    mocks.state.videos = [video('v1', 'Concert 1080p.mp4'), video('v2', 'Concert copy.mp4')]
    mocks.state.duplicateScan = { running: false, groups: [['v1', 'v2']] }
    mocks.resolveDuplicates.mockRejectedValueOnce(new Error('the keeper was already deleted'))
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Keep first, recycle the rest/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('the keeper was already deleted', 'error'))
    expect(mocks.checkAllDuplicates).not.toHaveBeenCalled()
  })

  it('does not recycle when the confirmation is dismissed', async () => {
    mocks.state.videos = [video('v1', 'Concert 1080p.mp4'), video('v2', 'Concert copy.mp4')]
    mocks.state.duplicateScan = { running: false, groups: [['v1', 'v2']] }
    mocks.confirm.mockResolvedValueOnce(false)
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /Keep first, recycle the rest/ }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled())
    expect(mocks.resolveDuplicates).not.toHaveBeenCalled()
  })

  it('shows the scan error and keeps the button busy while hashing', async () => {
    mocks.state.duplicateError = 'Two folders were unreadable during the hash pass'
    mocks.state.duplicateScan = { running: true, groups: [['v1', 'v2']] }
    renderPage()

    expect(await screen.findByText('Two folders were unreadable during the hash pass')).toBeInTheDocument()
    const scanButton = screen.getByRole('button', { name: /Scanning…/ })
    expect(scanButton).toBeDisabled()
    expect(within(screen.getByText('Group 1 · 2 copies').closest('div.rounded-lg')!)
      .getByRole('button', { name: /Keep first, recycle the rest/ })).toBeEnabled()
  })
})
