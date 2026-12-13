import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BatchActionBar } from './batch-bar'
import { ApiError } from '@/lib/api'
import { setLanguagePreference } from '@/lib/i18n'
import { isLegacyCodec } from '@/lib/types'
import type { VideoFile } from '@/lib/types'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  toast: vi.fn(),
  batchConvert: vi.fn(),
  local: true,
  state: {} as Record<string, unknown>,
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: { ...actual.api, batchConvert: mocks.batchConvert },
    get isLocalClient() { return mocks.local },
  }
})

vi.mock('@/lib/store', () => ({
  useApp: () => ({ videos: mocks.state.videos }),
  // The selection workspace reads its own domain plus the reference lists.
  useSelection: () => mocks.state,
  useCatalog: () => ({
    tags: mocks.state.tags,
    countries: mocks.state.countries,
    scenes: mocks.state.scenes,
    persons: mocks.state.persons,
    scanPaths: mocks.state.scanPaths,
    collections: mocks.state.collections,
  }),
  useStoreActions: () => ({
    setSelectionMode: mocks.state.setSelectionMode,
    setSelectedVideoIds: mocks.state.setSelectedVideoIds,
    batchUpdateMeta: mocks.state.batchUpdateMeta,
    batchUpdateTags: mocks.state.batchUpdateTags,
    deleteVideos: mocks.state.deleteVideos,
    moveVideos: mocks.state.moveVideos,
    createCollection: mocks.state.createCollection,
    addToCollection: mocks.state.addToCollection,
  }),
}))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./meta-suggest-dialog', () => ({
  MetaSuggestDialog: ({ onClose }: { onClose: () => void }) => (
    <button data-testid="meta-suggest" onClick={onClose}>dismiss suggest</button>
  ),
}))

function video(id: string, over: { codec?: string; rating?: number; tagIds?: string[]; country?: string } = {}): VideoFile {
  return {
    id,
    name: `${id}.mp4`,
    path: `/media/${id}.mp4`,
    size: 1,
    mtime: '2026-01-01T00:00:00Z',
    addedAt: '2026-01-01T00:00:00Z',
    tagIds: over.tagIds ?? [],
    meta: {
      codec: over.codec ?? 'h264',
      rating: over.rating ?? 0,
      country: over.country ?? '',
    },
  } as unknown as VideoFile
}

type State = {
  selectionMode: boolean
  selectedVideoIds: string[]
  videos: VideoFile[]
  batchUpdateMeta: ReturnType<typeof vi.fn>
  batchUpdateTags: ReturnType<typeof vi.fn>
  deleteVideos: ReturnType<typeof vi.fn>
  moveVideos: ReturnType<typeof vi.fn>
  addToCollection: ReturnType<typeof vi.fn>
  createCollection: ReturnType<typeof vi.fn>
  setSelectedVideoIds: ReturnType<typeof vi.fn>
  setSelectionMode: ReturnType<typeof vi.fn>
  collections: Array<{ id: string; name: string; items: unknown[] }>
  tags: Array<{ id: string; name: string; color: string }>
  countries: string[]
  scenes: string[]
  persons: string[]
  scanPaths: string[]
  moveProgress: unknown
}

