import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { applyClientContext } from '../api'
import { AppProvider, useApp, useCatalog, useLibraryData, useSelection, useStoreActions, useViewPrefs } from './index'

// The domain contexts exist for the highest-count consumers in the app — the
// cards. A selection toggle or an opened settings panel must not re-render
// them; only an update to the domain they read may. These tests count real
// renders through the Profiler, because that is the guarantee: not "the value
// is equal" but "React never even called the component".

const api = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {}
  for (const name of [
    'getVideos', 'getScanPaths', 'getFaces', 'getTags', 'getCollections', 'getTrash',
    'getCountries', 'getScenes', 'getPersons', 'getLibraryVersion', 'getVideoMetaDelta',
    'setVideoWatched', 'saveProgress', 'getVideoDevice', 'getCachedVideoDevice',
  ]) fns[name] = vi.fn()
  return fns
})

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api, get isLocalClient() { return actual.isLocalClient } }
})

vi.mock('../pinyin', () => ({
  onPinyinReady: () => () => {},
  getPinyinKeys: (text: string) => ({ full: text, initials: text }),
}))

vi.mock('./use-duplicates', () => {
  // One stable engine object: the real hook returns stable callbacks, and a
  // fresh vi.fn() per provider render would churn the actions context and
  // defeat exactly the guarantee these tests assert.
  const engine = {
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
  }
  return { useDuplicatesEngine: () => engine }
})

const probe: { current: useAppReturn | null } = { current: null }
type useAppReturn = ReturnType<typeof useApp>

function Trigger() {
  probe.current = useApp()
  return null
}

let catalogRenders = 0
function CatalogProbe() {
  useCatalog()
  catalogRenders += 1
  return null
}

let libraryRenders = 0
function LibraryProbe() {
  useLibraryData()
  libraryRenders += 1
  return null
}

let actionsRenders = 0
function ActionsProbe() {
  useStoreActions()
  actionsRenders += 1
  return null
}

let viewRenders = 0
function ViewProbe() {
  useViewPrefs()
  viewRenders += 1
  return null
}

let selectionRenders = 0
function SelectionProbe() {
  useSelection()
  selectionRenders += 1
  return null
}

async function mount() {
  render(
    <MemoryRouter>
      <AppProvider>
        <Trigger />
        <CatalogProbe />
        <LibraryProbe />
        <ActionsProbe />
        <ViewProbe />
        <SelectionProbe />
      </AppProvider>
    </MemoryRouter>,
  )
  await vi.waitFor(() => expect(probe.current?.loading).toBe(false))
}

beforeEach(() => {
  vi.clearAllMocks()
  probe.current = null
  catalogRenders = 0
  libraryRenders = 0
  actionsRenders = 0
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
  api.getVideoDevice.mockResolvedValue({ device: null })
  api.getCachedVideoDevice.mockResolvedValue({ device: null })
})

afterEach(() => cleanup())

