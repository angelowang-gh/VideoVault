import type {
  VideoFile, Tag, Collection, TrashItem, SeriesGroup, SeriesInfo, VideoMeta,
  VideoClassification, Resolution, Orientation, Rating, DurationCategory,
  VideoTagChanges, SortField, SortDirection, FaceClusterInfo, PersonNameConfirmation,
  PersonNameConfirmationResult, VideoDuplicatesResult, VideoMigration, MigrationRejection,
  LibraryCounts,
} from '../types'

export type WatchFilter = 'continue' | 'recent' | 'watched'

export interface Filters {
  searchQuery: string
  selectedTagIds: string[]
  tagMatch: 'any' | 'all'
  selectedPath: string | null
  year: string | null
  duplicateYear: string | null
  watchFilter: WatchFilter | null
  resolution: Resolution | null
  orientation: Orientation | null
  rating: Rating | null
  duration: DurationCategory | null
  country: string | null
  scene: string | null
  person: string | null
  faceClusterId: string | null
  collectionId: string | null
  seriesKey: string | null
  codec: string | null
  favorite: boolean | null
}

// --- Store domains ---
// The provider keeps one atom per domain instead of a single AppState, so a
// filter keystroke never spreads (or invalidates) the video rows, a watch
// write never touches the tag list, and so on. AppState is the merged read
// shape the context hands out; every field below appears in it exactly once.

// Rows and their paging/loading envelope. Written by the library refresh,
// cursor paging, query windows, watch-state write-throughs and the meta-delta
// patcher — all of which must keep row identity stable for untouched ids.
export interface LibrarySlice {
  videos: VideoFile[]
  // False while cursor pages are still arriving: filters and non-default sorts
  // only see the loaded window until the library finishes streaming in. In
  // query mode it means "the whole matching window is loaded" instead.
  videosFullyLoaded: boolean
  // Query mode only: the server's filtered result total. The grid header
  // counts the matches; the sidebar census stays whole-library.
  queryTotal: number | null
  // Server-side aggregates over the whole library. Present from the first
  // page on, so facet counts never describe the loaded window alone.
  libraryCounts?: LibraryCounts | null
  loading: boolean
  // Set when the last library fetch failed. Without it a failed request simply
  // cleared `loading`, which reads as "this library is empty" when offline.
  loadError: string | null
}

// The reference lists around the rows: everything a filter facet or a page
// reads to render names and memberships.
export interface CatalogSlice {
  tags: Tag[]
  collections: Collection[]
  trashItems: TrashItem[]
  scanPaths: string[]
  countries: string[]
  scenes: string[]
  persons: string[]
  faceClusters: FaceClusterInfo[]
  faceProcessedIds: string[]
  lastScanMigrations: VideoMigration[]
  lastScanMigrationRejections: MigrationRejection[]
}

// What the user is looking at: the URL-backed filter set plus the ordering
// and presentation preferences. Survives a member switch on purpose.
export interface ViewSlice {
  filters: Filters
  sortField: SortField
  sortDirection: SortDirection
  // Month grouping preference. Grouping is only applied when it cannot
  // contradict the active order: a size/rating/duration sort or the random
  // shuffle turn it off automatically (see VideoGrid).
  groupByMonth: boolean
  viewMode: 'grid' | 'list'
  shuffleSeed: number | null
}

// The batch-selection workspace: which cards are ticked and the live progress
// of a background move job. Nothing here outlives leaving selection mode.
export interface SelectionSlice {
  selectionMode: boolean
  selectedVideoIds: string[]
  // Live batch-move progress while a background move job runs (a cross-drive
  // copy takes minutes); null when no move is in flight.
  moveProgress: { movedCount: number; total: number; current: string | null } | null
}

// A partial update to one domain: plain fields, or a function of the domain's
// current value (so a callback keeps a `[]` dependency list and still reads
// fresh state).
export type DomainPatch<S> = Partial<S> | ((current: S) => Partial<S>)

export interface AppState extends LibrarySlice, CatalogSlice, ViewSlice, SelectionSlice {
  showSettings: boolean
  // Bumped by a member switch, in the same update that replaces the rows with
  // the new member's. Anything that fetches member-scoped data of its own —
  // the history page, the player's recommendations and resume decision —
  // re-runs on it. Views that only read the store need nothing: their rows
  // have already changed.
  memberRevision: number
}