function seed(over: Partial<State> = {}) {
  const state: State = {
    selectionMode: true,
    selectedVideoIds: ['a', 'b'],
    videos: [video('a', { rating: 3 }), video('b'), video('c')],
    batchUpdateMeta: vi.fn().mockResolvedValue(undefined),
    batchUpdateTags: vi.fn().mockResolvedValue(undefined),
    deleteVideos: vi.fn().mockResolvedValue({ deleted: [], kept: [], permanentDeleted: [] }),
    moveVideos: vi.fn().mockResolvedValue({ moved: [], failed: [] }),
    addToCollection: vi.fn().mockResolvedValue(undefined),
    createCollection: vi.fn().mockResolvedValue({ id: 'new', name: 'Fresh', items: [] }),
    setSelectedVideoIds: vi.fn(),
    setSelectionMode: vi.fn(),
    collections: [],
    tags: [{ id: 't1', name: 'Ski', color: 'red' }, { id: 't2', name: 'Beach', color: 'blue' }],
    countries: ['China', 'Japan'],
    scenes: ['Beach'],
    persons: ['Alice'],
    scanPaths: ['D:\\Media\\A', 'D:\\Media\\B'],
    moveProgress: null,
    ...over,
  }
  Object.assign(mocks.state, state)
  mocks.confirm.mockResolvedValue(true)
  return state
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.state)) delete mocks.state[key]
  mocks.local = true
  mocks.state.tags = [{ id: 't1', name: 'Ski', color: 'red' }, { id: 't2', name: 'Beach', color: 'blue' }]
  mocks.state.countries = ['China', 'Japan']
  mocks.state.scenes = ['Beach']
  mocks.state.persons = ['Alice']
  mocks.state.scanPaths = ['D:\\Media\\A', 'D:\\Media\\B']
  mocks.state.moveProgress = null
})

describe('BatchActionBar visibility', () => {
  afterEach(() => setLanguagePreference('system'))

  it('renders nothing outside selection mode', () => {
    seed({ selectionMode: false })
    const { container } = render(<BatchActionBar />)
    expect(container).toBeEmptyDOMElement()
  })

  it('reports the selection count and disables destructive affordances at zero', () => {
    seed({ selectedVideoIds: [] })
    render(<BatchActionBar />)

    expect(screen.getByText('Selected 0')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Tags/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Exit selection/ })).toBeEnabled()
  })

  it('hides the local-only actions for a remote client', () => {
    mocks.local = false
    seed()
    render(<BatchActionBar />)

    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Move…' })).not.toBeInTheDocument()
  })

  it('clears the selection on exit', async () => {
    const state = seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Exit selection/ }))
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith([])
    expect(state.setSelectionMode).toHaveBeenCalledWith(false)
  })
})

describe('BatchActionBar metadata', () => {
  it('previews which existing values a batch rating overwrites', async () => {
    const state = seed()
    render(<BatchActionBar />)

    await userEvent.click(within(screen.getByTitle('Batch-set rating')).getAllByRole('button')[0])
    const confirmMessage = mocks.confirm.mock.calls[0][0] as string
    expect(confirmMessage).toContain('Set rating of 2 video(s) to "1"')
    expect(confirmMessage).toContain('1 of them already carry a different rating that this replaces: 3★ (1)')
    expect(state.batchUpdateMeta).toHaveBeenCalled()
  })

  it('says nothing is lost when the selection carries no value for the field', async () => {
    seed()
    render(<BatchActionBar />)

    const selects = screen.getAllByRole('combobox')
    await userEvent.selectOptions(selects[0], 'China')
    const message = mocks.confirm.mock.calls[0][0] as string
    expect(message).toContain('Set country of 2 video(s) to "China"')
    expect(message).toContain('None of the selected videos carry a different country, so nothing is lost.')
  })

  it('reports the overwritten values it will destroy', async () => {
    seed({ videos: [video('a', { country: 'Japan' }), video('b', { country: 'Japan' })] })
    render(<BatchActionBar />)

    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], 'China')
    expect(mocks.confirm.mock.calls[0][0]).toContain('2 of them already carry a different country that this replaces: Japan (2)')
  })

  it('does nothing when the confirmation is declined', async () => {
    const state = seed()
    mocks.confirm.mockResolvedValue(false)
    render(<BatchActionBar />)

    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], 'China')
    expect(state.batchUpdateMeta).not.toHaveBeenCalled()
    expect(state.setSelectionMode).not.toHaveBeenCalled()
  })

  it('surfaces a rejected batch write instead of looking successful', async () => {
    const state = seed()
    state.batchUpdateMeta.mockRejectedValueOnce(new Error('disk is read-only'))
    render(<BatchActionBar />)

    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], 'China')
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('disk is read-only', 'error'))
    expect(state.setSelectionMode).not.toHaveBeenCalled()
  })

  it('clears a field through the (clear) option', async () => {
    const state = seed()
    render(<BatchActionBar />)

    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], '__clear__')
    expect(mocks.confirm.mock.calls[0][0]).toContain('to "(clear)"')
    expect(state.batchUpdateMeta).toHaveBeenCalledWith({ a: { country: '' }, b: { country: '' } })
  })
})

