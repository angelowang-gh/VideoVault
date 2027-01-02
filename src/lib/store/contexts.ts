import { createContext } from 'react'
import type { SeriesInfo, VideoFile } from '../types'
import type { AppContextType, CatalogSlice, SelectionSlice, ViewSlice } from './types'
import type { computeView } from './derive-view'

// The store's React contexts, split out of the provider so the subscription
// hooks (subscription.ts) and the provider (index.tsx) share one set of
// context identities. Defining a context twice would silently split the tree
// in two, so this module is the single source of every identity.

// Exported for the node:test sandbox (src/lib/store.test.cjs): its fixture
// walks the provider tree and finds this context by object identity, so a
// reorder of the nested domain providers cannot break the fixture again.
export const AppContext = createContext<AppContextType | null>(null)

// --- Domain contexts ---
// The merged AppContext re-renders every consumer on any store change. These
// narrower contexts exist so per-card leaves — the hundreds of components that
// need only the tag list or the series index — can subscribe to one domain
// and sit through unrelated updates (a selection toggle, a member switch,
// opening settings) without re-rendering at all. `useApp()` keeps its exact
// behavior for everything else.
export const LibraryContext = createContext<{
  videos: VideoFile[]
  loading: boolean
  videosFullyLoaded: boolean
  seriesInfoByVideoId: Map<string, SeriesInfo>
} | null>(null)
export const CatalogContext = createContext<CatalogSlice | null>(null)
export const ViewContext = createContext<ViewSlice | null>(null)
export const SelectionContext = createContext<SelectionSlice | null>(null)
export const MemberContext = createContext<number | null>(null)
// computeView's output: every counter the sidebar renders and the grid's
// filtered list. Its input deliberately excludes selection, settings and the
// member revision, so the identity holds across exactly those updates.
export const DerivedContext = createContext<ReturnType<typeof computeView> | null>(null)

// Every action callback in the provider. The update functions and the
// callbacks themselves are stable (the dependency audit keeps them so), which
// makes this one memo a stable identity — consumers of ActionsContext never
// re-render because the store changed.
export type StoreActions = {
  setFilter: AppContextType['setFilter']
  applyFilters: AppContextType['applyFilters']
  clearFilters: AppContextType['clearFilters']
  setViewMode: AppContextType['setViewMode']
  setSortField: AppContextType['setSortField']
  setSortDirection: AppContextType['setSortDirection']
  setGroupByMonth: AppContextType['setGroupByMonth']
  setShowSettings: AppContextType['setShowSettings']
  refreshVideos: AppContextType['refreshVideos']
  loadMoreVideos: AppContextType['loadMoreVideos']
  setSelectionMode: AppContextType['setSelectionMode']
  setSelectedVideoIds: AppContextType['setSelectedVideoIds']
  saveProgress: AppContextType['saveProgress']
  setVideoWatched: AppContextType['setVideoWatched']
  clearWatchHistory: AppContextType['clearWatchHistory']
  batchUpdateMeta: AppContextType['batchUpdateMeta']
  batchUpdateTags: AppContextType['batchUpdateTags']
  deleteVideos: AppContextType['deleteVideos']
  moveVideos: AppContextType['moveVideos']
  addScanPath: AppContextType['addScanPath']
  createCollection: AppContextType['createCollection']
  addToCollection: AppContextType['addToCollection']
  setShuffleSeed: AppContextType['setShuffleSeed']
  reshuffle: AppContextType['reshuffle']
  registerVisibleDuplicateVideo: AppContextType['registerVisibleDuplicateVideo']
}

export const ActionsContext = createContext<StoreActions | null>(null)
