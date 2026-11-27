import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'
import { VideoCard, VideoListItem } from './video-card'

// The card's interactive half: the tag/classification dialog, the duplicate
// badges and the host-only shortcuts. The markup itself is covered by
// video-card.test.tsx; this file drives the writes and the failure paths.

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  toast: vi.fn(),
  addTag: vi.fn(),
  updateTag: vi.fn(),
  updateVideoClassification: vi.fn(),
  updateVideoMeta: vi.fn(),
  batchUpdateMeta: vi.fn(),
  batchUpdateTags: vi.fn(),
  deleteVideos: vi.fn(),
  revealVideoFile: vi.fn(),
  getVideos: vi.fn(),
  local: true,
  device: null as string | null,
  state: {} as Record<string, unknown>,
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  const overrides: Record<string, unknown> = {
    revealVideoFile: mocks.revealVideoFile,
    getVideos: mocks.getVideos,
    deleteVideos: mocks.deleteVideos,
    getVideoShots: vi.fn().mockResolvedValue({ shots: [] }),
  }
  return {
    ...actual,
    getThumbnailUrl: (id: string) => `/api/thumbnails/${id}`,
    getCoverUrl: (id: string) => `/api/covers/${id}`,
    // Everything else on the api object is an inert resolved promise.
    api: new Proxy(overrides, { get: (target, key) => (key in target ? target[key as string] : vi.fn().mockResolvedValue({})) }),
    get isLocalClient() { return mocks.local },
  }
})

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/device', () => ({ useVideoDevice: () => mocks.device }))
vi.mock('@/lib/remux-progress', () => ({ subscribeRemuxProgress: () => () => {}, resetRemuxProgress: () => {} }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./add-to-collection', () => ({ AddToCollectionButton: () => <button type="button">Add to collection</button> }))
vi.mock('./shots-modal', () => ({ ShotsModal: ({ onClose }: { onClose: () => void }) => <button type="button" onClick={onClose}>close shots</button> }))

function video(over: Partial<VideoFile> = {}): VideoFile {
  return {
    id: 'v1',
    name: 'Sunrise.mp4',
    path: 'C:\\Media\\Sunrise.mp4',
    folder: 'C:\\Media',
    extension: 'mp4',
    size: 5 * 1024 * 1024,
    lastModified: Date.UTC(2024, 4, 1),
    meta: { height: 720, width: 1280, resolution: '720p', rating: 0 },
    tagIds: [],
    watch: { position: 0, watched: false },
    ...over,
  } as unknown as VideoFile
}

function seed(over: Record<string, unknown> = {}) {
  Object.assign(mocks.state, {
    tags: [{ id: 't1', name: 'Ski', color: 'red', createdAt: 1 }, { id: 't2', name: 'Beach', color: 'blue', createdAt: 2 }],
    countries: ['China', 'Japan'],
    scenes: ['Beach'],
    persons: ['Alice'],
    faceClusters: [{ id: 'c1', name: 'Bob' }],
    seriesInfoByVideoId: new Map(),
    duplicatesByVideoId: {},
    deleteVideos: mocks.deleteVideos,
    addTag: mocks.addTag,
    updateTag: mocks.updateTag,
    updateVideoClassification: mocks.updateVideoClassification,
    updateVideoMeta: mocks.updateVideoMeta,
    batchUpdateMeta: mocks.batchUpdateMeta,
    batchUpdateTags: mocks.batchUpdateTags,
    registerVisibleDuplicateVideo: () => () => {},
    refreshVideos: vi.fn().mockResolvedValue(undefined),
    ...over,
  })
  // Return the live object the component reads, so a test that swaps a dep
  // for a rejecting stub actually reaches the component.
  return mocks.state as Record<string, any>
}

function renderCard(node: React.ReactNode) {
  return render(<MemoryRouter>{node}</MemoryRouter>)
}

async function openDialog() {
  await userEvent.click(screen.getByRole('button', { name: 'Edit tags for Sunrise.mp4' }))
  return screen.findByRole('heading', { name: /Assign tags & categories/ })
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.state)) delete mocks.state[key]
  seed()
  mocks.local = true
  mocks.device = null
  mocks.confirm.mockResolvedValue(true)
  mocks.addTag.mockResolvedValue({ id: 't3', name: 'New tag', color: 'blue' })
  mocks.updateTag.mockResolvedValue(undefined)
  mocks.updateVideoClassification.mockResolvedValue(undefined)
  mocks.updateVideoMeta.mockResolvedValue(undefined)
  mocks.batchUpdateMeta.mockResolvedValue(undefined)
  mocks.batchUpdateTags.mockResolvedValue(undefined)
  mocks.getVideos.mockResolvedValue({ videos: [], nextCursor: undefined })
  mocks.deleteVideos.mockResolvedValue({ deleted: [], kept: [] })
  mocks.revealVideoFile.mockResolvedValue(undefined)
})