describe('BatchActionBar delete', () => {
  it('keeps the survivors selected when the server refuses some files', async () => {
    const state = seed()
    state.deleteVideos.mockResolvedValueOnce({
      deleted: ['a'],
      kept: [{ id: 'b', name: 'b.mp4', error: 'file is locked' }],
      permanentDeleted: [],
    })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Moved 1 video(s) to the recycle bin', 'success'))
    expect(mocks.toast).toHaveBeenCalledWith('1 video(s) could not be deleted: file is locked', 'error')
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['b'])
    expect(state.setSelectionMode).not.toHaveBeenCalled()
  })

  it('exits selection once everything is gone', async () => {
    const state = seed()
    state.deleteVideos.mockResolvedValueOnce({ deleted: ['a', 'b'], kept: [], permanentDeleted: [] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(state.setSelectionMode).toHaveBeenCalledWith(false))
  })

  it('asks before bypassing a full recycle bin, then deletes permanently', async () => {
    const state = seed()
    state.deleteVideos
      .mockRejectedValueOnce(new ApiError('recycle bin full', 409, 'recycle-bin-full'))
      .mockResolvedValueOnce({ deleted: ['a', 'b'], kept: [], permanentDeleted: [] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2))
    expect(mocks.confirm.mock.calls[1][0]).toContain('cannot be restored')
    expect(state.deleteVideos).toHaveBeenNthCalledWith(2, ['a', 'b'], { permanent: true })
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Permanently deleted 2 video(s)', 'success'))
  })

  it('stops at the first confirmation when the user declines the permanent path', async () => {
    const state = seed()
    state.deleteVideos.mockRejectedValueOnce(new ApiError('recycle bin full', 409, 'recycle-bin-full'))
    mocks.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2))
    expect(state.deleteVideos).toHaveBeenCalledTimes(1)
    expect(state.setSelectedVideoIds).not.toHaveBeenCalled()
  })

  it('reports files the server permanently deleted on its own', async () => {
    const state = seed()
    state.deleteVideos.mockResolvedValueOnce({
      deleted: ['a'],
      kept: [],
      permanentDeleted: [{ id: 'b', name: 'b.mp4' }],
    })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      '1 video(s) were permanently deleted (recycle bin full or auto-evicted): b.mp4', 'error',
    ))
  })

  it('rethrows an unrelated delete failure to the guard', async () => {
    const state = seed()
    state.deleteVideos.mockRejectedValueOnce(new Error('network down'))
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('network down', 'error'))
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })
})

describe('BatchActionBar legacy conversion', () => {
  it('only offers the web copy when the selection actually holds legacy codecs', () => {
    seed({ videos: [video('a', { codec: 'h264' }), video('b', { codec: 'h264' })] })
    render(<BatchActionBar />)
    expect(screen.queryByRole('button', { name: /Convert to web copy/ })).not.toBeInTheDocument()
  })

  it('queues the legacy subset and reports skipped files', async () => {
    seed({ videos: [video('a', { codec: 'wmv3' }), video('b', { codec: 'h264' })] })
    expect(isLegacyCodec('wmv3')).toBe(true)
    mocks.batchConvert.mockResolvedValueOnce({ queued: 1, skipped: [{ id: 'b', reason: 'already (web)' }] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Convert to web copy/ }))
    await waitFor(() => expect(mocks.batchConvert).toHaveBeenCalledWith(['a']))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('1 queued, 1 skipped (already (web))', 'info'))
  })
})

