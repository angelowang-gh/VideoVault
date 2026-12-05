import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { applyClientContext } from '../api'
import { toast, withSlowHint } from '../../components/ui/toast'
import { enqueueOfflineProgress, flushOfflineProgress } from '../offline-progress'
import { t } from '../i18n'
import type { VideoFile, VideoMeta } from '../types'
import { AppProvider, useApp } from './index'
import type { AppContextType } from './types'

// The store is the app's only state layer: every page calls one of these
// actions and expects the grid to follow. The API is the seam — each test
// scripts the server answer and asserts what the store did with it.
const api = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {}
  for (const name of [
    'getVideos', 'getScanPaths', 'getFaces', 'getTags', 'getCollections', 'getTrash',
    'getCountries', 'getScenes', 'getPersons', 'getLibraryVersion', 'getVideoMetaDelta',
    'restoreFromTrash', 'discardTrashRecord', 'purgeTrashItem',
    'createCollection', 'renameCollection', 'deleteCollection',
    'addToCollection', 'removeFromCollection', 'setCollectionOrder',
    'createTag', 'updateTag', 'deleteTag',
    'updateVideoTags', 'updateVideoClassification', 'updateVideoMeta', 'setVideoCover',
    'confirmPersonName', 'batchUpdateMeta', 'batchUpdateTags',
    'deleteVideos', 'startBatchMove', 'pollBatchMoveProgress',
    'saveProgress', 'setVideoWatched', 'clearWatchHistory', 'switchProfile',
    'addScanPath', 'removeScanPath', 'updateCountries', 'updateScenes', 'updatePersons',
    'renameFaceCluster', 'deleteFaceCluster', 'mergeFaceClusters',
  ]) fns[name] = vi.fn()
  return fns
})

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api,
    // The flag is a live binding the store reads on every call; a plain
    // spread would freeze the value it had when the mock was built.
    get isLocalClient() { return actual.isLocalClient },
  }
})
// The toast sink is replaced and withSlowHint wrapped. Whether a slow call is
// announced is decided inside it and tested in toast.test.tsx; what the store
// is answerable for is that every recycle-bin call goes through it, with the
// recycle-bin notice, and that a failure still comes out as itself.
vi.mock('../../components/ui/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../components/ui/toast')>()
  return {
    ...actual,
    toast: vi.fn(),
    withSlowHint: vi.fn((work: () => Promise<unknown>, message: string) => actual.withSlowHint(work, message)),
  }
})
vi.mock('../offline-progress', () => ({
  enqueueOfflineProgress: vi.fn(),
  flushOfflineProgress: vi.fn(async () => {}),
}))
vi.mock('../pinyin', () => ({
  onPinyinReady: () => () => {},
  getPinyinKeys: (text: string) => ({ full: text, initials: text }),
}))
vi.mock('./use-duplicates', () => ({
  useDuplicatesEngine: () => ({
    queue: { current: { reset: vi.fn(), refresh: vi.fn() } },
    setDuplicateResult: vi.fn(),
    setControlError: vi.fn(),
    duplicatesByVideoId: {},
    duplicateScan: null,
    duplicateError: null,
    duplicateControlBusy: false,
    duplicatePrefixBusy: false,
    duplicateScopeBusy: false,
    duplicateControlError: null,
    setDuplicateScanPaused: vi.fn(),
    setDuplicatePrefixMb: vi.fn(),
    duplicateQueueError: null,
    duplicateCheckAllBusy: false,
    duplicateCheckAllError: null,
    registerVisibleDuplicateVideo: vi.fn(),
    checkAllDuplicates: vi.fn(),
  }),
}))

function meta(overrides: Partial<VideoMeta> = {}): VideoMeta {
  return { rating: 0, country: '', scene: '', person: '', ...overrides }
}

function video(id: string, overrides: Partial<VideoFile> = {}): VideoFile {
  return {
    id,
    name: `${id}.mp4`,
    path: `C:\\Media\\${id}.mp4`,
    size: 1000,
    extension: '.mp4',
    lastModified: 0,
    tagIds: [],
    meta: meta(),
    watch: null,
    ...overrides,
  }
}

const probe: { current: AppContextType | null } = { current: null }
function Harness() {
  probe.current = useApp()
  return null
}

function app(): AppContextType {
  if (!probe.current) throw new Error('provider not mounted')
  return probe.current
}

async function mount() {
  render(<AppProvider><Harness /></AppProvider>)
  await waitFor(() => expect(app().loading).toBe(false))
}

// Fake timers from the very first frame: the library poll starts its 5s clock
// on mount, so switching clocks afterwards would leave an orphaned real timer.
async function mountOnFakeTimers() {
  vi.useFakeTimers()
  render(<AppProvider><Harness /></AppProvider>)
  for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

// Restore the address the file started with: the store seeds its first frame
// from the URL, so a seeded test must not hand its query to whatever runs next.
let initialUrl = '/'

beforeEach(() => {
  vi.clearAllMocks()
  initialUrl = window.location.pathname + window.location.search
  probe.current = null
  // The trash list is host-only on the server; the store only asks for it as
  // the host (see "a LAN client never asks for the trash list").
  applyClientContext(true, 'host')
  api.getVideos.mockResolvedValue({ videos: [], nextCursor: null })
  api.getScanPaths.mockResolvedValue([])
  api.getFaces.mockResolvedValue({ clusters: [], processedVideoIds: [] })
  api.getTags.mockResolvedValue([])
  api.getCollections.mockResolvedValue([])
  api.getTrash.mockResolvedValue({ items: [] })
  api.getCountries.mockResolvedValue([])
  api.getScenes.mockResolvedValue([])
  api.getPersons.mockResolvedValue([])
  api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 1, collectionsVersion: 1 })
  api.getVideoMetaDelta.mockResolvedValue({ videos: [], metaVersion: 1, reset: false })
  api.restoreFromTrash.mockResolvedValue({})
  api.discardTrashRecord.mockResolvedValue({})
  api.purgeTrashItem.mockResolvedValue({ purged: 1, backupsScrubbed: 0 })
  api.deleteVideos.mockResolvedValue({ deleted: [], kept: [], permanentDeleted: [] })
  api.clearWatchHistory.mockResolvedValue({ cleared: 3 })
  api.switchProfile.mockResolvedValue({ current: 'p2' })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  // Drop the visibility override so the next test sees a visible tab again.
  delete (document as unknown as Record<string, unknown>).hidden
  // A URL-seeded view state must not leak into the next instance.
  window.history.replaceState({}, '', initialUrl)
})