describe('domain contexts', () => {
  it('a selection toggle re-renders selection consumers but not catalog or actions subscribers', async () => {
    await mount()
    catalogRenders = 0
    libraryRenders = 0
    actionsRenders = 0
    viewRenders = 0
    selectionRenders = 0

    await act(async () => {
      probe.current?.setSelectionMode(true)
      probe.current?.setSelectedVideoIds(['a'])
    })

    expect(probe.current?.selectedVideoIds).toEqual(['a'])
    // The selection domain's own subscriber re-renders (its domain moved);
    // every other narrow subscriber sits still: no tag moved, no row moved,
    // no filter moved, and the actions identity is stable.
    expect(selectionRenders).toBeGreaterThan(0)
    expect(catalogRenders).toBe(0)
    expect(actionsRenders).toBe(0)
    expect(libraryRenders).toBe(0)
    expect(viewRenders).toBe(0)
  })

  it('a filter keystroke re-renders only the view domain', async () => {
    await mount()
    catalogRenders = 0
    libraryRenders = 0
    actionsRenders = 0
    viewRenders = 0
    selectionRenders = 0

    await act(async () => { probe.current?.setFilter('searchQuery', 'sun') })

    expect(viewRenders).toBeGreaterThan(0)
    expect(catalogRenders).toBe(0)
    expect(libraryRenders).toBe(0)
    expect(selectionRenders).toBe(0)
    expect(actionsRenders).toBe(0)
  })

  it('opening settings re-renders neither library, catalog nor actions subscribers', async () => {
    await mount()
    catalogRenders = 0
    libraryRenders = 0
    actionsRenders = 0
    viewRenders = 0
    selectionRenders = 0

    await act(async () => { probe.current?.setShowSettings(true) })

    expect(probe.current?.showSettings).toBe(true)
    expect(catalogRenders).toBe(0)
    expect(libraryRenders).toBe(0)
    expect(actionsRenders).toBe(0)
    expect(viewRenders).toBe(0)
    expect(selectionRenders).toBe(0)
  })

  it('a watch write moves the library domain and leaves catalog and actions alone', async () => {
    api.setVideoWatched.mockResolvedValue({ position: 1, duration: 2, watched: true, lastPlayedAt: 3 })
    await mount()
    catalogRenders = 0
    actionsRenders = 0

    await act(async () => { await probe.current?.setVideoWatched('a', true) })

    expect(catalogRenders).toBe(0)
    expect(actionsRenders).toBe(0)
  })
})

// VideoCard is memo'd AND reads only the narrow domains, so a parent-driven
// rerender with the same props must not render it. The thumbnail's render
// count stands in for the card's: when memo skips the card, its subtree
// renders nothing either. (A Profiler around the card would also count the
// card's own async updates, which is not what this test is about.)
const thumbRenders = vi.hoisted(() => ({ count: 0 }))
vi.mock('../../components/video-thumbnail', async importOriginal => {
  const actual = await importOriginal<typeof import('../../components/video-thumbnail')>()
  return {
    ...actual,
    Thumbnail: () => {
      thumbRenders.count += 1
      return null
    },
  }
})

describe('memoized cards', () => {
  it('a parent rerender with identical props skips the card render', async () => {
    // One real video from the seeded library; the grid renders cards from it.
    api.getVideos.mockResolvedValue({
      videos: [{
        id: 'a', name: 'a.mp4', path: 'C:\\Media\\a.mp4', size: 1, extension: '.mp4',
        lastModified: 0, tagIds: [], meta: { rating: 0, country: '', scene: '', person: '' }, watch: null,
      }],
      nextCursor: null,
    })
    const { VideoCard } = await import('../../components/video-card')

    // Same object identity on purpose: memo compares props shallowly.
    const cardVideo = {
      id: 'a', name: 'a.mp4', path: 'C:\\Media\\a.mp4', size: 1, extension: '.mp4',
      lastModified: 0, tagIds: [], meta: { rating: 0, country: '', scene: '', person: '' }, watch: null,
    } as never
    let parentRenders = 0

    function Parent() {
      parentRenders += 1
      return <VideoCard video={cardVideo} />
    }

    const buildTree = () => (
      <MemoryRouter>
        <AppProvider>
          <Parent />
        </AppProvider>
      </MemoryRouter>
    )
    const { rerender } = render(buildTree())
    // Let every async card-local update settle (the device probe, the provider
    // init) so the baseline is quiet: then a parent-driven rerender must not
    // re-render the memo'd card at all.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    const rendersAfterMount = thumbRenders.count
    expect(rendersAfterMount).toBeGreaterThan(0)

    // A fresh element for the rerender: the same element reference would let
    // React skip the reconciliation pass entirely, proving nothing. The
    // thumbnail render count stands in for the card's: memo skips the card,
    // so its subtree renders nothing either.
    rerender(buildTree())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    expect(parentRenders).toBe(2)
    expect(thumbRenders.count).toBe(rendersAfterMount)
  })
})