describe('BatchActionBar dialogs', () => {
  it('opens the filename auto-detect dialog', async () => {
    seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Auto-detect/ }))
    expect(screen.getByTestId('meta-suggest')).toBeInTheDocument()
  })

  it('moves the selection and keeps the failures selected', async () => {
    const state = seed()
    state.moveVideos.mockResolvedValueOnce({
      moved: ['a'],
      failed: [{ id: 'b', error: 'target exists' }],
    })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    await userEvent.click(screen.getByRole('radio', { name: 'B' }))
    await userEvent.click(screen.getByRole('button', { name: 'Move' }))

    await waitFor(() => expect(state.moveVideos).toHaveBeenCalledWith(['a', 'b'], 'D:\\Media\\B'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('1 video(s) could not be moved: target exists', 'error'))
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['b'])
  })

  it('lists the loaded folders and explains an empty folder list', async () => {
    seed({ scanPaths: [] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    expect(screen.getByText('No folders loaded.')).toBeInTheDocument()
  })

  it('keeps Move disabled until a target folder is picked', async () => {
    seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled()
    await userEvent.click(screen.getByRole('radio', { name: 'A' }))
    expect(screen.getByRole('button', { name: 'Move' })).toBeEnabled()
  })

  it('mirrors the server-side move progress while the job runs', async () => {
    seed({ moveProgress: { movedCount: 3, total: 10, current: 'clip.mp4' } })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    expect(screen.getByRole('status')).toHaveTextContent('Moving 3/10 — clip.mp4…')
  })

  it('closes the move dialog once every file landed', async () => {
    const state = seed()
    state.moveVideos.mockResolvedValueOnce({ moved: ['a', 'b'], failed: [] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    await userEvent.click(screen.getByRole('radio', { name: 'B' }))
    await userEvent.click(screen.getByRole('button', { name: 'Move' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Moved 2 video(s) to "B"', 'success'))
    await waitFor(() => expect(screen.queryByText('Move to folder')).not.toBeInTheDocument())
    expect(state.setSelectionMode).toHaveBeenCalledWith(false)
  })

  it('does not move anything when the folder confirmation is declined', async () => {
    const state = seed()
    mocks.confirm.mockResolvedValue(false)
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    await userEvent.click(screen.getByRole('radio', { name: 'B' }))
    await userEvent.click(screen.getByRole('button', { name: 'Move' }))

    expect(state.moveVideos).not.toHaveBeenCalled()
  })
})

describe('BatchActionBar tags dialog', () => {
  async function openTags(state: State) {
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Tags/ }))
    return state
  }

  it('adds the ticked tags in add mode', async () => {
    const state = seed()
    await openTags(state)
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    const message = mocks.confirm.mock.calls[0][0] as string
    expect(message).toBe('Add tags to 2 video(s): Ski?')
    await waitFor(() => expect(state.batchUpdateTags).toHaveBeenCalledWith(['a', 'b'], 'add', ['t1']))
    await waitFor(() => expect(state.setSelectionMode).toHaveBeenCalledWith(false))
  })

  it('previews exactly which tags replace mode would drop', async () => {
    const state = seed({
      videos: [video('a', { tagIds: ['t1', 't2'] }), video('b')],
    })
    await openTags(state)
    await userEvent.click(screen.getByRole('radio', { name: 'Replace all tags' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))

    expect(screen.getByText(/Drops existing tags from/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    const message = mocks.confirm.mock.calls[0][0] as string
    expect(message).toContain('Replace tags of 2 video(s) with: Ski?')
    expect(message).toContain('This drops existing tags from 1 of them: Beach (1).')
    await waitFor(() => expect(state.batchUpdateTags).toHaveBeenCalledWith(['a', 'b'], 'replace', ['t1']))
  })

  it('says nothing is dropped when replace would remove no tags', async () => {
    const state = seed({ videos: [video('a'), video('b')] })
    await openTags(state)
    await userEvent.click(screen.getByRole('radio', { name: 'Replace all tags' }))

    expect(screen.getByText('None of the selected videos carry tags that this would drop.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))
    expect(mocks.confirm.mock.calls[0][0]).toContain('None of them carry other tags, so nothing is lost.')
  })

  it('warns that an empty replace clears every tag', async () => {
    seed()
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Tags/ }))
    await userEvent.click(screen.getByRole('radio', { name: 'Replace all tags' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    const message = mocks.confirm.mock.calls[0][0] as string
    expect(message).toContain('with: (none)')
    expect(message).toContain('No tags selected = clear all tags on these videos.')
  })

  it('explains an empty tag library instead of showing a blank list', async () => {
    seed({ tags: [] })
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Tags/ }))

    expect(screen.getByText('No tags yet — create them in Settings first.')).toBeInTheDocument()
  })

  it('leaves the selection alone when the tag write is declined', async () => {
    const state = seed()
    mocks.confirm.mockResolvedValue(false)
    await openTags(state)
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    expect(state.batchUpdateTags).not.toHaveBeenCalled()
    expect(state.setSelectionMode).not.toHaveBeenCalled()
  })
})

describe('BatchActionBar collections dialog', () => {
  it('creates a collection from the typed name and adds the selection', async () => {
    const state = seed({ collections: [] })
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))

    expect(screen.getByText('No collections yet — type a name below to create one.')).toBeInTheDocument()
    await userEvent.type(screen.getByPlaceholderText('Or create a new collection'), 'Fresh')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(state.createCollection).toHaveBeenCalledWith('Fresh'))
    await waitFor(() => expect(state.addToCollection).toHaveBeenCalledWith('new', ['a', 'b']))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Added 2 video(s) to collection "Fresh"', 'success'))
    expect(state.setSelectionMode).toHaveBeenCalledWith(false)
  })

  it('refuses a new name that already exists instead of creating a duplicate', async () => {
    const state = seed({ collections: [{ id: 'c1', name: 'Ski', items: [] }] })
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    await userEvent.type(screen.getByPlaceholderText('Or create a new collection'), 'Ski')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(mocks.toast).toHaveBeenCalledWith('A collection named "Ski" already exists — pick it from the list', 'error')
    expect(state.createCollection).not.toHaveBeenCalled()
  })

  it('appends to an existing collection from the radio list', async () => {
    const state = seed({ collections: [{ id: 'c1', name: 'Ski', items: [{ videoId: 'z' }] }] })
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    await userEvent.click(screen.getByRole('radio', { name: /Ski/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(mocks.confirm.mock.calls[0][0]).toContain('Add 2 video(s) to collection "Ski"?')
    await waitFor(() => expect(state.addToCollection).toHaveBeenCalledWith('c1', ['a', 'b']))
  })

  it('reports a failed create and keeps the dialog open', async () => {
    const state = seed({ collections: [] })
    state.createCollection.mockRejectedValueOnce(new Error('name taken'))
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    await userEvent.type(screen.getByPlaceholderText('Or create a new collection'), 'Fresh')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Failed to create collection: name taken', 'error'))
    expect(state.setSelectionMode).not.toHaveBeenCalled()
    expect(screen.getByText('Add to collection')).toBeInTheDocument()
  })

  it('reports a failed append', async () => {
    const state = seed({ collections: [{ id: 'c1', name: 'Ski', items: [] }] })
    state.addToCollection.mockRejectedValueOnce(new Error('read-only'))
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    await userEvent.click(screen.getByRole('radio', { name: /Ski/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Failed to add to collection: read-only', 'error'))
  })

  it('creates nothing when the create confirmation is declined', async () => {
    const state = seed({ collections: [] })
    mocks.confirm.mockResolvedValue(false)
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    await userEvent.type(screen.getByPlaceholderText('Or create a new collection'), 'Fresh')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(state.createCollection).not.toHaveBeenCalled()
  })
})

describe('BatchActionBar legacy conversion outcomes', () => {
  it('reports a clean queue instead of the skipped-file form', async () => {
    seed({ videos: [video('a', { codec: 'wmv3' }), video('b', { codec: 'h264' })] })
    mocks.batchConvert.mockResolvedValueOnce({ queued: 1, skipped: [] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Convert to web copy/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('1 video(s) queued for conversion', 'success'))
  })

  it('queues nothing when the conversion confirmation is declined', async () => {
    seed({ videos: [video('a', { codec: 'wmv3' })] })
    mocks.confirm.mockResolvedValue(false)
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Convert to web copy/ }))
    expect(mocks.batchConvert).not.toHaveBeenCalled()
  })

  it('hides the local-only conversion from a remote client', () => {
    mocks.local = false
    seed({ videos: [video('a', { codec: 'wmv3' })] })
    render(<BatchActionBar />)

    expect(screen.queryByRole('button', { name: /Convert to web copy/ })).not.toBeInTheDocument()
  })
})

describe('BatchActionBar message shaping', () => {
  it('truncates long keep and permanent-delete lists with an ellipsis', async () => {
    const state = seed()
    state.deleteVideos.mockResolvedValueOnce({
      deleted: [],
      kept: [
        { id: 'a', name: 'a.mp4', error: 'locked' },
        { id: 'b', name: 'b.mp4', error: 'busy' },
        { id: 'c', name: 'c.mp4', error: 'denied' },
      ],
      permanentDeleted: [
        { id: 'd', name: 'd.mp4' }, { id: 'e', name: 'e.mp4' }, { id: 'f', name: 'f.mp4' },
      ],
    })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      '3 video(s) were permanently deleted (recycle bin full or auto-evicted): d.mp4, e.mp4 …', 'error',
    ))
    expect(mocks.toast).toHaveBeenCalledWith('3 video(s) could not be deleted: locked; busy …', 'error')
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['a', 'b', 'c'])
  })

  it('clears a rating through the dedicated Clear control', async () => {
    const state = seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Clear' }))
    const message = mocks.confirm.mock.calls[0][0] as string
    expect(message).toContain('Set rating of 2 video(s) to "(clear)"')
    // An existing rating is counted as lost, and the sample carries the star suffix.
    expect(message).toContain('1 of them already carry a different rating that this replaces: 3★ (1)')
    expect(state.batchUpdateMeta).toHaveBeenCalledWith({ a: { rating: 0 }, b: { rating: 0 } })
  })
})

describe('BatchActionBar edges', () => {
  it('does not claim the field is empty when every value already matches', async () => {
    seed({ videos: [video('a', { country: 'China' }), video('b', { country: 'China' })] })
    render(<BatchActionBar />)

    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], 'China')

    const message = mocks.confirm.mock.calls[0][0] as string
    expect(message).toContain('Set country of 2 video(s) to "China"')
    // Both videos already say China: nothing is lost, but the field is not empty.
    expect(message).toContain('None of the selected videos carry a different country, so nothing is lost.')
  })

  it('drives the scene and person picks through the same impact preview', async () => {
    const state = seed()
    render(<BatchActionBar />)

    await userEvent.selectOptions(screen.getAllByRole('combobox')[1], 'Beach')
    await userEvent.selectOptions(screen.getAllByRole('combobox')[2], 'Alice')

    expect(mocks.confirm.mock.calls[0][0]).toContain('Set scene of 2 video(s) to "Beach"')
    expect(mocks.confirm.mock.calls[1][0]).toContain('Set person of 2 video(s) to "Alice"')
    expect(state.batchUpdateMeta).toHaveBeenCalledTimes(2)
  })

  it('falls back to its own wording when a batch write rejects with something else', async () => {
    const state = seed()
    state.batchUpdateMeta.mockRejectedValueOnce('offline')
    render(<BatchActionBar />)

    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], 'Japan')
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Batch action failed', 'error'))
    expect(state.setSelectionMode).not.toHaveBeenCalled()
  })

  it('does nothing when the delete confirmation is declined', async () => {
    const state = seed()
    mocks.confirm.mockResolvedValue(false)
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(state.deleteVideos).not.toHaveBeenCalled()
  })

  it('reports two skipped conversions with an ellipsis', async () => {
    seed({ videos: [video('a', { codec: 'wmv3' }), video('b'), video('c')] })
    mocks.batchConvert.mockResolvedValueOnce({
      queued: 0,
      skipped: [{ id: 'b', reason: 'already (web)' }, { id: 'c', reason: 'queue full' }],
    })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Convert to web copy/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      '0 queued, 2 skipped (already (web) …)', 'info'))
  })

  it('keeps the move dialog open when nothing landed and lists the first two failures', async () => {
    const state = seed({
      selectedVideoIds: ['a', 'b', 'c'],
      videos: [video('a'), video('b'), video('c')],
    })
    state.moveVideos.mockResolvedValueOnce({
      moved: [],
      failed: [
        { id: 'a', error: 'locked' },
        { id: 'b', error: 'busy' },
        { id: 'c', error: 'denied' },
      ],
    })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    await userEvent.click(screen.getByRole('radio', { name: 'B' }))
    await userEvent.click(screen.getByRole('button', { name: 'Move' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      '3 video(s) could not be moved: locked; busy …', 'error'))
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.stringContaining('Moved '), 'success')
    expect(screen.getByText('Move to folder')).toBeInTheDocument()
    expect(state.setSelectedVideoIds).toHaveBeenCalledWith(['a', 'b', 'c'])
    expect(state.setSelectionMode).not.toHaveBeenCalled()
  })

  it('falls back to the raw path when no folder name can be derived', async () => {
    seed({ scanPaths: ['/'] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    await userEvent.click(screen.getByRole('radio', { name: '/' }))
    await userEvent.click(screen.getByRole('button', { name: 'Move' }))

    expect(mocks.confirm.mock.calls[0][0]).toContain('Move 2 video(s) to "/"')
  })

  it('shows move progress without a current file', async () => {
    seed({ moveProgress: { movedCount: 2, total: 5 } })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    expect(screen.getByRole('status')).toHaveTextContent('Moving 2/5…')
  })

  it('names a dropped tag that no longer exists by its id', async () => {
    seed({ videos: [video('a', { tagIds: ['t9'] }), video('b')] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Tags/ }))
    await userEvent.click(screen.getByRole('radio', { name: 'Replace all tags' }))

    expect(screen.getByText(/most affected: t9 \(1\)/)).toBeInTheDocument()
  })

  it('drops a tag again when it is unticked', async () => {
    const state = seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Tags/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ski' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    expect(mocks.confirm.mock.calls[0][0]).toBe('Add tags to 2 video(s): (none)?')
    await waitFor(() => expect(state.batchUpdateTags).toHaveBeenCalledWith(['a', 'b'], 'add', []))
  })

  it('closes each dialog from its Cancel, Escape and backdrop', async () => {
    seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Tags/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Batch-set tags')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Move/ }))
    const moveDialog = screen.getByRole('dialog')
    fireEvent(moveDialog, new Event('cancel', { cancelable: true }))
    expect(screen.queryByText('Move to folder')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    await userEvent.click(screen.getByRole('dialog'))
    expect(screen.queryByText('Add to collection')).not.toBeInTheDocument()
  })

  it('keeps a dialog open when the click lands inside it', async () => {
    seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /Tags/ }))
    await userEvent.click(screen.getByText('Batch-set tags'))
    expect(screen.getByText('Batch-set tags')).toBeInTheDocument()
  })

  it('ignores Enter in an empty collection name and a create that returns nothing', async () => {
    const state = seed({ collections: [] })
    state.createCollection.mockResolvedValueOnce(null)
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    const input = screen.getByPlaceholderText('Or create a new collection')

    await userEvent.type(input, '{Enter}')
    expect(mocks.confirm).not.toHaveBeenCalled()

    await userEvent.type(input, 'Fresh')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(state.addToCollection).not.toHaveBeenCalled())
    expect(screen.getByText('Add to collection')).toBeInTheDocument()
  })

  it('leaves the selection alone when the append confirmation is declined', async () => {
    const state = seed({ collections: [{ id: 'c1', name: 'Ski', items: [] }] })
    mocks.confirm.mockResolvedValue(false)
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /Collections/ }))
    await userEvent.click(screen.getByRole('radio', { name: /Ski/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(state.addToCollection).not.toHaveBeenCalled()
    expect(state.setSelectionMode).not.toHaveBeenCalled()
  })
})