describe('AppProvider bootstrap', () => {
  it('a LAN client never asks for the trash list', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    applyClientContext(false, 'viewer')

    await mount()
    await act(async () => { await app().refreshTrash() })

    expect(app().videos).toHaveLength(1)
    expect(app().trashItems).toEqual([])
    expect(api.getTrash).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('loads the library, the facet lists and clears the loading flag', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    api.getScanPaths.mockResolvedValue(['C:\\Media'])
    api.getTags.mockResolvedValue([{ id: 't1', name: 'Action', color: '#f00' }])
    api.getTrash.mockResolvedValue({ items: [{ videoId: 'v9' }] })

    await mount()

    expect(app().videos).toHaveLength(2)
    expect(app().scanPaths).toEqual(['C:\\Media'])
    expect(app().tags).toHaveLength(1)
    expect(app().trashItems).toHaveLength(1)
    // Reports parked while offline replay once the server answers.
    expect(flushOfflineProgress).toHaveBeenCalled()
  })

  it('keeps the previous grid and reports a failed refresh', async () => {
    api.getVideos.mockRejectedValue(new Error('server unreachable'))

    await mount()

    expect(app().loadError).toBe('server unreachable')
    expect(toast).toHaveBeenCalledWith('Library refresh failed: server unreachable', 'error')
  })

  it('drops a selected path the refreshed library no longer has', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    api.getScanPaths.mockResolvedValue(['C:\\Other'])
    await mount()
    await act(async () => { app().setFilter('selectedPath', 'C:\\Gone') })

    await act(async () => { await app().refreshVideos() })

    expect(app().filters.selectedPath).toBeNull()
  })

  it('keeps a face cluster the refreshed answer still reports', async () => {
    const cluster = { id: 'f1', name: 'Alice', repFaceUrl: '/a.jpg', videoIds: ['v1'] }
    api.getFaces.mockResolvedValue({ clusters: [cluster], processedVideoIds: [] })
    await mount()
    await act(async () => { app().setFilter('faceClusterId', 'f1') })

    await act(async () => { await app().refreshVideos() })

    expect(app().filters.faceClusterId).toBe('f1')
  })

  it('marks the library incomplete while the cursor still has pages', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: 'c1' })

    await mount()

    expect(app().videosFullyLoaded).toBe(false)
  })
})

describe('filters and view state', () => {
  it('writes single filters, bulk patches and the reset', async () => {
    await mount()

    await act(async () => { app().setFilter('searchQuery', 'sun') })
    expect(app().filters.searchQuery).toBe('sun')

    await act(async () => { app().applyFilters({ year: '2020', rating: 4 }) })
    expect(app().filters.year).toBe('2020')
    expect(app().filters.rating).toBe(4)

    await act(async () => { app().clearFilters() })
    expect(app().filters.searchQuery).toBe('')
    expect(app().filters.year).toBeNull()
  })

  it('clears the selected ids when leaving selection mode', async () => {
    await mount()

    await act(async () => {
      app().setSelectionMode(true)
      app().setSelectedVideoIds(['v1', 'v2'])
    })
    expect(app().selectedVideoIds).toEqual(['v1', 'v2'])

    await act(async () => { app().setSelectionMode(false) })
    expect(app().selectionMode).toBe(false)
    expect(app().selectedVideoIds).toEqual([])
  })

  it('keeps sort and shuffle mutually exclusive', async () => {
    await mount()

    await act(async () => { app().setShuffleSeed(7) })
    expect(app().shuffleSeed).toBe(7)
    expect(app().sortField).toBe('default')

    await act(async () => { app().setSortField('duration') })
    expect(app().sortField).toBe('duration')
    expect(app().shuffleSeed).toBeNull()

    await act(async () => { app().setShuffleSeed(9) })
    await act(async () => { app().setSortDirection('asc') })
    expect(app().shuffleSeed).toBeNull()

    await act(async () => { app().reshuffle() })
    expect(app().shuffleSeed).not.toBeNull()
    expect(app().sortField).toBe('default')
  })

  it('stores the presentation flags', async () => {
    await mount()

    await act(async () => {
      app().setViewMode('list')
      app().setGroupByMonth(false)
      app().setShowSettings(true)
    })
    expect(app().viewMode).toBe('list')
    expect(app().groupByMonth).toBe(false)
    expect(app().showSettings).toBe(true)
  })
})

describe('paged library loading', () => {
  it('appends the next page and skips rows it already holds', async () => {
    api.getVideos.mockResolvedValueOnce({ videos: [video('v1')], nextCursor: 'c1' })
    await mount()
    api.getVideos.mockResolvedValueOnce({ videos: [video('v1'), video('v2')], nextCursor: null })

    await act(async () => { await app().loadMoreVideos() })

    expect(app().videos.map(v => v.id)).toEqual(['v1', 'v2'])
    expect(app().videosFullyLoaded).toBe(true)
  })

  it('does nothing when the library is already fully loaded', async () => {
    await mount()
    const before = api.getVideos.mock.calls.length

    await act(async () => { await app().loadMoreVideos() })

    expect(api.getVideos).toHaveBeenCalledTimes(before)
  })

  it('reports a failed page instead of dropping it silently', async () => {
    api.getVideos.mockResolvedValueOnce({ videos: [video('v1')], nextCursor: 'c1' })
    await mount()
    api.getVideos.mockRejectedValueOnce(new Error('offline'))

    await act(async () => { await app().loadMoreVideos() })

    expect(toast).toHaveBeenCalledWith('Could not load more videos: offline', 'error')
  })
})

