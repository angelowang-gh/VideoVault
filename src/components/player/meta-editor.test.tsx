import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MetaEditor } from './meta-editor'
import type { VideoFile } from '@/lib/types'

// The panel persists everything through the store; the API module only
// contributes the manager gate here. Both are replaced so the suite can
// drive the personal slice (watch/favorite/rating) and the manager slice
// (tags, classification) and assert the failed-write branches.
const mocks = vi.hoisted(() => ({
  updateVideoMeta: vi.fn(),
  updateVideoTags: vi.fn(),
  setVideoWatched: vi.fn(),
  updateCountries: vi.fn(),
  updateScenes: vi.fn(),
  updatePersons: vi.fn(),
  flags: { manage: true },
}))

vi.mock('@/lib/api', () => ({
  canManage: () => mocks.flags.manage,
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    tags: [
      { id: 't1', name: '4K', color: '#fff' },
      { id: 't2', name: 'HD', color: '#000' },
    ],
    updateVideoTags: (...args: unknown[]) => mocks.updateVideoTags(...args),
    updateVideoMeta: (...args: unknown[]) => mocks.updateVideoMeta(...args),
    countries: ['CN'],
    scenes: [],
    persons: [],
    updateCountries: (...args: unknown[]) => mocks.updateCountries(...args),
    updateScenes: (...args: unknown[]) => mocks.updateScenes(...args),
    updatePersons: (...args: unknown[]) => mocks.updatePersons(...args),
    faceClusters: [],
    videos: [video],
    setVideoWatched: (...args: unknown[]) => mocks.setVideoWatched(...args),
  }),
}))

// PersonSelect can open the server-backed name suggestions; not under test here.
vi.mock('../person-name-suggestions', () => ({
  PersonNameSuggestionsDialog: () => <div data-testid="name-suggestions" />,
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

const video = {
  id: 'v1',
  name: 'Clip.mp4',
  tagIds: ['t1'],
  meta: { rating: 2, ratingSource: 'folder', favorite: false, country: '', scene: '', studio: '', cast: [], synopsis: '' },
  watch: { watched: false, position: 0 },
} as unknown as VideoFile

const onUnwatch = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mocks.flags.manage = true
  mocks.updateVideoMeta.mockResolvedValue(undefined)
  mocks.updateVideoTags.mockResolvedValue(undefined)
  mocks.setVideoWatched.mockResolvedValue(undefined)
})

describe('MetaEditor', () => {
  it('marks the video watched through the store', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    await userEvent.click(screen.getByTitle('Mark as watched'))

    await waitFor(() => expect(mocks.setVideoWatched).toHaveBeenCalledWith('v1', true))
    expect(onUnwatch).not.toHaveBeenCalled()
  })

  it('reports a failed watch-state write instead of pretending it saved', async () => {
    mocks.setVideoWatched.mockRejectedValueOnce(new Error('offline'))
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    await userEvent.click(screen.getByTitle('Mark as watched'))

    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't update watch state: offline", 'error'))
  })

  it('rewinds via onUnwatch when clearing the watched flag', async () => {
    const watched = { ...video, watch: { watched: true, position: 10 } } as unknown as VideoFile
    render(<MetaEditor video={watched} onUnwatch={onUnwatch} />)
    await userEvent.click(screen.getByTitle(/Mark as unwatched/))

    expect(onUnwatch).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mocks.setVideoWatched).toHaveBeenCalledWith('v1', false))
  })

  it('sets a personal rating over the folder default', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    const stars = screen.getByTitle(/Inherited from the folder default/)
    await userEvent.click(within(stars).getAllByRole('button')[2])

    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { rating: 3 }))
  })

  it('adds a tag only after confirmation', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    await userEvent.click(screen.getByRole('button', { name: '+ Add Tag' }))
    await userEvent.click(screen.getByRole('button', { name: /HD/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.updateVideoTags).toHaveBeenCalledWith('v1', ['t1', 't2']))
  })

  it('keeps the tags unchanged when the confirmation is declined', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    await userEvent.click(screen.getByRole('button', { name: '+ Add Tag' }))
    await userEvent.click(screen.getByRole('button', { name: /HD/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.updateVideoTags).not.toHaveBeenCalled()
  })

  it('surfaces a failed meta write', async () => {
    mocks.updateVideoMeta.mockRejectedValueOnce(new Error('disk full'))
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    await userEvent.click(screen.getByRole('button', { name: 'Add to favorites' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't save: disk full", 'error'))
  })

  it('shows a viewer only the personal slice', () => {
    mocks.flags.manage = false
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)

    expect(screen.getByTitle('Mark as watched')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Country/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '+ Add Tag' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '+ Add synopsis' })).not.toBeInTheDocument()
  })
})