describe('BatchActionBar close paths', () => {
  it('honours Cancel, Escape and the backdrop on every dialog', async () => {
    seed()
    render(<BatchActionBar />)
    const openers = [/^Tags/, /^Move/, /^Collections/]
    const headings = ['Batch-set tags', 'Move to folder', 'Add to collection']

    for (let row = 0; row < openers.length; row++) {
      for (const how of ['cancel', 'escape', 'backdrop'] as const) {
        await userEvent.click(screen.getByRole('button', { name: openers[row] }))
        const dialog = screen.getByRole('dialog')
        if (how === 'cancel') await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
        else if (how === 'escape') fireEvent(dialog, new Event('cancel', { cancelable: true }))
        else await userEvent.click(dialog)
        expect(screen.queryByText(headings[row])).not.toBeInTheDocument()
      }
    }
  })

  it('switches from a picked collection to a typed name and back', async () => {
    const state = seed({ collections: [{ id: 'c1', name: 'Ski', items: [] }] })
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /^Collections/ }))
    await userEvent.click(screen.getByRole('radio', { name: /Ski/ }))
    const input = screen.getByPlaceholderText('Or create a new collection')

    await userEvent.type(input, 'Fr')
    expect(screen.getByRole('radio', { name: /Ski/ })).not.toBeChecked()

    await userEvent.clear(input)
    expect(screen.getByRole('radio', { name: /Ski/ })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    expect(state.addToCollection).not.toHaveBeenCalled()
  })

  it('names the destination the same way in the success toast', async () => {
    const state = seed({ scanPaths: ['/'] })
    state.moveVideos.mockResolvedValueOnce({ moved: ['a', 'b'], failed: [] })
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /^Move/ }))
    await userEvent.click(screen.getByRole('radio', { name: '/' }))
    await userEvent.click(screen.getByRole('button', { name: 'Move' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Moved 2 video(s) to "/"', 'success'))
  })
})