describe('tags and collections', () => {
  it('appends a created tag and replaces an updated one', async () => {
    await mount()
    api.createTag.mockResolvedValue({ id: 't1', name: 'Action', color: '#f00' })
    api.updateTag.mockResolvedValue({ id: 't1', name: 'Stunts', color: '#0f0' })

    await act(async () => { await app().addTag('Action', '#f00') })
    expect(app().tags).toEqual([{ id: 't1', name: 'Action', color: '#f00' }])

    await act(async () => { await app().updateTag('t1', 'Stunts', '#0f0') })
    expect(app().tags[0].name).toBe('Stunts')
  })

  it('creates, renames and replaces collections from the server answer', async () => {
    await mount()
    api.createCollection.mockResolvedValue({ id: 'c1', name: 'Trip', items: [] })
    api.renameCollection.mockResolvedValue({ id: 'c1', name: 'Holiday', items: [] })
    api.addToCollection.mockResolvedValue({ id: 'c1', name: 'Holiday', items: [{ videoId: 'v1' }] })

    await act(async () => { await app().createCollection('Trip') })
    expect(app().collections.map(c => c.name)).toEqual(['Trip'])

    await act(async () => { await app().renameCollection('c1', 'Holiday') })
    expect(app().collections[0].name).toBe('Holiday')

    await act(async () => { await app().addToCollection('c1', ['v1']) })
    expect(app().collections[0].items).toEqual([{ videoId: 'v1' }])
  })

  it('drops a deleted collection and the filter pointing at it', async () => {
    api.getCollections.mockResolvedValue([{ id: 'c1', name: 'Trip', items: [] }, { id: 'c2', name: 'Best', items: [] }])
    await mount()
    await act(async () => { app().setFilter('collectionId', 'c1') })
    api.deleteCollection.mockResolvedValue({})

    await act(async () => { await app().deleteCollection('c1', 'tok') })

    expect(app().collections.map(c => c.id)).toEqual(['c2'])
    expect(app().filters.collectionId).toBeNull()
  })
})

describe('video mutations', () => {
  it('writes tag membership, classification and cover straight into the row', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    api.updateVideoTags.mockResolvedValue({})
    api.updateVideoClassification.mockResolvedValue({ tagIds: ['t1'], meta: meta({ country: 'Japan' }) })
    api.setVideoCover.mockResolvedValue({ version: 1, shotIndex: 2, shotVersion: 1 })

    await act(async () => { await app().updateVideoTags('v1', ['t1']) })
    expect(app().videos[0].tagIds).toEqual(['t1'])

    await act(async () => {
      await app().updateVideoClassification('v1', { addedTagIds: ['t1'], removedTagIds: [] }, { country: 'Japan' })
    })
    expect(app().videos[0].meta.country).toBe('Japan')

    await act(async () => { await app().setVideoCover('v1', 2, 1) })
    expect(app().videos[0].meta.cover).toEqual({ version: 1, shotIndex: 2, shotVersion: 1 })
  })

  it('stores a batch metadata patch on every row it mentions', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    await mount()
    api.batchUpdateMeta.mockResolvedValue({})

    await act(async () => { await app().batchUpdateMeta({ v1: { rating: 5 } }) })

    expect(app().videos[0].meta.rating).toBe(5)
    expect(app().videos[1].meta.rating).toBe(0)
  })

  it('deletes only the rows the server actually removed and reloads the dependent lists', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    await mount()
    api.deleteVideos.mockResolvedValue({ deleted: ['v1'], kept: ['v2'], permanentDeleted: [] })

    let result: any
    await act(async () => { result = await app().deleteVideos(['v1', 'v2'], {}) })

    expect(app().videos.map(v => v.id)).toEqual(['v2'])
    expect(result).toEqual({ deleted: ['v1'], kept: ['v2'], permanentDeleted: [] })
    // Faces die with the file; the recycle bin gained the row.
    expect(api.getFaces).toHaveBeenCalled()
    expect(api.getTrash).toHaveBeenCalled()
  })

  it('routes every recycle-bin call through the slow-call notice and lets a failure out as itself', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    api.getTrash.mockResolvedValue({ items: [
      { videoId: 'v2', path: 'C:\\Media\\v2.mp4', name: 'v2.mp4', size: 1000, deletedAt: 1 },
    ] })
    await mount()
    const hint = vi.mocked(withSlowHint)
    hint.mockClear()

    api.deleteVideos.mockResolvedValue({ deleted: ['v1'], kept: [], permanentDeleted: [] })
    await act(async () => { await app().deleteVideos(['v1'], {}) })
    expect(hint).toHaveBeenCalledTimes(1)
    expect(hint.mock.calls[0][1]).toBe(t('toast.slowRecycle'))

    // A restore that fails must surface the server's reason and leave the
    // record where it was: the notice changes neither.
    api.restoreFromTrash.mockRejectedValueOnce(new Error('the bin was emptied'))
    await act(async () => {
      await expect(app().restoreFromTrash('v2')).rejects.toThrow('the bin was emptied')
    })
    expect(hint).toHaveBeenCalledTimes(2)
    expect(app().trashItems.map(item => item.videoId)).toEqual(['v2'])
  })

  it('rewrites ids and paths after a successful batch move', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    await mount()
    api.startBatchMove.mockResolvedValue({ batchId: 'b1' })
    api.pollBatchMoveProgress.mockResolvedValue({
      state: 'done',
      movedCount: 1,
      total: 1,
      current: null,
      moved: [{ oldId: 'v1', newId: 'v1-new', path: 'D:\\New\\v1.mp4' }],
      failed: [],
    })

    vi.useFakeTimers()
    let moved: any
    await act(async () => {
      const task = app().moveVideos(['v1'], 'D:\\New')
      await vi.advanceTimersByTimeAsync(1000)
      moved = await task
    })

    expect(moved).toEqual({ moved: [{ oldId: 'v1', newId: 'v1-new', path: 'D:\\New\\v1.mp4' }], failed: [] })
    expect(app().videos[0]).toMatchObject({ id: 'v1-new', path: 'D:\\New\\v1.mp4' })
    expect(app().moveProgress).toBeNull()
  })

  it('rethrows a failed batch move after clearing the progress mirror', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    api.startBatchMove.mockResolvedValue({ batchId: 'b1' })
    api.pollBatchMoveProgress.mockResolvedValue({ state: 'failed', error: 'disk full', moved: [], failed: [] })

    vi.useFakeTimers()
    const captured: { error: Error | null } = { error: null }
    await act(async () => {
      const task = app().moveVideos(['v1'], 'D:\\New').catch((err: Error) => { captured.error = err })
      await vi.advanceTimersByTimeAsync(1000)
      await task
    })

    expect(captured.error?.message).toBe('disk full')
    expect(app().moveProgress).toBeNull()
  })
})

