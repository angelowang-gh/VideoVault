import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'
import { CleanupPage } from './cleanup-page'

const mocks = vi.hoisted(() => ({
  getVideos: vi.fn(),
  getVideosByIds: vi.fn(),
  deleteVideos: vi.fn(),
  refreshVideos: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
  duplicateScan: null as { groups: string[][] } | null,
}))

vi.mock('@/lib/api', () => ({
  api: { getVideos: mocks.getVideos, getVideosByIds: mocks.getVideosByIds },
}))
vi.mock('@/lib/store', () => ({
  useApp: () => ({
    deleteVideos: mocks.deleteVideos,
    refreshVideos: mocks.refreshVideos,
    duplicateScan: mocks.duplicateScan,
  }),
}))
vi.mock('@/components/ui/confirm', () => ({
  useConfirm: () => ({ confirm: mocks.confirm, dialog: null }),
}))
vi.mock('@/components/ui/toast', () => ({ toast: mocks.toast }))
vi.mock('@/components/video-card', () => ({ Thumbnail: () => <span data-testid="thumb" /> }))

function video(id: string, name: string, size: number, rating = 0): VideoFile {
  return {
    id,
    name,
    path: `C:\\Media\\${name}`,
    size,
    folder: 'C:\\Media',
    meta: { height: 1080, rating, cover: undefined },
  } as unknown as VideoFile
}

function renderPage() {
  return render(
    <MemoryRouter>
      <CleanupPage onOpenDuplicates={() => {}} />
    </MemoryRouter>,
  )
}

describe('CleanupPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.duplicateScan = null
    mocks.getVideos.mockResolvedValue({ videos: [], total: 0, nextCursor: null })
    mocks.getVideosByIds.mockResolvedValue([])
    mocks.confirm.mockResolvedValue(true)
    mocks.deleteVideos.mockResolvedValue({ deleted: ['night-drive'], kept: [] })
    mocks.refreshVideos.mockResolvedValue(undefined)
  })

  it('lists watched videos with their size and a recycle action', async () => {
    mocks.getVideos.mockResolvedValue({
      videos: [video('night-drive', 'Night Drive.mp4', 1024 * 1024 * 900)],
      total: 1,
      nextCursor: null,
    })
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Watched, not deleted' })).toBeInTheDocument()
    expect(await screen.findByText('Night Drive.mp4')).toBeInTheDocument()
    expect(screen.getByText('900 MB')).toBeInTheDocument()
    expect(screen.getByText(/1 video\(s\)/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Recycle' })).toBeEnabled()
  })

  it('shows the empty explanation instead of an empty section', async () => {
    renderPage()
    expect(await screen.findByText(/Nothing to clean up/)).toBeInTheDocument()
  })

  it('recycles after confirmation and refreshes the list', async () => {
    const row = video('night-drive', 'Night Drive.mp4', 2048)
    mocks.getVideos.mockResolvedValue({ videos: [row], total: 1, nextCursor: null })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Recycle' }))

    await waitFor(() => expect(mocks.deleteVideos).toHaveBeenCalledWith(['night-drive']))
    expect(mocks.refreshVideos).toHaveBeenCalled()
    expect(mocks.getVideos).toHaveBeenCalledTimes(2)
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('Recycled'), 'success')
  })

  it('does nothing when the confirmation is dismissed', async () => {
    mocks.confirm.mockResolvedValue(false)
    mocks.getVideos.mockResolvedValue({
      videos: [video('night-drive', 'Night Drive.mp4', 2048)],
      total: 1,
      nextCursor: null,
    })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Recycle' }))
    expect(mocks.deleteVideos).not.toHaveBeenCalled()
  })

  it('counts only duplicate groups where every copy is rated low', async () => {
    mocks.duplicateScan = { groups: [['a', 'b'], ['c', 'd']] }
    mocks.getVideosByIds.mockResolvedValue([
      video('a', 'a.mp4', 10, 1),
      video('b', 'b.mp4', 10, 2),
      video('c', 'c.mp4', 10, 5),
      video('d', 'd.mp4', 10, 2),
    ])
    renderPage()

    expect(await screen.findByText(/1 group\(s\) qualify/)).toBeInTheDocument()
  })

  it('explains that a scan is needed before the duplicate view can count', async () => {
    renderPage()
    expect(await screen.findByText(/Run a duplicate scan/)).toBeInTheDocument()
  })
})
