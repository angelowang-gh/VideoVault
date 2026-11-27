import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BatchActionBar } from './batch-bar'
import { ApiError } from '@/lib/api'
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

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./meta-suggest-dialog', () => ({ MetaSuggestDialog: () => <div data-testid="meta-suggest" /> }))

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
    expect(message).toContain('None of the selected videos currently carry a country, so nothing is lost.')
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
})