describe('trash', () => {
  it('restores one record, drops it from the list and reloads the library', async () => {
    api.getTrash.mockResolvedValue({ items: [{ videoId: 'v9' }, { videoId: 'v8' }] })
    await mount()
    const before = api.getVideos.mock.calls.length

    await act(async () => { await app().restoreFromTrash('v9') })

    expect(app().trashItems).toEqual([{ videoId: 'v8' }])
    expect(api.getVideos.mock.calls.length).toBeGreaterThan(before)
  })

  it('restores a batch concurrently, reloads once and counts the failures', async () => {
    api.getTrash.mockResolvedValue({ items: [{ videoId: 'a' }, { videoId: 'b' }, { videoId: 'c' }] })
    await mount()
    api.restoreFromTrash.mockImplementation(async (id: string) => {
      if (id === 'b') throw new Error('locked')
      return {}
    })
    const before = api.getVideos.mock.calls.length

    let result: any
    await act(async () => { result = await app().restoreAllFromTrash(['a', 'b', 'c']) })

    expect(result).toEqual({ restored: 2, failed: 1 })
    expect(app().trashItems.map(i => i.videoId)).toEqual(['b'])
    // One reload for the whole batch, not one per item.
    expect(api.getVideos.mock.calls.length).toBe(before + 1)
  })

  it('skips the reload when nothing came back', async () => {
    await mount()
    api.restoreFromTrash.mockRejectedValue(new Error('locked'))
    const before = api.getVideos.mock.calls.length

    let result: any
    await act(async () => { result = await app().restoreAllFromTrash(['a', 'b']) })

    expect(result).toEqual({ restored: 0, failed: 2 })
    expect(api.getVideos.mock.calls.length).toBe(before)
  })

  it('answers an empty batch without touching the recycle bin', async () => {
    await mount()

    let result: any
    await act(async () => { result = await app().restoreAllFromTrash([]) })

    expect(result).toEqual({ restored: 0, failed: 0 })
    expect(api.restoreFromTrash).not.toHaveBeenCalled()
  })

  it('discards a record and purges a file with its backup scrub count', async () => {
    api.getTrash.mockResolvedValue({ items: [{ videoId: 'v9' }] })
    await mount()

    await act(async () => { await app().discardTrashRecord('v9') })
    expect(app().trashItems).toEqual([])
    expect(api.discardTrashRecord).toHaveBeenCalledWith('v9')

    api.getTrash.mockResolvedValue({ items: [{ videoId: 'v7' }] })
    await act(async () => { await app().refreshTrash() })
    let purged: any
    await act(async () => { purged = await app().purgeTrashItem('v7', 'tok') })
    expect(purged).toEqual({ purged: 1, backupsScrubbed: 0 })
    expect(app().trashItems).toEqual([])
  })
})

describe('watch progress', () => {
  it('applies the server watch state on save', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    const watch = { position: 42, duration: 100, watched: false, lastPlayedAt: 0 }
    api.saveProgress.mockResolvedValue(watch)

    await act(async () => { await app().saveProgress('v1', 42, 100) })

    expect(app().videos[0].watch).toEqual(watch)
  })

  it('parks an offline report and rethrows so callers stay honest', async () => {
    await mount()
    api.saveProgress.mockRejectedValue(new Error('offline'))

    const captured: { error: Error | null } = { error: null }
    await act(async () => {
      await app().saveProgress('v1', 42, 100, { session: 's1', seq: 3 }).catch((err: Error) => { captured.error = err })
    })

    expect(captured.error?.message).toBe('offline')
    expect(enqueueOfflineProgress).toHaveBeenCalledWith(
      expect.objectContaining({ videoId: 'v1', position: 42, duration: 100, session: 's1', seq: 3 }),
    )
  })

  it('marks a video watched and clears the whole history', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    await mount()
    api.setVideoWatched.mockResolvedValue({ position: 100, duration: 100, watched: true, lastPlayedAt: 0 })

    await act(async () => { await app().setVideoWatched('v1', true) })
    expect(app().videos[0].watch?.watched).toBe(true)

    let cleared: any
    await act(async () => { cleared = await app().clearWatchHistory() })
    expect(cleared).toBe(3)
    expect(app().videos.every(v => v.watch === null)).toBe(true)
  })
})

describe('scan folders and face lists', () => {
  it('swaps the grid for the reloaded library after a folder change', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    api.getScanPaths.mockResolvedValue(['C:\\Media'])
    await mount()
    await act(async () => { app().setFilter('selectedPath', 'C:\\Media') })
    api.addScanPath.mockResolvedValue(['C:\\Media', 'D:\\More'])
    // The refresh that follows re-reads the folder list from the server, so the
    // server answer must match the new selection.
    api.getScanPaths.mockResolvedValue(['C:\\Media', 'D:\\More'])
    api.getVideos.mockResolvedValue({ videos: [video('v3')], nextCursor: null })

    await act(async () => { await app().addScanPath('D:\\More') })

    expect(app().scanPaths).toEqual(['C:\\Media', 'D:\\More'])
    expect(app().videos.map(v => v.id)).toEqual(['v3'])
    expect(app().loading).toBe(false)
    expect(app().filters.selectedPath).toBeNull()
  })

  it('removes a folder through the same reload path', async () => {
    api.getScanPaths.mockResolvedValue(['C:\\Media', 'D:\\More'])
    await mount()
    api.removeScanPath.mockResolvedValue(['C:\\Media'])
    api.getScanPaths.mockResolvedValue(['C:\\Media'])

    await act(async () => { await app().removeScanPath('D:\\More') })

    expect(app().scanPaths).toEqual(['C:\\Media'])
  })

  it('keeps the facet lists in step with the server', async () => {
    await mount()
    api.updateCountries.mockResolvedValue({})
    api.updateScenes.mockResolvedValue({})
    api.updatePersons.mockResolvedValue({})

    await act(async () => {
      await app().updateCountries(['Japan'])
      await app().updateScenes(['Beach'])
      await app().updatePersons(['Ada'])
    })

    expect(app().countries).toEqual(['Japan'])
    expect(app().scenes).toEqual(['Beach'])
    expect(app().persons).toEqual(['Ada'])
  })

  it('reloads faces after a cluster rename, delete or merge', async () => {
    await mount()
    api.renameFaceCluster.mockResolvedValue({})
    api.deleteFaceCluster.mockResolvedValue({})
    api.mergeFaceClusters.mockResolvedValue({})
    const before = api.getFaces.mock.calls.length

    await act(async () => { await app().renameFaceCluster('f1', 'Alice') })
    await act(async () => { await app().deleteFaceCluster('f1', 'tok') })
    await act(async () => { await app().mergeFaceClusters('f1', 'f2', 'tok') })

    expect(api.getFaces).toHaveBeenCalledTimes(before + 3)
  })
})