describe('VideoTagsDialog', () => {
  it('keeps Save disabled until something actually changed', async () => {
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Apply to folder/ })).toBeDisabled()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })

  it('saves tag additions as increments, never as a full replacement', async () => {
    const state = seed()
    renderCard(<VideoCard video={video({ tagIds: ['t2'] })} />)
    await openDialog()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(state.updateVideoClassification).toHaveBeenCalledWith(
      'v1',
      { addedTagIds: ['t1'], removedTagIds: [] },
      {},
    ))
  })

  it('reports removals separately from additions', async () => {
    const state = seed()
    renderCard(<VideoCard video={video({ tagIds: ['t1', 't2'] })} />)
    await openDialog()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(state.updateVideoClassification).toHaveBeenCalledWith(
      'v1',
      { addedTagIds: [], removedTagIds: ['t1'] },
      {},
    ))
  })

  it('sends the classification draft alongside the tags', async () => {
    const state = seed()
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.selectOptions(screen.getByLabelText('Country'), 'China')
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(state.updateVideoClassification).toHaveBeenCalledWith('v1', { addedTagIds: [], removedTagIds: [] }, { country: 'China' }))
  })

  it('stores a valid release year', async () => {
    const state = seed()
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.type(screen.getByLabelText('Year'), '2021')
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(state.updateVideoMeta).toHaveBeenCalledWith('v1', { year: 2021 }))
  })

  it('refuses to write an impossible release year', async () => {
    const state = seed()
    renderCard(<VideoCard video={video({ meta: { height: 720, width: 1280, rating: 0, country: '', scene: '', person: '', year: 1999 } })} />)
    await openDialog()

    await userEvent.clear(screen.getByLabelText('Year'))
    await userEvent.type(screen.getByLabelText('Year'), '1800')
    // 1800 is outside 1900-2100, so no patch is produced at all: the draft is
    // kept but Save goes back to disabled — silently, with no hint why.
    expect(screen.getByLabelText('Year')).toHaveValue('1800')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(state.updateVideoMeta).not.toHaveBeenCalled()
  })

  it('surfaces a save failure and keeps the dialog open', async () => {
    const state = seed()
    state.updateVideoClassification = vi.fn().mockRejectedValue(new Error('library is locked'))
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(await screen.findByText('library is locked')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Assign tags & categories/ })).toBeInTheDocument()
  })

  it('creates a tag and selects it for this video', async () => {
    const state = seed()
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.click(screen.getByRole('button', { name: /New tag/ }))
    await userEvent.type(screen.getByLabelText('Tag name'), 'Dawn')
    await userEvent.click(screen.getByRole('button', { name: 'Create tag' }))

    await waitFor(() => expect(state.addTag).toHaveBeenCalledWith('Dawn', 'blue'))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
  })

  it('refuses to create a tag without a name', async () => {
    const state = seed()
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.click(screen.getByRole('button', { name: /New tag/ }))
    expect(screen.getByRole('button', { name: 'Create tag' })).toBeDisabled()
    expect(state.addTag).not.toHaveBeenCalled()
  })

  it('reports a failed tag creation instead of closing silently', async () => {
    const state = seed()
    state.addTag = vi.fn().mockRejectedValue(new Error('duplicate tag name'))
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.click(screen.getByRole('button', { name: /New tag/ }))
    await userEvent.type(screen.getByLabelText('Tag name'), 'Beach')
    await userEvent.click(screen.getByRole('button', { name: 'Create tag' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('duplicate tag name')
  })

  it('edits an existing tag in place', async () => {
    const state = seed()
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.click(screen.getByRole('button', { name: 'Edit tag Ski' }))
    await userEvent.clear(screen.getByLabelText('Tag name'))
    await userEvent.type(screen.getByLabelText('Tag name'), 'Snow')
    await userEvent.click(screen.getByRole('button', { name: 'Save tag changes' }))

    await waitFor(() => expect(state.updateTag).toHaveBeenCalledWith('t1', 'Snow', 'red'))
  })

  it('filters the tag list and explains an empty result', async () => {
    seed({ tags: [{ id: 't1', name: 'Ski', color: 'red', createdAt: 1 }] })
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.type(screen.getByLabelText('Search tags'), 'zzz')
    expect(screen.getByText('No matching tags. Try another search.')).toBeInTheDocument()
    expect(screen.getByText('0/1')).toBeInTheDocument()
  })

  it('explains an empty library instead of an empty search', async () => {
    seed({ tags: [] })
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    expect(screen.getByText('No tags yet. Create your first custom tag above.')).toBeInTheDocument()
  })

  it('says there is nothing to copy when only the description draft is empty', async () => {
    seed()
    renderCard(<VideoCard video={video({ meta: { height: 720, width: 1280, rating: 0, country: '', scene: '', person: '', title: 'Morning Light' } })} />)
    await openDialog()

    await userEvent.clear(screen.getByLabelText('Description / alias (search only)'))
    await userEvent.click(screen.getByRole('button', { name: /Apply to folder/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('No changes to apply yet — edit the fields or tags first', 'info'))
  })

  it('applies changed fields to siblings but adds tags instead of replacing them', async () => {
    const state = seed()
    mocks.getVideos.mockResolvedValue({
      videos: [
        video({ id: 'v2', name: 'Brother.mp4', path: 'C:\\Media\\Brother.mp4', tagIds: ['t2'] }),
        video({ id: 'v3', name: 'Elsewhere.mp4', path: 'C:\\Other\\Elsewhere.mp4' }),
      ],
      nextCursor: undefined,
    })
    renderCard(<VideoCard video={video({ tagIds: ['t2'] })} />)
    await openDialog()

    await userEvent.selectOptions(screen.getByLabelText('Country'), 'Japan')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('button', { name: /Apply to folder/ }))

    const message = mocks.confirm.mock.calls[0][0] as string
    expect(message).toContain('Apply country, 1 tag(s)')
    expect(message).toContain('to the 1 other video(s) in this folder')
    expect(message).toContain('tags are added on top, never replaced')

    await waitFor(() => expect(state.batchUpdateMeta).toHaveBeenCalledWith({ v2: { country: 'Japan' } }))
    expect(state.batchUpdateTags).toHaveBeenCalledWith(['v2'], 'add', ['t1'])
    expect(mocks.toast).toHaveBeenCalledWith('Applied to this video and 1 other(s) in the folder', 'success')
  })

  it('pages through the folder listing instead of stopping at the first batch', async () => {
    const state = seed()
    mocks.getVideos
      .mockResolvedValueOnce({ videos: [video({ id: 'v2', path: 'C:\\Media\\v2.mp4' })], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ videos: [video({ id: 'v3', path: 'C:\\Media\\v3.mp4' })], nextCursor: undefined })

    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.selectOptions(screen.getByLabelText('Scene'), 'Beach')
    await userEvent.click(screen.getByRole('button', { name: /Apply to folder/ }))

    expect(mocks.getVideos).toHaveBeenNthCalledWith(1, { cursor: undefined, limit: 500, query: { selectedPath: 'C:\\Media\\' } })
    expect(mocks.getVideos).toHaveBeenNthCalledWith(2, { cursor: 'page-2', limit: 500, query: { selectedPath: 'C:\\Media\\' } })
    // Strict dirname equality: a "C:\Media\" prefix alone must not sweep in
    // "C:\MediaExtra\..." — only direct children are siblings.
    await waitFor(() => expect(state.batchUpdateMeta).toHaveBeenCalledWith({ v2: { scene: 'Beach' }, v3: { scene: 'Beach' } }))
  })

  it('does nothing when the folder holds no other video', async () => {
    seed()
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.selectOptions(screen.getByLabelText('Country'), 'China')
    await userEvent.click(screen.getByRole('button', { name: /Apply to folder/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('No other videos in this folder', 'info'))
    expect(mocks.confirm).not.toHaveBeenCalled()
  })

  it('does not apply to the folder when the confirmation is declined', async () => {
    const state = seed()
    mocks.getVideos.mockResolvedValue({ videos: [video({ id: 'v2', path: 'C:\\Media\\v2.mp4' })], nextCursor: undefined })
    mocks.confirm.mockResolvedValue(false)
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.selectOptions(screen.getByLabelText('Country'), 'China')
    await userEvent.click(screen.getByRole('button', { name: /Apply to folder/ }))

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled())
    expect(state.batchUpdateMeta).not.toHaveBeenCalled()
    expect(state.updateVideoClassification).not.toHaveBeenCalled()
  })

  it('surfaces a failed folder write', async () => {
    const state = seed()
    mocks.getVideos.mockResolvedValue({ videos: [video({ id: 'v2', path: 'C:\\Media\\v2.mp4' })], nextCursor: undefined })
    state.batchUpdateMeta = vi.fn().mockRejectedValue(new Error('permission denied'))
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.selectOptions(screen.getByLabelText('Country'), 'China')
    await userEvent.click(screen.getByRole('button', { name: /Apply to folder/ }))

    expect(await screen.findByRole('alert')).toHaveTextContent('permission denied')
  })

  it('shows the read-only file properties, including a single-member duplicate note', async () => {
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' })] } })
    renderCard(<VideoCard video={video()} />)
    await openDialog()

    await userEvent.click(screen.getByText('File properties (read-only)'))
    expect(screen.getByText('C:\\Media')).toBeInTheDocument()
    expect(screen.getByText('2024')).toBeInTheDocument()
    expect(screen.getByText('No confirmed result')).toBeInTheDocument()
  })
})

describe('duplicate badges', () => {
  it('offers a single keeper action when one copy is found', async () => {
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2', path: 'D:\\Copy\\Sunrise.mp4' })] } })
    renderCard(<VideoCard video={video()} />)

    expect(screen.getByText('Duplicates')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Keep this one/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Locate the duplicate file in Explorer: D:\\Copy\\Sunrise\.mp4/ })).toHaveTextContent('Open copy')
  })

  it('numbers the copies when there are several', async () => {
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2' }), video({ id: 'v3' })] } })
    renderCard(<VideoCard video={video()} />)

    expect(screen.getByRole('button', { name: /Keep this, delete rest/ })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /Locate the duplicate file in Explorer/ })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: /Locate the duplicate file in Explorer/ })[0]).toHaveTextContent('Copy 1')
    expect(screen.getAllByRole('button', { name: /Locate the duplicate file in Explorer/ })[1]).toHaveTextContent('Copy 2')
  })

  it('deletes only the other copies after confirmation', async () => {
    const state = seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2' }), video({ id: 'v3' })] } })
    state.deleteVideos = mocks.deleteVideos
    mocks.deleteVideos.mockResolvedValue({ deleted: ['v2', 'v3'], kept: [] })
    renderCard(<VideoCard video={video()} />)

    await userEvent.click(screen.getByRole('button', { name: /Keep this, delete rest/ }))
    expect(mocks.confirm.mock.calls[0][0]).toContain('delete the other 2 duplicate copy(ies)')
    await waitFor(() => expect(mocks.deleteVideos).toHaveBeenCalledWith(['v2', 'v3']))
  })

  it('keeps the badge visible and explains a partial failure', async () => {
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2' })] } })
    mocks.deleteVideos.mockResolvedValue({ deleted: [], kept: [{ id: 'v2', error: 'file is locked' }] })
    renderCard(<VideoCard video={video()} />)

    await userEvent.click(screen.getByRole('button', { name: /Keep this one/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('1 copy(ies) could not be deleted: file is locked')
  })

  it('warns about copies the server silently dropped', async () => {
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2' }), video({ id: 'v3' })] } })
    mocks.deleteVideos.mockResolvedValue({ deleted: ['v2'], kept: [] })
    renderCard(<VideoCard video={video()} />)

    await userEvent.click(screen.getByRole('button', { name: /Keep this, delete rest/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('1 copy(ies) could not be deleted (locked or already gone)')
  })

  it('reports a delete rejection', async () => {
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2' })] } })
    mocks.deleteVideos.mockRejectedValue(new Error('server busy'))
    renderCard(<VideoCard video={video()} />)

    await userEvent.click(screen.getByRole('button', { name: /Keep this one/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Delete failed: server busy')
  })

  it('locates a copy in Explorer and reports a failure', async () => {
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2' })] } })
    renderCard(<VideoCard video={video()} />)

    await userEvent.click(screen.getByRole('button', { name: /Locate the duplicate file in Explorer/ }))
    await waitFor(() => expect(mocks.revealVideoFile).toHaveBeenCalledWith('v2'))

    mocks.revealVideoFile.mockRejectedValueOnce(new Error('no such folder'))
    await userEvent.click(screen.getByRole('button', { name: /Locate the duplicate file in Explorer/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open file location: no such folder')
  })

  it('hides both duplicate and folder actions on a LAN client', () => {
    mocks.local = false
    seed({ duplicatesByVideoId: { v1: [video({ id: 'v1' }), video({ id: 'v2' })] } })
    renderCard(<VideoCard video={video()} />)

    expect(screen.queryByText('Duplicates')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Open the folder of/ })).not.toBeInTheDocument()
  })
})

describe('card shortcuts', () => {
  it('opens the file folder and reports a failure', async () => {
    renderCard(<VideoCard video={video()} />)

    await userEvent.click(screen.getByRole('button', { name: /Open the folder of Sunrise\.mp4/ }))
    await waitFor(() => expect(mocks.revealVideoFile).toHaveBeenCalledWith('v1'))

    mocks.revealVideoFile.mockRejectedValueOnce(new Error('Explorer refused'))
    await userEvent.click(screen.getByRole('button', { name: /Open the folder of Sunrise\.mp4/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Could not open the folder: Explorer refused', 'error'))
  })

  it('opens the shots modal from the card and the list row', async () => {
    const { rerender } = renderCard(<VideoCard video={video()} />)
    await userEvent.click(screen.getByRole('button', { name: /Shots/ }))
    expect(screen.getByRole('button', { name: 'close shots' })).toBeInTheDocument()

    rerender(<MemoryRouter><VideoListItem video={video()} /></MemoryRouter>)
    await userEvent.click(screen.getByRole('button', { name: /Shots/ }))
    expect(screen.getByRole('button', { name: 'close shots' })).toBeInTheDocument()
  })

  it('shows the release year, the favourite and the orientation badges', () => {
    renderCard(<VideoCard video={video({
      meta: { height: 1080, width: 1920, resolution: '1080p', rating: 0, country: '', scene: '', person: '', year: 2020, favorite: true, orientation: 'portrait', durationCategory: '1-5min' },
    })} />)

    expect(screen.getByTitle('Release year')).toHaveTextContent('2020')
    expect(screen.getByTitle('Favorite')).toBeInTheDocument()
    expect(screen.getByText('Portrait')).toBeInTheDocument()
    expect(screen.getByText('1 - 5 min')).toBeInTheDocument()
  })

  it('falls back to the extension badge when no device is known', () => {
    renderCard(<VideoListItem video={video()} />)
    expect(screen.getByText('mp4')).toBeInTheDocument()

    mocks.device = 'iPhone 15'
    renderCard(<VideoListItem video={video()} />)
    expect(screen.getAllByTitle('iPhone 15').length).toBeGreaterThan(0)
  })

  it('renders the country, scene and person labels on the list row', () => {
    renderCard(<VideoListItem video={video({ meta: { height: 720, width: 1280, rating: 0, country: 'China', scene: 'Beach', person: 'Alice' } })} />)
    const row = screen.getByRole('link', { name: /Sunrise\.mp4/ }).closest('div') as HTMLElement
    expect(within(row.parentElement as HTMLElement).getByText('China')).toBeInTheDocument()
    expect(within(row.parentElement as HTMLElement).getByText('Beach')).toBeInTheDocument()
  })
})