describe('BatchActionBar remaining arms', () => {
  it('closes the auto-detect dialog through its own close callback', async () => {
    seed()
    render(<BatchActionBar />)

    await userEvent.click(screen.getByRole('button', { name: /^Auto-detect/ }))
    await userEvent.click(screen.getByTestId('meta-suggest'))

    expect(screen.queryByTestId('meta-suggest')).not.toBeInTheDocument()
  })

  it('switches the tag mode back to add and drops the impact panel', async () => {
    seed({ videos: [video('a', { tagIds: ['t1', 't2'] }), video('b')] })
    render(<BatchActionBar />)
    await userEvent.click(screen.getByRole('button', { name: /^Tags/ }))

    await userEvent.click(screen.getByRole('radio', { name: 'Replace all tags' }))
    expect(screen.getByText(/Drops existing tags from/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('radio', { name: 'Add selected tags' }))
    expect(screen.queryByText(/Drops existing tags from/)).not.toBeInTheDocument()
  })
})

// The action bar is in the first translation slice: a Chinese user must see
// the whole surface switch, not just the title. The suite runs in English by
// default; this flips the preference and reads the same controls back.
describe('BatchActionBar language', () => {
  afterEach(() => setLanguagePreference('system'))

  it('renders the visible actions in Chinese when zh is chosen', async () => {
    seed()
    render(<BatchActionBar />)

    await act(async () => { setLanguagePreference('zh') })
    expect(screen.getByText('已选择 2 个')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '标签…' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '片单…' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '删除' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '移动…' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '退出选择' })).toBeInTheDocument()
    expect(screen.queryByText('Selected 2')).not.toBeInTheDocument()
  })
})