describe('library version polling', () => {
  it('refreshes the whole library when the structure version moves', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mountOnFakeTimers()
    const before = api.getVideos.mock.calls.length
    api.getLibraryVersion.mockResolvedValue({ structureVersion: 2, metaVersion: 1, collectionsVersion: 1 })
    api.getVideos.mockResolvedValue({ videos: [video('v3')], nextCursor: null })

    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(api.getVideos.mock.calls.length).toBeGreaterThan(before)
    expect(app().videos.map(v => v.id)).toEqual(['v3'])
  })

  it('merges a metadata delta in place without reloading pages', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mountOnFakeTimers()
    const before = api.getVideos.mock.calls.length
    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 2, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({
      videos: [{ id: 'v1', meta: meta({ title: 'Theirs', year: 2021 }), tagIds: ['t9'] }],
      metaVersion: 2,
      reset: false,
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(app().videos[0].meta.title).toBe('Theirs')
    expect(app().videos[0].tagIds).toEqual(['t9'])
    // A patch never costs a page re-read.
    expect(api.getVideos.mock.calls.length).toBe(before)
  })

  it("flags the fields another device overwrote", async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mountOnFakeTimers()
    api.updateVideoMeta.mockResolvedValue(meta({ title: 'Mine' }))
    await act(async () => { await app().updateVideoMeta('v1', { title: 'Mine' }) })

    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 2, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({
      videos: [{ id: 'v1', meta: meta({ title: 'Theirs' }), tagIds: [] }],
      metaVersion: 2,
      reset: false,
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(app().videos[0].meta.title).toBe('Theirs')
    expect(toast).toHaveBeenCalledWith("Another device overwrote this device's edits (title)", 'info')
  })

  it('stays quiet when the delta echoes the value this tab wrote', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mountOnFakeTimers()
    api.updateVideoMeta.mockResolvedValue(meta({ title: 'Mine' }))
    await act(async () => { await app().updateVideoMeta('v1', { title: 'Mine' }) })

    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 2, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({
      videos: [{ id: 'v1', meta: meta({ title: 'Mine' }), tagIds: [] }],
      metaVersion: 2,
      reset: false,
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining('overwrote'), 'info')
  })

  it('re-reads collections when only the collections version moved', async () => {
    await mountOnFakeTimers()
    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 1, collectionsVersion: 2 })
    api.getCollections.mockResolvedValue([{ id: 'c1', name: 'Trip', items: [] }])

    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(api.getCollections.mock.calls.length).toBeGreaterThan(1)
    expect(app().collections.map(c => c.id)).toEqual(['c1'])
  })

  it('survives an unreachable version endpoint and keeps polling', async () => {
    await mountOnFakeTimers()
    api.getLibraryVersion.mockRejectedValue(new Error('offline'))

    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    // A transient miss is not a user-facing error.
    expect(api.getLibraryVersion.mock.calls.length).toBeGreaterThan(1)
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining('offline'), 'error')
  })

  it('parks the poll while the tab is hidden', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    await mountOnFakeTimers()

    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    // No request is spent on a tab nobody is looking at.
    expect(api.getLibraryVersion).not.toHaveBeenCalled()
  })
})

describe('query mode', () => {
  it('replaces the grid with the server-run query window', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    const before = api.getVideos.mock.calls.length
    api.getVideos.mockResolvedValue({ videos: [video('q1')], nextCursor: null, total: 7 })

    await act(async () => { app().setFilter('searchQuery', 'sun') })
    await waitFor(() => expect(api.getVideos.mock.calls.length).toBeGreaterThan(before), { timeout: 1500 })
    await waitFor(() => expect(app().queryTotal).toBe(7), { timeout: 1500 })

    expect(app().videos.map(v => v.id)).toEqual(['q1'])
    const lastCall = api.getVideos.mock.calls[api.getVideos.mock.calls.length - 1][0] as { query?: Record<string, string> }
    expect(lastCall.query).toMatchObject({ searchQuery: 'sun' })
  })

  it('re-reads the loaded window when a metadata delta arrives mid-query', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null, total: 2 })
    await mountOnFakeTimers()
    await act(async () => { app().setFilter('searchQuery', 'sun') })
    // The debounced head fetch lands 200ms later.
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const before = api.getVideos.mock.calls.length

    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 2, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({ videos: [], metaVersion: 2, reset: false })
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    // The window refetch is rate-limited to a 1.5s wait.
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(api.getVideos.mock.calls.length).toBeGreaterThan(before)
    expect(app().videos.map(v => v.id)).toEqual(['v1', 'v2'])
  })

  it('reports a failed search instead of leaving the old grid unexplained', async () => {
    await mount()
    api.getVideos.mockRejectedValueOnce(new Error('timeout'))

    await act(async () => { app().setFilter('searchQuery', 'sun') })
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Search failed: timeout', 'error'), { timeout: 1500 })
  })
})