export interface AppContextType extends AppState {
  duplicatesByVideoId: Record<string, VideoFile[]>
  duplicateScan: VideoDuplicatesResult | null
  duplicateError: string | null
  duplicateControlBusy: boolean
  duplicatePrefixBusy: boolean
  duplicateScopeBusy: boolean
  duplicateControlError: string | null
  duplicateQueueError: string | null
  duplicateCheckAllBusy: boolean
  duplicateCheckAllError: string | null
  registerVisibleDuplicateVideo: (videoId: string) => () => void
  checkAllDuplicates: () => void
  setDuplicateScanPaused: (paused: boolean) => Promise<void>
  setDuplicatePrefixMb: (prefixMb: number) => Promise<void>
  setFilter: <K extends keyof Filters>(key: K, value: Filters[K]) => void
  applyFilters: (patch: Partial<Filters>) => void
  clearFilters: () => void
  setViewMode: (mode: 'grid' | 'list') => void
  setSortField: (field: SortField) => void
  setSortDirection: (dir: SortDirection) => void
  setGroupByMonth: (on: boolean) => void
  setShowSettings: (show: boolean) => void
  refreshVideos: () => Promise<void>
  // Cursor-paged library loading: the next page (in default browsing or the
  // active query window).
  loadMoreVideos: () => Promise<void>
  refreshTags: () => Promise<void>
  addTag: (name: string, color: string) => Promise<Tag>
  updateTag: (id: string, name: string, color: string) => Promise<void>
  deleteTag: (id: string, previewToken: string) => Promise<void>
  refreshCollections: () => Promise<void>
  createCollection: (name: string) => Promise<Collection>
  renameCollection: (id: string, name: string) => Promise<void>
  deleteCollection: (id: string, previewToken: string) => Promise<void>
  addToCollection: (id: string, videoIds: string[]) => Promise<void>
  removeFromCollection: (id: string, videoIds: string[]) => Promise<void>
  setCollectionOrder: (id: string, videoIds: string[]) => Promise<void>
  updateVideoTags: (videoId: string, tagIds: string[]) => Promise<void>
  updateVideoClassification: (videoId: string, tagChanges: VideoTagChanges, meta: Partial<VideoClassification>) => Promise<void>
  updateVideoMeta: (videoId: string, meta: Partial<VideoMeta>) => Promise<void>
  setVideoCover: (videoId: string, shotIndex: number, shotVersion: number) => Promise<void>
  confirmPersonName: (videoId: string, confirmation: PersonNameConfirmation) => Promise<PersonNameConfirmationResult>
  batchUpdateMeta: (updates: Record<string, Partial<VideoMeta>>) => Promise<void>
  batchUpdateTags: (videoIds: string[], mode: 'add' | 'replace', tagIds: string[]) => Promise<void>
  // `kept` carries the server's per-file reason (locked, missing, cancelled) —
  // the batch bar used to only count the difference and drop it.
  // `permanentDeleted` lists files the recycle bin really destroyed (bin full,
  // auto-eviction) which therefore carry no restorable record.
  deleteVideos: (videoIds: string[], options?: { permanent?: boolean }) => Promise<{
    deleted: string[]
    kept: Array<{ id: string; error: string }>
    permanentDeleted: Array<{ id: string; name: string }>
  }>
  moveVideos: (videoIds: string[], targetPath: string) => Promise<{
    moved: Array<{ oldId: string; newId: string; name: string }>
    failed: Array<{ id: string; error: string }>
  }>
  saveProgress: (videoId: string, position: number, duration: number, meta?: { session: string; seq: number }) => Promise<void>
  setVideoWatched: (videoId: string, watched: boolean) => Promise<void>
  clearWatchHistory: () => Promise<number>
  // Switches the household member without leaving the page: the server starts
  // answering as the new member and the loaded rows are re-read in place.
  // Rejects when the switch itself was refused (nothing has changed then);
  // reloads the page only when the switch succeeded but the rows could not be
  // re-read. Resolves once the store holds the new member's rows.
  switchMember: (profileId: string, pin?: string) => Promise<void>
  setSelectionMode: (on: boolean) => void
  setSelectedVideoIds: (ids: string[]) => void
  continueCount: number
  recentCount: number
  addScanPath: (path: string) => Promise<void>
  removeScanPath: (path: string) => Promise<void>
  updateCountries: (list: string[]) => Promise<void>
  updateScenes: (list: string[]) => Promise<void>
  updatePersons: (list: string[]) => Promise<void>
  refreshCountries: () => Promise<void>
  refreshScenes: () => Promise<void>
  refreshPersons: () => Promise<void>
  refreshFaces: () => Promise<void>
  renameFaceCluster: (id: string, name: string) => Promise<void>
  deleteFaceCluster: (id: string, previewToken: string) => Promise<void>
  mergeFaceClusters: (sourceId: string, targetId: string, previewToken: string) => Promise<void>
  filteredVideos: VideoFile[]
  // Whole-library total, independent of how many cursor pages are loaded.
  totalCount: number
  monthCounts: Record<string, number>
  resolutionCounts: Record<string, number>
  orientationCounts: Record<string, number>
  ratingCounts: Record<number, number>
  durationCounts: Record<string, number>
  countryCounts: Record<string, number>
  sceneCounts: Record<string, number>
  personCounts: Record<string, number>
  tagCounts: Record<string, number>
  pathCounts: Record<string, number>
  yearCounts: Record<string, number>
  yearDuplicateCounts: Record<string, number>
  duplicateScopeCount: number
  collectionCounts: Record<string, number>
  codecCounts: Record<string, number>
  favoriteCount: number
  // Series navigation source: server census in query mode, the local
  // seriesIndex in default browsing. Same render shape either way.
  seriesNavGroups: Array<{ key: string; name: string; count: number }>
  seriesGroups: SeriesGroup[]
  seriesInfoByVideoId: Map<string, SeriesInfo>
  shuffleSeed: number | null
  setShuffleSeed: (seed: number | null) => void
  reshuffle: () => void
  refreshTrash: () => Promise<void>
  restoreFromTrash: (videoId: string) => Promise<void>
  // Restores a whole trash page and reloads the library once, instead of one
  // full reload per item.
  restoreAllFromTrash: (videoIds: string[]) => Promise<{ restored: number; failed: number }>
  discardTrashRecord: (videoId: string) => Promise<void>
  purgeTrashItem: (videoId: string, previewToken: string) => Promise<{ purged: number; backupsScrubbed: number }>
}

export const defaultFilters: Filters = {
  searchQuery: '',
  selectedTagIds: [],
  tagMatch: 'any',
  selectedPath: null,
  year: null,
  duplicateYear: null,
  watchFilter: null,
  resolution: null,
  orientation: null,
  rating: null,
  duration: null,
  country: null,
  scene: null,
  person: null,
  faceClusterId: null,
  collectionId: null,
  seriesKey: null,
  codec: null,
  favorite: null,
}
