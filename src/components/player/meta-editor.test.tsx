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
  tags: [] as Array<{ id: string; name: string; color: string }>,
  persons: [] as string[],
  videos: [] as VideoFile[],
  flags: { manage: true },
}))

vi.mock('@/lib/api', () => ({
  canManage: () => mocks.flags.manage,
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    tags: mocks.tags,
    updateVideoTags: (...args: unknown[]) => mocks.updateVideoTags(...args),
    updateVideoMeta: (...args: unknown[]) => mocks.updateVideoMeta(...args),
    countries: ['CN'],
    scenes: [],
    persons: mocks.persons,
    updateCountries: (...args: unknown[]) => mocks.updateCountries(...args),
    updateScenes: (...args: unknown[]) => mocks.updateScenes(...args),
    updatePersons: (...args: unknown[]) => mocks.updatePersons(...args),
    faceClusters: [],
    videos: mocks.videos,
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
  mocks.tags = [
    { id: 't1', name: '4K', color: 'red' },
    { id: 't2', name: 'HD', color: 'blue' },
  ]
  mocks.persons = []
  mocks.videos = [video]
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

  it('removes a tag only after confirmation', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    const badge = screen.getByText('4K').closest('span') as HTMLElement
    await userEvent.click(within(badge).getByRole('button'))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.updateVideoTags).toHaveBeenCalledWith('v1', []))
  })

  it('keeps the tag when the removal is declined', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    const badge = screen.getByText('4K').closest('span') as HTMLElement
    await userEvent.click(within(badge).getByRole('button'))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.updateVideoTags).not.toHaveBeenCalled()
  })

  it('surfaces a failed tag write', async () => {
    mocks.updateVideoTags.mockRejectedValueOnce(new Error('library locked'))
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    const badge = screen.getByText('4K').closest('span') as HTMLElement
    await userEvent.click(within(badge).getByRole('button'))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't save tags: library locked", 'error'))
  })

  it('says there are no tags at all', () => {
    mocks.tags = []
    render(<MetaEditor video={{ ...video, tagIds: [] } as unknown as VideoFile} onUnwatch={onUnwatch} />)

    expect(screen.getByText('No tags available')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '+ Add Tag' })).not.toBeInTheDocument()
  })

  it('writes every classification field from its popover', async () => {
    mocks.persons = ['Alice']
    mocks.videos = [{ ...video, meta: { ...video.meta, studio: 'Pixar' } } as unknown as VideoFile]
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)

    await userEvent.click(screen.getByRole('button', { name: 'Country' }))
    await userEvent.click(screen.getByRole('button', { name: 'CN' }))
    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { country: 'CN' }))

    // A scene that is not in the library yet: adding the option writes it too.
    await userEvent.click(screen.getByRole('button', { name: 'Scene' }))
    await userEvent.type(screen.getByPlaceholderText('New scene'), 'Beach')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(mocks.updateScenes).toHaveBeenCalledWith(['Beach']))
    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { scene: 'Beach' }))

    await userEvent.click(screen.getByRole('button', { name: 'Person' }))
    await userEvent.click(screen.getByRole('button', { name: 'Alice' }))
    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { person: 'Alice' }))

    await userEvent.click(screen.getByRole('button', { name: 'Studio' }))
    await userEvent.click(screen.getByRole('button', { name: 'Pixar' }))
    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { studio: 'Pixar' }))
  })

  it('adds a cast member', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)
    expect(screen.getByText('No cast')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '+ Add cast' }))
    await userEvent.type(screen.getByPlaceholderText('Name'), 'Bob{Enter}')
    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { cast: ['Bob'] }))
  })

  it('removes a cast member', async () => {
    const withCast = { ...video, meta: { ...video.meta, cast: ['Bob', 'Alice'] } } as unknown as VideoFile
    render(<MetaEditor video={withCast} onUnwatch={onUnwatch} />)

    await userEvent.click(screen.getByTitle('Remove Bob'))
    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { cast: ['Alice'] }))
  })

  it('saves the synopsis when the editor loses focus', async () => {
    render(<MetaEditor video={video} onUnwatch={onUnwatch} />)

    await userEvent.click(screen.getByRole('button', { name: '+ Add synopsis' }))
    const area = screen.getByPlaceholderText('Synopsis')
    await userEvent.type(area, 'A quiet film.')
    await userEvent.tab()

    await waitFor(() => expect(mocks.updateVideoMeta).toHaveBeenCalledWith('v1', { synopsis: 'A quiet film.' }))
  })

  it('draws hand-set stars solid instead of the folder default', () => {
    const hand = { ...video, meta: { ...video.meta, rating: 4, ratingSource: 'user' } } as unknown as VideoFile
    render(<MetaEditor video={hand} onUnwatch={onUnwatch} />)

    // No "inherited" hint: the rating is the user's own.
    expect(screen.queryByTitle(/Inherited from the folder default/)).not.toBeInTheDocument()
    expect(screen.getByText('Unwatched')).toBeInTheDocument()
  })
})