describe('member switch', () => {
  const stoppedAt = (base: VideoFile, position: number): VideoFile => ({ ...base, watch: { ...base.watch!, position } })
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })

  it('re-reads the loaded rows in place and leaves the view state alone', async () => {
    window.history.replaceState({}, '', '/?searchQuery=sun&sort=size')
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null, total: 2 })
    await mount()
    // Outlive the query mode's debounced head fetch before counting calls.
    await settle()
    await act(async () => { app().setSelectionMode(true); app().setSelectedVideoIds(['v1']) })
    expect(app().sortField).toBe('size')

    const before = api.getVideos.mock.calls.length
    api.getVideos.mockResolvedValue({ videos: [stoppedAt(video('v1'), 60), video('v2')], nextCursor: null, total: 2 })
    await act(async () => { await app().switchMember('p2') })

    expect(api.switchProfile).toHaveBeenCalledWith('p2', undefined)
    expect(api.getVideos.mock.calls.length).toBe(before + 1)
    // The re-read is the query the grid is showing, not a fresh first page.
    const lastCall = api.getVideos.mock.calls[api.getVideos.mock.calls.length - 1][0] as { query?: Record<string, string> }
    expect(lastCall.query).toMatchObject({ searchQuery: 'sun' })
    expect(app().videos[0].watch?.position).toBe(60)
    expect(app().memberRevision).toBe(1)
    // What a reload used to lose: the filters, the sort and the open selection.
    expect(app().filters.searchQuery).toBe('sun')
    expect(app().sortField).toBe('size')
    expect(app().selectionMode).toBe(true)
    expect(app().selectedVideoIds).toEqual(['v1'])
  })

  it('follows the cursor until the window the grid holds is re-read', async () => {
    api.getVideos.mockResolvedValueOnce({ videos: [video('v1'), video('v2')], nextCursor: 'page2' })
    await mount()
    expect(app().videosFullyLoaded).toBe(false)
    api.getVideos.mockResolvedValueOnce({ videos: [video('v3')], nextCursor: null })
    await act(async () => { await app().loadMoreVideos() })
    expect(app().videos.map(v => v.id)).toEqual(['v1', 'v2', 'v3'])
    expect(app().videosFullyLoaded).toBe(true)

    // The new member's rows arrive on the same pages: two, then one.
    api.getVideos
      .mockResolvedValueOnce({ videos: [stoppedAt(video('v1'), 60), stoppedAt(video('v2'), 0)], nextCursor: 'page2' })
      .mockResolvedValueOnce({ videos: [stoppedAt(video('v3'), 30)], nextCursor: null })
    await act(async () => { await app().switchMember('p2') })

    const cursors = api.getVideos.mock.calls.slice(-2).map(call => (call[0] as { cursor?: string }).cursor)
    expect(cursors).toEqual([undefined, 'page2'])
    expect(app().videos.map(v => [v.id, v.watch?.position])).toEqual([['v1', 60], ['v2', 0], ['v3', 30]])
    expect(app().videosFullyLoaded).toBe(true)
  })

  it('reloads only when the switch worked but the rows could not be re-read', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    const original = Object.getOwnPropertyDescriptor(window, 'location')
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } })
    try {
      api.getVideos.mockRejectedValueOnce(new Error('server went away'))
      await act(async () => { await app().switchMember('p2') })
      expect(reload).toHaveBeenCalledTimes(1)
      expect(api.switchProfile).toHaveBeenCalledTimes(1)
      expect(app().memberRevision).toBe(0)
    } finally {
      Object.defineProperty(window, 'location', original!)
    }
  })

  it('stays on this member when the switch itself is refused', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    api.switchProfile.mockRejectedValueOnce(new Error('Wrong PIN'))
    const before = api.getVideos.mock.calls.length

    await expect(app().switchMember('p2', '0000')).rejects.toThrow('Wrong PIN')

    expect(api.switchProfile).toHaveBeenCalledWith('p2', '0000')
    expect(api.getVideos.mock.calls.length).toBe(before)
    expect(app().memberRevision).toBe(0)
  })

  it('sends progress parked while offline before the cookie names the new member', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    vi.mocked(flushOfflineProgress).mockClear()
    api.switchProfile.mockClear()

    await act(async () => { await app().switchMember('p2') })

    expect(flushOfflineProgress).toHaveBeenCalledTimes(1)
    expect(vi.mocked(flushOfflineProgress).mock.invocationCallOrder[0])
      .toBeLessThan(api.switchProfile.mock.invocationCallOrder[0])
  })
})

describe('facet refresh failures', () => {
  it('names each facet that failed instead of failing silently', async () => {
    api.getTags.mockRejectedValue(new Error('boom'))
    api.getCountries.mockRejectedValue(new Error('boom'))
    api.getScenes.mockRejectedValue(new Error('boom'))
    api.getPersons.mockRejectedValue(new Error('boom'))
    api.getCollections.mockRejectedValue(new Error('boom'))
    api.getTrash.mockRejectedValue(new Error('boom'))

    await mount()

    const messages = (toast as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(call => call[0])
    expect(messages).toEqual(expect.arrayContaining([
      'Tag refresh failed: boom',
      'Country list refresh failed: boom',
      'Scene list refresh failed: boom',
      'Person list refresh failed: boom',
      'Collection refresh failed: boom',
      'Trash refresh failed: boom',
    ]))
  })

  it('reports a failed face refresh', async () => {
    await mount()
    api.getFaces.mockRejectedValue(new Error('boom'))

    await act(async () => { await app().refreshFaces() })

    expect(toast).toHaveBeenCalledWith('Face data refresh failed: boom', 'error')
  })
})

describe('people and tag batches', () => {
  it('applies a confirmed person name to the video, the person list and the cluster', async () => {
    const cluster = { id: 'f1', name: 'Cluster 1', repFaceUrl: '/a.jpg', videoIds: ['v1'] }
    api.getFaces.mockResolvedValue({ clusters: [cluster], processedVideoIds: [] })
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mount()
    api.confirmPersonName.mockResolvedValue({
      person: 'Ada',
      persons: ['Ada'],
      cluster: { id: 'f1', name: 'Ada' },
    })

    await act(async () => {
      await app().confirmPersonName('v1', { name: 'Ada', expectedPerson: '', clusterId: 'f1' })
    })

    expect(app().videos[0].meta.person).toBe('Ada')
    expect(app().persons).toEqual(['Ada'])
    expect(app().faceClusters[0].name).toBe('Ada')
  })

  it('spreads a batch tag write across the rows the server answered for', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    await mount()
    api.batchUpdateTags.mockResolvedValue({ updated: { v1: ['t1'] } })

    await act(async () => { await app().batchUpdateTags(['v1', 'v2'], 'add', ['t1']) })

    expect(app().videos[0].tagIds).toEqual(['t1'])
    expect(app().videos[1].tagIds).toEqual([])
  })

  it('removes members and rewrites the stored order from the server answer', async () => {
    api.getCollections.mockResolvedValue([{ id: 'c1', name: 'Trip', items: [{ videoId: 'v1' }, { videoId: 'v2' }] }])
    await mount()
    api.removeFromCollection.mockResolvedValue({ id: 'c1', name: 'Trip', items: [{ videoId: 'v2' }] })
    api.setCollectionOrder.mockResolvedValue({ id: 'c1', name: 'Trip', items: [{ videoId: 'v2' }, { videoId: 'v1' }] })

    await act(async () => { await app().removeFromCollection('c1', ['v1']) })
    expect(app().collections[0].items).toEqual([{ videoId: 'v2' }])

    await act(async () => { await app().setCollectionOrder('c1', ['v2', 'v1']) })
    expect(app().collections[0].items).toEqual([{ videoId: 'v2' }, { videoId: 'v1' }])
  })
})


