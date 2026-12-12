import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { applyClientContext } from '../api'
import type { VideoFile } from '../types'
import { AppProvider, useApp } from './index'
import type { AppContextType } from './types'

// The provider keeps one atom per domain (library / catalog / view / selection
// / ui / member) so an update to one never invalidates the others. These tests
// hold that line at the seams: an update to a domain must leave every other
// domain's identity — and with it every memo downstream — untouched, and a
// member switch must replace the rows instead of keeping the old window.

const api = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {}
  for (const name of [
    'getVideos', 'getScanPaths', 'getFaces', 'getTags', 'getCollections', 'getTrash',
    'getCountries', 'getScenes', 'getPersons', 'getLibraryVersion', 'getVideoMetaDelta',
    'switchProfile', 'setVideoWatched', 'saveProgress',
  ]) fns[name] = vi.fn()
  return fns
})

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api,
    get isLocalClient() { return actual.isLocalClient },
  }
})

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

function video(id: string, watch: VideoFile['watch'] = null): VideoFile {
  return {
    id,
    name: `${id}.mp4`,
    path: `C:\\Media\\${id}.mp4`,
    size: 1000,
    extension: '.mp4',
    lastModified: 0,
    tagIds: [],
    meta: { rating: 0, country: '', scene: '', person: '' },
    watch,
  } as VideoFile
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

beforeEach(() => {
  vi.clearAllMocks()
  probe.current = null
  applyClientContext(true, 'host')
  api.getVideos.mockResolvedValue({ videos: [video('a'), video('b')], nextCursor: null })
  api.getScanPaths.mockResolvedValue(['C:\\Media'])
  api.getFaces.mockResolvedValue({ clusters: [], processedVideoIds: [] })
  api.getTags.mockResolvedValue([{ id: 't1', name: 'Ski', color: 'red' }])
  api.getCollections.mockResolvedValue([])
  api.getTrash.mockResolvedValue({ items: [] })
  api.getCountries.mockResolvedValue([])
  api.getScenes.mockResolvedValue([])
  api.getPersons.mockResolvedValue([])
  api.getLibraryVersion.mockResolvedValue({ structureVersion: 1, metaVersion: 1, collectionsVersion: 1 })
  api.getVideoMetaDelta.mockResolvedValue({ videos: [], metaVersion: 1, reset: false })
})

afterEach(() => {
  cleanup()
})

async function mount() {
  render(<AppProvider><Harness /></AppProvider>)
  await waitFor(() => expect(app().loading).toBe(false))
}

describe('store domains', () => {
  it('a filter update leaves the rows and the catalogs untouched', async () => {
    await mount()
    const before = { videos: app().videos, tags: app().tags, scanPaths: app().scanPaths }

    await act(async () => { app().setFilter('searchQuery', 'sun') })

    expect(app().filters.searchQuery).toBe('sun')
    expect(app().videos).toBe(before.videos)
    expect(app().tags).toBe(before.tags)
    expect(app().scanPaths).toBe(before.scanPaths)
  })

  it('a watch write moves only the library domain', async () => {
    api.setVideoWatched.mockResolvedValue({ position: 10, duration: 100, watched: true, lastPlayedAt: 1 })
    await mount()
    const before = { filters: app().filters, tags: app().tags, selectionMode: app().selectionMode }

    await act(async () => { await app().setVideoWatched('a', true) })

    expect(app().videos.find(v => v.id === 'a')?.watch?.watched).toBe(true)
    expect(app().filters).toBe(before.filters)
    expect(app().tags).toBe(before.tags)
    expect(app().selectionMode).toBe(before.selectionMode)
  })

  it('selection updates stay inside the selection domain', async () => {
    await mount()
    const before = { videos: app().videos, filters: app().filters, tags: app().tags }

    await act(async () => {
      app().setSelectionMode(true)
      app().setSelectedVideoIds(['a'])
    })

    expect(app().selectionMode).toBe(true)
    expect(app().selectedVideoIds).toEqual(['a'])
    expect(app().videos).toBe(before.videos)
    expect(app().filters).toBe(before.filters)
    expect(app().tags).toBe(before.tags)
  })

  it('a member switch replaces the rows instead of keeping the old window', async () => {
    await mount()
    const revisionBefore = app().memberRevision
    const staleRows = app().videos
    api.getVideos.mockResolvedValue({
      videos: [video('a', { position: 5, duration: 10, watched: true, lastPlayedAt: 2 }), video('b')],
      nextCursor: null,
    })

    await act(async () => { await app().switchMember('p2') })

    expect(app().memberRevision).toBe(revisionBefore + 1)
    expect(app().videos).not.toBe(staleRows)
    // The new member's watch state is what the grid now shows — the previous
    // member's rows are gone, not merged beside them.
    expect(app().videos.find(v => v.id === 'a')?.watch?.watched).toBe(true)
    // Filters are the user's (URL-backed) and survive the switch on purpose.
    expect(app().filters.searchQuery).toBe('')
  })

  it('the settings flag is its own domain, not a field of the rows', async () => {
    await mount()
    const before = app().videos

    await act(async () => { app().setShowSettings(true) })

    expect(app().showSettings).toBe(true)
    expect(app().videos).toBe(before)
  })
})