describe('store internals: concurrency, fallbacks and first frame', () => {
  it('refuses to be read outside the provider', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    function Bare() { useApp(); return null }
    expect(() => render(<Bare />)).toThrow('useApp must be used within AppProvider')
    quiet.mockRestore()
  })

  it('honours the shared view mode before the first paint', async () => {
    window.history.replaceState({}, '', '/?view=list')
    await mount()
    expect(app().viewMode).toBe('list')
  })

  it('shares one in-flight page instead of starting a second', async () => {
    let release: ((value: unknown) => void) | undefined
    api.getVideos
      .mockResolvedValueOnce({ videos: [video('v1')], nextCursor: 'c1' })
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    await mount()

    const first = app().loadMoreVideos()
    const second = app().loadMoreVideos()

    await act(async () => { release?.({ videos: [video('v2')], nextCursor: null }) })
    await act(async () => { await Promise.all([first, second]) })

    // Scroll prefetch effects call this on every frame: a second request would
    // block the microtask queue and starve rendering.
    expect(api.getVideos).toHaveBeenCalledTimes(2)
    expect(app().videos.map(v => v.id)).toEqual(['v1', 'v2'])
  })

  it('keeps a selected path the reload still knows', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    api.getScanPaths.mockResolvedValue(['C:\\Media'])
    await mount()
    await act(async () => { app().setFilter('selectedPath', 'C:\\Media') })

    await act(async () => { await app().refreshVideos() })

    expect(app().filters.selectedPath).toBe('C:\\Media')
  })

  it('skips the face reload while the library itself is still loading', async () => {
    let release: ((value: unknown) => void) | undefined
    api.getVideos.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    render(<AppProvider><Harness /></AppProvider>)
    await act(async () => { await Promise.resolve() })

    const faces = api.getFaces
    faces.mockClear()
    await act(async () => { await app().refreshFaces() })

    // The library revision is already moving; refreshing faces now would race it.
    expect(faces).not.toHaveBeenCalled()

    await act(async () => {
      release?.({ videos: [], nextCursor: null })
      await Promise.resolve()
    })
  })

  it('answers empty list fallbacks when the server omits them', async () => {
    await mount()
    api.deleteVideos.mockResolvedValue({ deleted: ['v1'] })

    const result = await app().deleteVideos(['v1'])

    expect(result).toEqual({ deleted: ['v1'], kept: [], permanentDeleted: [] })
  })

  it('names a failed batch move that never said why', async () => {
    await mountOnFakeTimers()
    api.startBatchMove.mockResolvedValue({ batchId: 'b1' })
    api.pollBatchMoveProgress.mockResolvedValue({ state: 'failed', movedCount: 0, total: 1, current: null, moved: [] })

    let caught: unknown
    const task = app().moveVideos(['v1'], 'D:\\Target').catch(err => { caught = err })
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    await task

    expect((caught as Error).message).toBe('Batch move failed')
    expect(app().moveProgress).toBeNull()
  })

  it('answers a clean batch move without a failure list', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    await mountOnFakeTimers()
    api.startBatchMove.mockResolvedValue({ batchId: 'b1' })
    api.pollBatchMoveProgress.mockResolvedValue({
      state: 'done', movedCount: 1, total: 1, current: null,
      moved: [{ oldId: 'v1', newId: 'v9', path: 'D:\\Media\\v9.mp4' }],
    })

    const task = app().moveVideos(['v1'], 'D:\\Target')
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    const result = await task

    expect(result.failed).toEqual([])
    expect(app().videos[0].id).toBe('v9')
    expect(app().videos[1].id).toBe('v2')
  })

  it('accepts a metadata patch with no watched field', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    await mount()
    api.updateVideoMeta.mockResolvedValue(meta({ title: 'Intro' }))

    await act(async () => { await app().updateVideoMeta('v1', {}) })

    expect(app().videos[0].meta.title).toBe('Intro')
    expect(app().videos[1].meta.title).toBeUndefined()
  })

  it('rewrites only the record each update was for', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    api.getTags.mockResolvedValue([
      { id: 't1', name: 'Alpha', color: '#f00' },
      { id: 't2', name: 'Beta', color: '#0f0' },
    ])
    api.getCollections.mockResolvedValue([
      { id: 'c1', name: 'Trip', items: [] },
      { id: 'c2', name: 'Work', items: [] },
    ])
    await mount()

    api.updateTag.mockResolvedValue({ id: 't1', name: 'Alpha 2', color: '#00f' })
    await act(async () => { await app().updateTag('t1', 'Alpha 2', '#00f') })
    expect(app().tags.find(t => t.id === 't1')?.name).toBe('Alpha 2')
    expect(app().tags.find(t => t.id === 't2')?.name).toBe('Beta')

    api.renameCollection.mockResolvedValue({ id: 'c1', name: 'Journey', items: [] })
    await act(async () => { await app().renameCollection('c1', 'Journey') })
    expect(app().collections.find(c => c.id === 'c1')?.name).toBe('Journey')
    expect(app().collections.find(c => c.id === 'c2')?.name).toBe('Work')

    api.updateVideoTags.mockResolvedValue(undefined)
    await act(async () => { await app().updateVideoTags('v1', ['t1']) })
    expect(app().videos.find(v => v.id === 'v1')?.tagIds).toEqual(['t1'])
    expect(app().videos.find(v => v.id === 'v2')?.tagIds).toEqual([])
  })

  it('leaves the active collection filter alone when another one is deleted', async () => {
    api.getCollections.mockResolvedValue([
      { id: 'c1', name: 'Trip', items: [] },
      { id: 'c2', name: 'Work', items: [] },
    ])
    await mount()
    await act(async () => { app().setFilter('collectionId', 'c1') })
    api.deleteCollection.mockResolvedValue(undefined)

    await act(async () => { await app().deleteCollection('c2', 'p1') })

    expect(app().collections.map(c => c.id)).toEqual(['c1'])
    expect(app().filters.collectionId).toBe('c1')
  })
})

describe('store internals: census, delta edges and collection membership', () => {
  it('reads the whole-library series census for the query sidebar', async () => {
    const counts = { recentCount: 0, total: 0, seriesCounts: [{ key: 's1', name: 'Saga', count: 3 }] }
    api.getVideos.mockResolvedValue({ videos: [], nextCursor: null, counts })
    await mount()
    api.getVideos.mockResolvedValue({ videos: [], nextCursor: null, total: 0, counts })

    await act(async () => { app().setFilter('searchQuery', 'sun') })

    await waitFor(() => expect(app().seriesNavGroups).toEqual([{ key: 's1', name: 'Saga', count: 3 }]), { timeout: 1500 })
  })

  it('clears the shuffle seed without touching the chosen sort', async () => {
    await mount()
    await act(async () => { app().setShuffleSeed(7) })
    expect(app().shuffleSeed).toBe(7)
    await act(async () => { app().setSortField('duration') })

    await act(async () => { app().setShuffleSeed(null) })

    expect(app().shuffleSeed).toBeNull()
    expect(app().sortField).toBe('duration')
  })

  it('leaves the grid alone when a delta names a row this window does not hold', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mountOnFakeTimers()

    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 2, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({
      videos: [{ id: 'ghost', meta: meta({ title: 'Elsewhere' }), tagIds: ['t1'] }],
      metaVersion: 2, reset: false,
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(app().videos.map(v => v.id)).toEqual(['v1'])
    expect(app().videos[0].meta.title).not.toBe('Elsewhere')
  })

  it('refetches the whole library when the delta ring no longer reaches back', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1')], nextCursor: null })
    await mountOnFakeTimers()
    const before = api.getVideos.mock.calls.length

    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 3, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({ videos: [], metaVersion: 3, reset: true })
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(api.getVideos.mock.calls.length).toBeGreaterThan(before)
  })

  it('adds members while the other collection keeps its own', async () => {
    api.getCollections.mockResolvedValue([
      { id: 'c1', name: 'Trip', items: [] },
      { id: 'c2', name: 'Work', items: [{ videoId: 'v9' }] },
    ])
    await mount()
    api.addToCollection.mockResolvedValue({ id: 'c1', name: 'Trip', items: [{ videoId: 'v1' }] })

    await act(async () => { await app().addToCollection('c1', ['v1']) })

    expect(app().collections.find(c => c.id === 'c1')?.items).toEqual([{ videoId: 'v1' }])
    expect(app().collections.find(c => c.id === 'c2')?.items).toEqual([{ videoId: 'v9' }])
  })
})

describe('store internals: single-row writes and query paging', () => {
  it('rewrites one row for a class change, a new cover and a name confirmation', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('v1'), video('v2')], nextCursor: null })
    api.getFaces.mockResolvedValue({
      clusters: [
        { id: 'f1', name: 'Alice', repFaceUrl: '/a.jpg', videoIds: [] },
        { id: 'f2', name: 'Bob', repFaceUrl: '/b.jpg', videoIds: [] },
      ],
      processedVideoIds: [],
    })
    await mount()

    api.updateVideoClassification.mockResolvedValue({ id: 'v1', tagIds: ['t1'], meta: meta({ scene: 'Beach' }) })
    await act(async () => {
      await app().updateVideoClassification('v1', { addedTagIds: ['t1'], removedTagIds: [] }, { scene: 'Beach' })
    })
    expect(app().videos.find(v => v.id === 'v1')?.meta.scene).toBe('Beach')
    expect(app().videos.find(v => v.id === 'v2')?.meta.scene).toBe('')

    api.setVideoCover.mockResolvedValue({ version: 1, shotIndex: 2, shotVersion: 3 })
    await act(async () => { await app().setVideoCover('v2', 2, 3) })
    expect(app().videos.find(v => v.id === 'v2')?.meta.cover).toMatchObject({ shotIndex: 2 })
    expect(app().videos.find(v => v.id === 'v1')?.meta.cover).toBeUndefined()

    api.confirmPersonName.mockResolvedValue({ person: 'Ada', persons: ['Ada'], cluster: { id: 'f1', name: 'Ada' } })
    await act(async () => { await app().confirmPersonName('v1', { name: 'Ada', expectedPerson: '' }) })
    expect(app().videos.find(v => v.id === 'v1')?.meta.person).toBe('Ada')
    expect(app().faceClusters.find(c => c.id === 'f1')?.name).toBe('Ada')
    expect(app().faceClusters.find(c => c.id === 'f2')?.name).toBe('Bob')
  })

  it('keeps the query total while another page streams in', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('q1')], nextCursor: 'c1', total: 7 })
    await mount()
    await act(async () => { app().setFilter('searchQuery', 'sun') })
    await waitFor(() => expect(app().queryTotal).toBe(7), { timeout: 1500 })
    api.getVideos.mockResolvedValue({ videos: [video('q2')], nextCursor: null })

    await act(async () => { await app().loadMoreVideos() })

    expect(app().queryTotal).toBe(7)
    expect(app().videos.map(v => v.id)).toEqual(['q1', 'q2'])
  })
})

describe('store internals: query window convergence', () => {
  it('keeps the loaded window when the convergence refetch hiccups', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('q1')], nextCursor: null, total: 1 })
    await mountOnFakeTimers()
    await act(async () => { app().setFilter('searchQuery', 'sun') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 2, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({ videos: [], metaVersion: 2, reset: false })
    api.getVideos.mockRejectedValue(new Error('offline'))
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    // A transient failure must not blank the grid: the next delta re-runs it.
    expect(app().videos.map(v => v.id)).toEqual(['q1'])
  })

  it('stops re-reading once the loaded window is covered', async () => {
    api.getVideos.mockResolvedValue({ videos: [video('q1')], nextCursor: 'c1', total: 12 })
    await mountOnFakeTimers()
    await act(async () => { app().setFilter('searchQuery', 'sun') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const before = api.getVideos.mock.calls.length

    api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 2, collectionsVersion: 1 })
    api.getVideoMetaDelta.mockResolvedValue({ videos: [], metaVersion: 2, reset: false })
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    // One row was loaded, so one page is enough — the cursor must not be chased.
    expect(api.getVideos.mock.calls.length).toBe(before + 1)
    expect(app().videos.map(v => v.id)).toEqual(['q1'])
  })
})
