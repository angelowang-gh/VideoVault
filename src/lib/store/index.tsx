import React, { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { api, isLocalClient, type ProgressMeta } from '../api'
import { buildSeriesIndex } from '../series'
import { toast, withSlowHint } from '../../components/ui/toast'
import { t } from '../i18n'
import type { Collection, SeriesInfo, VideoFile, VideoMeta, VideoClassification, VideoTagChanges, SortField, SortDirection, PersonNameConfirmation, WatchState } from '../types'
import type { AppContextType, AppState, DomainPatch, Filters, LibrarySlice, CatalogSlice, ViewSlice, SelectionSlice } from './types'
import { defaultFilters } from './types'
import { searchParamsToFilters, searchParamsToViewState, hasQueryCriteria, queryCriteriaToParams } from '../filters-query'
import { enqueueOfflineProgress, flushOfflineProgress } from '../offline-progress'

// Browser-only store seed: test harnesses render the provider inside VM
// sandboxes without a window/location.
function initialFiltersFromLocation(): Partial<Filters> {
  try {
    if (typeof window === 'undefined') return {}
    return searchParamsToFilters(new URLSearchParams(window.location.search))
  } catch {
    return {}
  }
}

function initialViewFromLocation(): ReturnType<typeof searchParamsToViewState> {
  try {
    if (typeof window === 'undefined') return {}
    return searchParamsToViewState(new URLSearchParams(window.location.search))
  } catch {
    return {}
  }
}
import { filterVideos, computeView } from './derive-view'
import { onPinyinReady } from '../pinyin'
import { useDuplicatesEngine } from './use-duplicates'

export type { WatchFilter, Filters } from './types'
export { isInProgress } from './utils'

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
const LibraryContext = createContext<{
  videos: VideoFile[]
  loading: boolean
  videosFullyLoaded: boolean
  seriesInfoByVideoId: Map<string, SeriesInfo>
} | null>(null)
const CatalogContext = createContext<CatalogSlice | null>(null)
const ViewContext = createContext<ViewSlice | null>(null)
const SelectionContext = createContext<SelectionSlice | null>(null)
const MemberContext = createContext<number | null>(null)
// computeView's output: every counter the sidebar renders and the grid's
// filtered list. Its input deliberately excludes selection, settings and the
// member revision, so the identity holds across exactly those updates.
const DerivedContext = createContext<ReturnType<typeof computeView> | null>(null)
const ActionsContext = createContext<StoreActions | null>(null)

// Every action callback in the provider. The update functions and the
// callbacks themselves are stable (the dependency audit keeps them so), which
// makes this one memo a stable identity — consumers of ActionsContext never
// re-render because the store changed.
type StoreActions = {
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

// Watcher-driven structure refreshes (file add/remove/move) restart the paged
// library load from page 1, which blanks filtered views until every page
// streams back in. The server debounces a burst of file events into one bump,
// and this spacing is a final fuse against refresh loops. Metadata edits and
// probe write-backs never land here: they merge in place through
// /api/videos/meta-delta without touching pagination.
const STRUCTURE_REFRESH_MIN_INTERVAL_MS = 5000
// Query-mode window re-reads are expensive (one request per loaded page). Probe
// write-backs can keep metaVersion moving for tens of seconds, so a pure
// trailing debounce could re-read the window again and again; this cooldown
// caps how often the convergence actually runs.
const QUERY_WINDOW_REFETCH_MIN_INTERVAL_MS = 15_000
const LIBRARY_POLL_INTERVAL_MS = 5000

// Single-value metadata fields. Tags, watch progress and collections merge
// incrementally across clients, but these are last-write-wins: another tab or
// phone overwriting one is silent and, weeks later, looks like "my edit never
// stuck". Watching them costs a Map entry per edit, not a conflict UI.
const MERGE_WATCHED_FIELDS = ['rating', 'country', 'scene', 'person', 'title', 'year', 'favorite'] as const
type MergeWatchedField = typeof MERGE_WATCHED_FIELDS[number]
const MERGE_WATCHED_LABELS: Record<MergeWatchedField, string> = {
  rating: 'rating', country: 'country', scene: 'scene', person: 'person',
  title: 'title', year: 'year', favorite: 'favorite',
}
// A local edit that never comes back as a delta (server restart drops the ring,
// or the video left the loaded window) must not stay armed forever.
const MERGE_ECHO_TIMEOUT_MS = 120_000

type PendingMetaEdit = { at: number; fields: Map<MergeWatchedField, unknown> }

// Consumes the delta echo of this tab's own metadata edits and reports the ones
// another client overwrote. A delta carrying the value we wrote is our own
// write coming back; anything else for an armed field is a remote overwrite.
function consumePendingMetaEdits(
  pending: Map<string, PendingMetaEdit>,
  entries: Array<{ id: string; meta: VideoMeta }>,
): MergeWatchedField[] {
  const now = Date.now()
  for (const [videoId, record] of pending) {
    if (now - record.at > MERGE_ECHO_TIMEOUT_MS) pending.delete(videoId)
  }
  if (pending.size === 0) return []
  const overwritten = new Set<MergeWatchedField>()
  for (const entry of entries) {
    const record = pending.get(entry.id)
    if (!record) continue
    const incoming = entry.meta as unknown as Record<string, unknown>
    for (const [field, wrote] of [...record.fields]) {
      record.fields.delete(field)
      if (incoming[field] !== wrote) overwritten.add(field)
    }
    if (record.fields.size === 0) pending.delete(entry.id)
  }
  return [...overwritten]
}

// One atom per store domain. The update takes a patch (plain or functional),
// so callers keep stable `[]` dependency lists while still reading fresh state.
function useDomain<S>(initial: S | (() => S)): [S, (patch: DomainPatch<S>) => void] {
  const [slice, setSlice] = useState(initial)
  const update = useCallback((patch: DomainPatch<S>) => {
    setSlice(prev => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))
  }, [])
  return [slice, update]
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  // --- Domain atoms ---
  // Writes go to the narrowest domain that owns the fields: a watch-state
  // write-through touches `library` alone, a filter keystroke touches
  // `viewPrefs` alone. The merged `state` below is what the provider body and
  // the context read; recomposing it is a memo, not a new source of truth.
  const [library, updateLibrary] = useDomain<LibrarySlice>(() => ({
    videos: [],
    videosFullyLoaded: true,
    queryTotal: null,
    libraryCounts: null,
    loading: true,
    loadError: null,
  }))
  const [catalog, updateCatalog] = useDomain<CatalogSlice>(() => ({
    tags: [],
    collections: [],
    trashItems: [],
    scanPaths: [],
    countries: [],
    scenes: [],
    persons: [],
    faceClusters: [],
    faceProcessedIds: [],
    lastScanMigrations: [],
    lastScanMigrationRejections: [],
  }))
  // Seed from the URL before anything renders: shared or refreshed links
  // restore their filters on the very first frame. The refresh below then
  // re-validates ids (e.g. selectedPath) against the loaded folders.
  // Non-browser environments (the VM test harness) have no location.
  const [viewPrefs, updateView] = useDomain<ViewSlice>(() => {
    const initial = initialViewFromLocation()
    return {
      filters: { ...defaultFilters, ...initialFiltersFromLocation() },
      sortField: (initial.sortField ?? 'default') as SortField,
      sortDirection: (initial.sortDirection ?? 'desc') as SortDirection,
      groupByMonth: initial.groupByMonth ?? true,
      viewMode: (initial.viewMode === 'list' ? 'list' : 'grid') as 'grid' | 'list',
      shuffleSeed: initial.shuffleSeed ?? null,
    }
  })
  const [selection, updateSelection] = useDomain<SelectionSlice>(() => ({
    selectionMode: false,
    selectedVideoIds: [],
    moveProgress: null,
  }))
  const [showSettings, setShowSettingsState] = useState(false)
  const [memberRevision, setMemberRevision] = useState(0)

  const state = useMemo<AppState>(() => ({
    ...library,
    ...catalog,
    ...viewPrefs,
    selectionMode: selection.selectionMode,
    selectedVideoIds: selection.selectedVideoIds,
    moveProgress: selection.moveProgress,
    showSettings,
    memberRevision,
  }), [library, catalog, viewPrefs, selection, showSettings, memberRevision])

  const { filters } = state
  // Search looks beyond the filename: tags, person, country and scene all come
  // from the metadata that filenames like GOPR7381.MP4 never carry.
  const tagNamesById = useMemo(() => {
    const map: Record<string, string> = {}
    for (const tag of state.tags) map[tag.id] = tag.name
    return map
  }, [state.tags])
  // Series membership is parsed once per video name, not per filter keystroke.
  const seriesIndex = useMemo(() => buildSeriesIndex(state.videos), [state.videos])
  const seriesInfoByVideoId = seriesIndex.infoByVideoId
  // The library domain's read shape: the rows, their loading envelope, and
  // the series map derived from the rows alone. Its identity only moves when
  // the rows move.
  const libraryValue = useMemo(() => ({
    videos: state.videos,
    loading: library.loading,
    videosFullyLoaded: library.videosFullyLoaded,
    seriesInfoByVideoId,
  }), [state.videos, library.loading, library.videosFullyLoaded, seriesInfoByVideoId])
  // Collection views need membership and the stored item order.
  const collectionIndexes = useMemo(() => {
    const membership = new Map<string, Map<string, number>>()
    for (const collection of state.collections) {
      const order = new Map<string, number>()
      collection.items.forEach((item, index) => {
        if (!order.has(item.videoId)) order.set(item.videoId, index)
      })
      membership.set(collection.id, order)
    }
    return membership
  }, [state.collections])

  // Shared cross-slice guards: an in-flight library refresh blocks duplicate
  // requests and face reloads, and bumps invalidate stale responses.
  const libraryRevision = useRef(0)
  // Query generations are independent of library revisions: a search/filter
  // change swaps the grid without touching the dataset, so paging responses
  // must be invalidated by this epoch as well.
  const queryRequestRevision = useRef(0)
  const faceRequestRevision = useRef(0)
  const refreshingLibrary = useRef(false)

  // Cursor-paged library streaming: the first page paints the grid, scrolling
  // pulls the rest one window at a time, and version bumps restart from the
  // head instead of re-downloading everything at once.
  const VIDEO_PAGE_SIZE = 500
  const videosCursor = useRef<string | null>(null)
  const loadingMoreVideos = useRef<Promise<void> | null>(null)

  // Query mode: any filter or non-default sort is evaluated server-side, and
  // the grid holds only the matching window instead of the whole library.
  // The random shuffle joins them: the server orders the whole filtered scope
  // by a hash of the seed, which the client cannot reproduce over a window.
  // The criteria travel through a ref so the paging callbacks keep stable
  // identities while always sending the current query.
  const { filters: stateFilters, sortField, sortDirection, shuffleSeed } = state
  const queryActive = useMemo(
    () => hasQueryCriteria(stateFilters, sortField, shuffleSeed),
    [stateFilters, sortField, shuffleSeed],
  )
  const queryCriteria = useMemo(
    () => (queryActive ? queryCriteriaToParams(stateFilters, sortField, sortDirection, shuffleSeed) : null),
    [queryActive, stateFilters, sortField, sortDirection, shuffleSeed],
  )
  const queryCriteriaRef = useRef<Record<string, string> | null>(queryCriteria)
  useEffect(() => { queryCriteriaRef.current = queryCriteria }, [queryCriteria])
  const queryActiveRef = useRef(queryActive)
  useEffect(() => { queryActiveRef.current = queryActive }, [queryActive])
  // How many rows the grid currently holds — the query-mode window refetch
  // re-reads at least this many so id coverage (and the scroll position) stay.
  const loadedCountRef = useRef(0)
  useEffect(() => { loadedCountRef.current = state.videos.length }, [state.videos])

  // The pinyin dictionary loads on demand; re-filter once it lands so a query
  // typed during that window is not stuck on raw-text matching.
  const [pinyinReady, setPinyinReady] = useState(false)
  useEffect(() => onPinyinReady(() => setPinyinReady(true)), [])

  const filtered = useMemo(() => filterVideos({
    videos: state.videos,
    filters,
    faceClusters: state.faceClusters,
    tagNamesById,
    seriesInfoByVideoId,
    collectionIndexes,
  }), [state.videos, filters, state.faceClusters, tagNamesById, seriesInfoByVideoId, collectionIndexes, pinyinReady])

  const {
    // Library refreshes reach the engine through these three handles — all
    // stable, so refreshVideos keeps a stable identity for its effects.
    queue: duplicateQueue,
    setDuplicateResult,
    setControlError: setDuplicateControlError,
    duplicatesByVideoId, duplicateScan, duplicateError,
    duplicateControlBusy, duplicatePrefixBusy, duplicateScopeBusy, duplicateControlError, setDuplicateScanPaused,
    setDuplicatePrefixMb,
    duplicateQueueError, duplicateCheckAllBusy, duplicateCheckAllError,
    registerVisibleDuplicateVideo, checkAllDuplicates,
  } = useDuplicatesEngine({
    filtered,
    videos: state.videos,
    scanPaths: state.scanPaths,
    refreshingLibrary,
    libraryRevision,
  })

  const refreshVideos = useCallback(async () => {
    const revision = ++libraryRevision.current
    ++faceRequestRevision.current
    refreshingLibrary.current = true
    duplicateQueue.current?.reset()
    setDuplicateResult(null)
    setDuplicateControlError(null)
    try {
      // Page 1 of the cursor-paged library: the grid paints this window right
      // away and the rest streams in as the user scrolls. With query criteria
      // active, page 1 IS the query's first window — the server filters and
      // sorts, so no full-library download happens at all.
      const criteria = queryCriteriaRef.current
      const [result, scanPaths, faces] = await Promise.all([
        api.getVideos({ limit: VIDEO_PAGE_SIZE, query: criteria ?? undefined }),
        api.getScanPaths(),
        api.getFaces(),
      ])
      if (revision !== libraryRevision.current) return
      videosCursor.current = result.nextCursor ?? null
      updateLibrary({
        videos: result.videos,
        loadError: null,
        videosFullyLoaded: result.nextCursor == null,
        queryTotal: criteria ? result.total : null,
        libraryCounts: result.counts ?? null,
      })
      updateCatalog({
        scanPaths,
        faceClusters: faces.clusters,
        faceProcessedIds: faces.processedVideoIds,
        // Exposed so the UI can notify about moved/renamed files; set on every scan.
        lastScanMigrations: result.migrations ?? [],
        lastScanMigrationRejections: result.migrationRejections ?? [],
      })
      // Re-validate id filters against what this scan actually returned; a
      // folder that vanished must not keep the grid filtered to nothing.
      updateView(s => ({
        filters: {
          ...s.filters,
          selectedPath: scanPaths.includes(s.filters.selectedPath ?? '') ? s.filters.selectedPath : null,
          faceClusterId: faces.clusters.some(c => c.id === s.filters.faceClusterId) ? s.filters.faceClusterId : null,
        },
      }))
    } catch (err) {
      console.error('Failed to load videos:', err)
      // The grid keeps showing the previous library; without this the refresh
      // just silently does nothing from the user's point of view. The message is
      // kept in state as well so an offline first load shows "could not reach
      // the server" instead of an empty library.
      const message = (err as Error).message
      updateLibrary({ loadError: message })
      toast(`Library refresh failed: ${message}`, 'error')
    } finally {
      if (revision === libraryRevision.current) {
        refreshingLibrary.current = false
        // Restart even on failure, when scanPaths retains its previous identity.
        duplicateQueue.current?.refresh()
      }
    }
  }, [updateLibrary, updateCatalog, updateView])

  const loadMoreVideos = useCallback(async () => {
    const inFlight = loadingMoreVideos.current
    // Sharing the in-flight task (instead of returning early) matters: scroll
    // prefetch effects call this repeatedly, and an early return would spin
    // the microtask queue at 100% CPU, starving timers and rendering.
    if (inFlight) return inFlight
    const cursor = videosCursor.current
    if (!cursor) return
    const revision = libraryRevision.current
    const queryRevision = queryRequestRevision.current
    const criteria = queryCriteriaRef.current
    const task = (async () => {
      try {
        const result = await api.getVideos({ cursor, limit: VIDEO_PAGE_SIZE, query: criteria ?? undefined })
        // A criteria change bumps queryRequestRevision immediately (below),
        // before the debounced head fetch swaps the grid. Discard this page
        // instead of appending it to the new query and overwriting its cursor.
        if (revision !== libraryRevision.current || queryRevision !== queryRequestRevision.current) return
        videosCursor.current = result.nextCursor ?? null
        updateLibrary(s => {
          const seen = new Set(s.videos.map(v => v.id))
          return {
            // Appends from the tail can race a head refresh that already
            // included some of the same rows (revision bumps abort most, but
            // a same-revision retry can slip through).
            videos: [...s.videos, ...result.videos.filter(v => !seen.has(v.id))],
            videosFullyLoaded: result.nextCursor == null,
            queryTotal: criteria ? s.queryTotal : null,
          }
        })
      } catch (err) {
        console.error('Failed to load more videos:', err)
        toast(`Could not load more videos: ${(err as Error).message}`, 'error')
      } finally {
        loadingMoreVideos.current = null
      }
    })()
    loadingMoreVideos.current = task
    return task
  }, [updateLibrary])

  // Query-mode head fetch: replaces the grid with the query's first window.
  // Criteria changes are debounced 200ms upstream (search typing fires one
  // request per settled value, and the server's census memo absorbs repeats).
  const fetchQueryHead = useCallback(async () => {
    const revision = libraryRevision.current
    const queryRevision = ++queryRequestRevision.current
    const criteria = queryCriteriaRef.current
    if (!criteria) return
    try {
      const result = await api.getVideos({ limit: VIDEO_PAGE_SIZE, query: criteria })
      if (revision !== libraryRevision.current || queryRevision !== queryRequestRevision.current) return
      videosCursor.current = result.nextCursor ?? null
      updateLibrary(s => ({
        videos: result.videos,
        videosFullyLoaded: result.nextCursor == null,
        queryTotal: result.total,
        libraryCounts: result.counts ?? s.libraryCounts,
      }))
    } catch (err) {
      if (queryRevision !== queryRequestRevision.current) return
      toast(`Search failed: ${(err as Error).message}`, 'error')
    }
  }, [updateLibrary])

  // Re-fetches the currently loaded query window after meta edits (probe
  // write-backs continuously bump metaVersion, so rows can drift across the
  // filter boundary without any structure change). Pages are re-read by the
  // previously loaded count and the window is replaced wholesale, keeping the
  // id set and the scroll position stable.
  const refetchQueryWindow = useCallback(async () => {
    const revision = libraryRevision.current
    const queryRevision = ++queryRequestRevision.current
    const criteria = queryCriteriaRef.current
    if (!criteria) return
    try {
      const loadedCount = loadedCountRef.current
      const collected: VideoFile[] = []
      let cursor: string | null = null
      let total = 0
      for (let guard = 0; guard < 40; guard++) {
        const result = await api.getVideos({
          cursor: cursor ?? undefined,
          limit: VIDEO_PAGE_SIZE,
          query: criteria,
        })
        if (revision !== libraryRevision.current || queryRevision !== queryRequestRevision.current) return
        collected.push(...result.videos)
        total = result.total
        cursor = result.nextCursor ?? null
        if (!cursor || collected.length >= loadedCount) break
      }
      videosCursor.current = cursor
      updateLibrary({
        videos: collected,
        videosFullyLoaded: cursor == null,
        queryTotal: total,
      })
    } catch { /* transient; the next meta-delta re-runs the convergence */ }
  }, [updateLibrary])

  // Re-reads exactly the window the grid holds, in either mode: the same pages
  // in the same order, so the row set — and with it the scroll position —
  // survives and only the row contents change. The member switch is the
  // customer: watch state, rating and favorite belong to the member, while the
  // id set and its order do not (unless the query itself asks for them, as an
  // "unwatched" filter does; then the window simply is a different one).
  const refetchLoadedWindow = useCallback(async (): Promise<'replaced' | 'superseded' | 'failed'> => {
    const revision = ++libraryRevision.current
    const queryRevision = ++queryRequestRevision.current
    const criteria = queryCriteriaRef.current
    try {
      const loadedCount = Math.max(loadedCountRef.current, 1)
      const collected: VideoFile[] = []
      let counts: Awaited<ReturnType<typeof api.getVideos>>['counts']
      let total = 0
      let cursor: string | null = null
      for (let guard = 0; guard < 40; guard++) {
        const result = await api.getVideos({
          cursor: cursor ?? undefined,
          limit: VIDEO_PAGE_SIZE,
          query: criteria ?? undefined,
        })
        // A library refresh or a criteria change that began after this one
        // owns the grid now; its rows answer as the new member as well.
        if (revision !== libraryRevision.current || queryRevision !== queryRequestRevision.current) return 'superseded'
        counts ??= result.counts
        collected.push(...result.videos)
        total = result.total
        cursor = result.nextCursor ?? null
        if (!cursor || collected.length >= loadedCount) break
      }
      videosCursor.current = cursor
      updateLibrary({
        videos: collected,
        videosFullyLoaded: cursor == null,
        queryTotal: criteria ? total : null,
        libraryCounts: counts ?? null,
      })
      return 'replaced'
    } catch {
      return 'failed'
    }
  }, [updateLibrary])

  // A member switch keeps the page. The server starts answering as the new
  // member, so every row in the store is stale — but filters (they live in the
  // URL), the active tab, the scroll position, the selection and every open
  // dialog are the user's and stay exactly where they are; only the rows are
  // read again. A page that cannot re-read them must not keep showing the
  // previous member's slice under the new member's name, so that one case
  // still reloads.
  const switchMember = useCallback(async (profileId: string, pin?: string) => {
    // Progress parked while this device was offline belongs to the member who
    // watched; it has to leave before the cookie names someone else.
    await flushOfflineProgress()
    await api.switchProfile(profileId, pin)
    if (await refetchLoadedWindow() === 'failed') {
      if (typeof window !== 'undefined') window.location.reload()
      return
    }
    setMemberRevision(revision => revision + 1)
  }, [refetchLoadedWindow])

  // Leaving query mode returns to plain library browsing: the grid still holds
  // a narrow filtered window, so pull a fresh default page.
  const wasQueryActive = useRef(queryActive)
  useEffect(() => {
    if (wasQueryActive.current && !queryActive) void refreshVideos()
    wasQueryActive.current = queryActive
  }, [queryActive, refreshVideos])

  // Debounced head fetch on criteria changes (200ms, matching the server's
  // census memo cadence and the search box's typing rhythm).
  const criteriaKey = queryCriteria ? JSON.stringify(queryCriteria) : ''
  useEffect(() => {
    // Invalidate in-flight paging the moment the query changes — including
    // leaving query mode — rather than waiting for the debounced head fetch,
    // so an old page cannot slip into the 200ms gap and write a stale cursor.
    ++queryRequestRevision.current
  }, [criteriaKey])
  useEffect(() => {
    if (!criteriaKey) return
    const timer = setTimeout(() => { void fetchQueryHead() }, 200)
    return () => clearTimeout(timer)
  }, [criteriaKey, fetchQueryHead])

  const refreshTags = useCallback(async () => {
    try {
      const tags = await api.getTags()
      updateCatalog({ tags })
    } catch (err) {
      console.error('Failed to load tags:', err)
      toast(`Tag refresh failed: ${(err as Error).message}`, 'error')
    }
  }, [updateCatalog])

  const refreshCountries = useCallback(async () => {
    try { const c = await api.getCountries(); updateCatalog({ countries: c }) }
    catch (err) {
      console.error('Failed to load countries:', err)
      toast(`Country list refresh failed: ${(err as Error).message}`, 'error')
    }
  }, [updateCatalog])

  const refreshScenes = useCallback(async () => {
    try { const sc = await api.getScenes(); updateCatalog({ scenes: sc }) }
    catch (err) {
      console.error('Failed to load scenes:', err)
      toast(`Scene list refresh failed: ${(err as Error).message}`, 'error')
    }
  }, [updateCatalog])

  const refreshPersons = useCallback(async () => {
    try { const p = await api.getPersons(); updateCatalog({ persons: p }) }
    catch (err) {
      console.error('Failed to load persons:', err)
      toast(`Person list refresh failed: ${(err as Error).message}`, 'error')
    }
  }, [updateCatalog])

  const refreshCollections = useCallback(async () => {
    try { const collections = await api.getCollections(); updateCatalog({ collections }) }
    catch (err) {
      console.error('Failed to load collections:', err)
      toast(`Collection refresh failed: ${(err as Error).message}`, 'error')
    }
  }, [updateCatalog])

  // The trash list names the original absolute path of every deleted file and
  // is host-only on the server; a LAN client would only collect a 403 toast on
  // every load.
  const refreshTrash = useCallback(async () => {
    if (!isLocalClient) return
    try {
      const { items } = await api.getTrash()
      updateCatalog({ trashItems: items })
    } catch (err) {
      console.error('Failed to load trash:', err)
      toast(`Trash refresh failed: ${(err as Error).message}`, 'error')
    }
  }, [updateCatalog])

  const restoreFromTrash = useCallback(async (videoId: string) => {
    await withSlowHint(() => api.restoreFromTrash(videoId), t('toast.slowRecycle'))
    updateCatalog(s => ({ trashItems: s.trashItems.filter(item => item.videoId !== videoId) }))
    // The restored file may carry back its old id; reload the library.
    await refreshVideos()
  }, [refreshVideos, updateCatalog])

  // "Restore all" used to call the single-item restore in a loop, so every item
  // paid for a full library reload (and a failed one blanked the list without a
  // word), and each restore waited for the previous one. Restore the batch
  // concurrently, reload once, and report what did not come back.
  const restoreAllFromTrash = useCallback(async (videoIds: string[]) => {
    // A wide library would otherwise open one recycle-bin operation per file at
    // once; four at a time keeps Windows shell calls in check without serialising.
    const queue = [...videoIds]
    const restored: string[] = []
    let failed = 0
    const worker = async () => {
      for (let videoId = queue.shift(); videoId !== undefined; videoId = queue.shift()) {
        try {
          await api.restoreFromTrash(videoId)
          restored.push(videoId)
        } catch {
          failed += 1
        }
      }
    }
    await withSlowHint(
      () => Promise.all(Array.from({ length: Math.min(4, videoIds.length) }, worker)),
      t('toast.slowRecycle'),
    )
    if (restored.length > 0) {
      const done = new Set(restored)
      updateCatalog(s => ({ trashItems: s.trashItems.filter(item => !done.has(item.videoId)) }))
      await refreshVideos()
    }
    return { restored: restored.length, failed }
  }, [refreshVideos, updateCatalog])

  const discardTrashRecord = useCallback(async (videoId: string) => {
    await api.discardTrashRecord(videoId)
    updateCatalog(s => ({ trashItems: s.trashItems.filter(item => item.videoId !== videoId) }))
  }, [updateCatalog])

  const purgeTrashItem = useCallback(async (videoId: string, previewToken: string) => {
    const result = await withSlowHint(() => api.purgeTrashItem(videoId, previewToken), t('toast.slowRecycle'))
    updateCatalog(s => ({ trashItems: s.trashItems.filter(item => item.videoId !== videoId) }))
    return result
  }, [updateCatalog])

  const createCollection = useCallback(async (name: string) => {
    const collection = await api.createCollection(name)
    updateCatalog(s => ({ collections: [...s.collections, collection] }))
    return collection
  }, [updateCatalog])

  const renameCollection = useCallback(async (id: string, name: string) => {
    const collection = await api.renameCollection(id, name)
    updateCatalog(s => ({ collections: s.collections.map(c => c.id === id ? collection : c) }))
  }, [updateCatalog])

  const deleteCollection = useCallback(async (id: string, previewToken: string) => {
    await api.deleteCollection(id, previewToken)
    updateCatalog(s => ({ collections: s.collections.filter(c => c.id !== id) }))
    // A removed collection must not keep filtering the grid to nothing.
    updateView(s => s.filters.collectionId === id ? { filters: { ...s.filters, collectionId: null } } : s)
  }, [updateCatalog, updateView])

  const replaceCollection = useCallback((collection: Collection) => {
    updateCatalog(s => ({ collections: s.collections.map(c => c.id === collection.id ? collection : c) }))
  }, [updateCatalog])

  const addToCollection = useCallback(async (id: string, videoIds: string[]) => {
    replaceCollection(await api.addToCollection(id, videoIds))
  }, [replaceCollection])

  const removeFromCollection = useCallback(async (id: string, videoIds: string[]) => {
    replaceCollection(await api.removeFromCollection(id, videoIds))
  }, [replaceCollection])

  const setCollectionOrder = useCallback(async (id: string, videoIds: string[]) => {
    replaceCollection(await api.setCollectionOrder(id, videoIds))
  }, [replaceCollection])

  const refreshFaces = useCallback(async () => {
    if (refreshingLibrary.current) return
    const library = libraryRevision.current
    const revision = ++faceRequestRevision.current
    try {
      const result = await api.getFaces()
      if (library !== libraryRevision.current || revision !== faceRequestRevision.current) return
      updateCatalog({
        faceClusters: result.clusters,
        faceProcessedIds: result.processedVideoIds,
      })
      updateView(s => ({
        filters: {
          ...s.filters,
          faceClusterId: result.clusters.some(c => c.id === s.filters.faceClusterId) ? s.filters.faceClusterId : null,
        },
      }))
    } catch (err) {
      console.error('Failed to load faces:', err)
      toast(`Face data refresh failed: ${(err as Error).message}`, 'error')
    }
  }, [updateCatalog, updateView])

  useEffect(() => {
    async function init() {
      updateLibrary({ loading: true })
      await Promise.all([refreshVideos(), refreshTags(), refreshCollections(), refreshTrash(), refreshCountries(), refreshScenes(), refreshPersons()])
      updateLibrary({ loading: false })
      // Reports parked while offline replay now that the server answered.
      void flushOfflineProgress()
    }
    init()
    // Coming back online is the other natural replay trigger. Guarded: the
    // store test sandbox runs effects without a window object.
    if (typeof window !== 'undefined') {
      const onOnline = () => { void flushOfflineProgress() }
      window.addEventListener('online', onOnline)
      return () => window.removeEventListener('online', onOnline)
    }
  }, [refreshVideos, refreshTags, refreshCollections, refreshTrash, refreshCountries, refreshScenes, refreshPersons, updateLibrary])

  // Merges per-video changes (edits from another client, probe write-backs)
  // into the loaded pages without resetting pagination or the duplicate queue.
  // Fields this tab wrote and is waiting to see echoed back by meta-delta.
  const pendingMetaEdits = useRef(new Map<string, PendingMetaEdit>())
  const rememberMetaEdit = useCallback((videoId: string, patch: Partial<VideoMeta>) => {
    const fields = new Map<MergeWatchedField, unknown>()
    for (const field of MERGE_WATCHED_FIELDS) {
      if (!(field in patch)) continue
      fields.set(field, (patch as Record<string, unknown>)[field])
    }
    if (fields.size === 0) return
    pendingMetaEdits.current.set(videoId, { at: Date.now(), fields })
  }, [])

  // The payload carries tag membership too, so card badges follow another
  // tab's tag edits. Sidebar counts stay stale until the next full refresh.
  const patchVideosInPlace = useCallback((entries: Array<{ id: string; meta: VideoMeta; tagIds: string[] }>) => {
    if (entries.length === 0) return
    const overwritten = consumePendingMetaEdits(pendingMetaEdits.current, entries)
    updateLibrary(s => {
      const entryById = new Map(entries.map(entry => [entry.id, entry]))
      let touched = false
      const videos = s.videos.map(video => {
        const entry = entryById.get(video.id)
        if (!entry) return video
        touched = true
        return { ...video, meta: entry.meta, tagIds: entry.tagIds }
      })
      return touched ? { videos } : s
    })
    if (overwritten.length > 0) {
      const labels = overwritten.map(field => MERGE_WATCHED_LABELS[field]).join(', ')
      toast(`Another device overwrote this device's edits (${labels})`, 'info')
    }
  }, [updateLibrary])

  // Follow server-side library changes (folder watching, deletes, moves): poll
  // a cheap version triple and react only to what moved. structureVersion pays
  // for a full refresh; metaVersion merges in place; collectionsVersion only
  // re-reads the collection list. The first poll establishes the baselines
  // instead of refreshing. While the tab is hidden the baselines are frozen,
  // so returning to the foreground catches up on the next tick instead of
  // silently adopting the new version as "seen".
  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let windowRefetchTimer: ReturnType<typeof setTimeout> | undefined
    let structureBaseline: number | null = null
    let metaBaseline: number | null = null
    let collectionsBaseline: number | null = null
    let lastStructureRefreshAt = 0
    let lastWindowRefetchAt = 0
    const tick = async () => {
      // A hidden tab must not spend a request on this: the baselines are
      // frozen below anyway, so skipping here costs nothing and the next
      // foreground tick catches up.
      if (disposed || (typeof document !== 'undefined' && document.hidden)) {
        if (!disposed) timer = setTimeout(() => { void tick() }, LIBRARY_POLL_INTERVAL_MS)
        return
      }
      try {
        const versions = await api.getLibraryVersion()
        if (disposed) return
        if (structureBaseline === null || metaBaseline === null || collectionsBaseline === null) {
          structureBaseline = versions.structureVersion
          metaBaseline = versions.metaVersion
          collectionsBaseline = versions.collectionsVersion
        } else if (!document.hidden && !refreshingLibrary.current) {
          if (versions.structureVersion !== structureBaseline) {
            // Throttled: leave the baseline behind so the change re-triggers
            // once the window passes, and keep polling on schedule.
            if (Date.now() - lastStructureRefreshAt >= STRUCTURE_REFRESH_MIN_INTERVAL_MS) {
              lastStructureRefreshAt = Date.now()
              structureBaseline = versions.structureVersion
              metaBaseline = versions.metaVersion
              collectionsBaseline = versions.collectionsVersion
              await refreshVideos()
              if (disposed) return
            }
          } else if (versions.metaVersion !== metaBaseline) {
            const since = metaBaseline
            const delta = await api.getVideoMetaDelta(since)
            if (disposed) return
            // reset means the log no longer covers `since` (server restart or
            // overflow) — only a full refresh can catch up.
            if (delta.reset) await refreshVideos()
            else patchVideosInPlace(delta.videos)
            metaBaseline = delta.metaVersion
            if (disposed) return
            // In query mode the patch alone is not convergence: rows can have
            // drifted across the filter boundary, so the loaded window is
            // re-read (debounced, and rate-limited — see the constant).
            if (queryActiveRef.current) {
              if (windowRefetchTimer) clearTimeout(windowRefetchTimer)
              const wait = Math.max(
                1500,
                lastWindowRefetchAt + QUERY_WINDOW_REFETCH_MIN_INTERVAL_MS - Date.now(),
              )
              windowRefetchTimer = setTimeout(() => {
                lastWindowRefetchAt = Date.now()
                void refetchQueryWindow()
              }, wait)
            }
          }
          // Collection edits (add/remove/rename) live outside the meta ring.
          if (!disposed && versions.collectionsVersion !== collectionsBaseline) {
            collectionsBaseline = versions.collectionsVersion
            await refreshCollections()
          }
        }
      } catch { /* server briefly unreachable; retry on the next tick */ }
      if (!disposed) timer = setTimeout(() => { void tick() }, LIBRARY_POLL_INTERVAL_MS)
    }
    void tick()
    return () => {
      disposed = true
      clearTimeout(timer)
      if (windowRefetchTimer) clearTimeout(windowRefetchTimer)
    }
  }, [refreshVideos, patchVideosInPlace, refetchQueryWindow, refreshCollections])

  const setFilter = useCallback(<K extends keyof Filters>(key: K, value: Filters[K]) => {
    updateView(s => ({ filters: { ...s.filters, [key]: value } }))
  }, [updateView])

  // Bulk patch used by the URL sync (a full-field patch restores or clears in
  // one render, e.g. arriving from a shared link or a back navigation).
  const applyFilters = useCallback((patch: Partial<Filters>) => {
    updateView(s => ({ filters: { ...s.filters, ...patch } }))
  }, [updateView])

  const clearFilters = useCallback(() => {
    updateView({ filters: { ...defaultFilters } })
  }, [updateView])

  const setViewMode = useCallback((mode: 'grid' | 'list') => { updateView({ viewMode: mode }) }, [updateView])
  // Sort and shuffle are mutually exclusive orderings: filters-query.ts drops
  // the sort params whenever a shuffle seed is present, so leaving both set
  // would highlight a sort the server never applies (and lose it on refresh).
  const setSortField = useCallback((field: SortField) => { updateView({ sortField: field, shuffleSeed: null }) }, [updateView])
  const setSortDirection = useCallback((dir: SortDirection) => { updateView({ sortDirection: dir, shuffleSeed: null }) }, [updateView])
  const setGroupByMonth = useCallback((on: boolean) => { updateView({ groupByMonth: on }) }, [updateView])
  const setShowSettings = useCallback((show: boolean) => { setShowSettingsState(show) }, [])

  const addTag = useCallback(async (name: string, color: string) => {
    const tag = await api.createTag(name, color)
    updateCatalog(s => ({ tags: [...s.tags, tag] }))
    return tag
  }, [updateCatalog])
  const updateTag = useCallback(async (id: string, name: string, color: string) => {
    const tag = await api.updateTag(id, name, color)
    updateCatalog(s => ({ tags: s.tags.map(t => t.id === id ? tag : t) }))
  }, [updateCatalog])
  const deleteTag = useCallback(async (id: string, previewToken: string) => { await api.deleteTag(id, previewToken); await refreshTags(); await refreshVideos() }, [refreshTags, refreshVideos])

  const updateVideoTags = useCallback(async (videoId: string, tagIds: string[]) => {
    await api.updateVideoTags(videoId, tagIds)
    updateLibrary(s => ({ videos: s.videos.map(v => v.id === videoId ? { ...v, tagIds } : v) }))
  }, [updateLibrary])

  const updateVideoClassification = useCallback(async (videoId: string, tagChanges: VideoTagChanges, meta: Partial<VideoClassification>) => {
    const updated = await api.updateVideoClassification(videoId, tagChanges, meta)
    rememberMetaEdit(videoId, meta)
    updateLibrary(s => ({ videos: s.videos.map(v => v.id === videoId ? { ...v, tagIds: updated.tagIds, meta: updated.meta } : v) }))
  }, [rememberMetaEdit, updateLibrary])

  const updateVideoMeta = useCallback(async (videoId: string, meta: Partial<VideoMeta>) => {
    const updated = await api.updateVideoMeta(videoId, meta)
    rememberMetaEdit(videoId, meta)
    updateLibrary(s => ({ videos: s.videos.map(v => v.id === videoId ? { ...v, meta: updated } : v) }))
  }, [rememberMetaEdit, updateLibrary])

  const setVideoCover = useCallback(async (videoId: string, shotIndex: number, shotVersion: number) => {
    const cover = await api.setVideoCover(videoId, shotIndex, shotVersion)
    updateLibrary(s => ({ videos: s.videos.map(v => v.id === videoId ? { ...v, meta: { ...v.meta, cover } } : v) }))
  }, [updateLibrary])

  const confirmPersonName = useCallback(async (videoId: string, confirmation: PersonNameConfirmation) => {
    const revision = libraryRevision.current
    const result = await api.confirmPersonName(videoId, confirmation)
    if (revision === libraryRevision.current) {
      rememberMetaEdit(videoId, { person: result.person })
      ++faceRequestRevision.current
      updateCatalog(s => ({
        persons: result.persons,
        faceClusters: s.faceClusters.map(c => c.id === result.cluster?.id ? { ...c, name: result.cluster.name } : c),
      }))
      updateLibrary(s => ({ videos: s.videos.map(v => v.id === videoId ? { ...v, meta: { ...v.meta, person: result.person } } : v) }))
    }
    return result
  }, [rememberMetaEdit, updateLibrary, updateCatalog])

  const batchUpdateMeta = useCallback(async (updates: Record<string, Partial<VideoMeta>>) => {
    await api.batchUpdateMeta(updates)
    for (const [videoId, patch] of Object.entries(updates)) rememberMetaEdit(videoId, patch)
    updateLibrary(s => ({
      videos: s.videos.map(v => { const u = updates[v.id]; return u ? { ...v, meta: { ...v.meta, ...u } } : v }),
    }))
  }, [rememberMetaEdit, updateLibrary])

  const batchUpdateTags = useCallback(async (videoIds: string[], mode: 'add' | 'replace', tagIds: string[]) => {
    const result = await api.batchUpdateTags(videoIds, mode, tagIds)
    updateLibrary(s => ({
      videos: s.videos.map(v => { const t = result.updated[v.id]; return t ? { ...v, tagIds: t } : v }),
    }))
  }, [updateLibrary])

  // The server moves files into the recycle bin; whatever vanished is gone from
  // the library together with its metadata, faces and thumbnail caches.
  const deleteVideos = useCallback(async (videoIds: string[], options: { permanent?: boolean } = {}) => {
    // Keep the server's per-file reasons: "3 of 10 could not be deleted" without
    // saying why is exactly the silent failure the batch bar had.
    const { deleted, kept, permanentDeleted } = await withSlowHint(
      () => api.deleteVideos(videoIds, options), t('toast.slowRecycle'))
    if (deleted.length > 0) {
      const removed = new Set(deleted)
      updateLibrary(s => ({ videos: s.videos.filter(v => !removed.has(v.id)) }))
      await refreshFaces()
      await refreshTrash()
    }
    return { deleted, kept: kept ?? [], permanentDeleted: permanentDeleted ?? [] }
  }, [refreshFaces, refreshTrash, updateLibrary])

  const moveVideos = useCallback(async (videoIds: string[], targetPath: string) => {
    // The move runs as a server-side job (cross-drive copies take minutes);
    // poll until the final state, mirroring live progress into the store for
    // the move dialog. A same-drive rename still answers on the first tick.
    const { batchId } = await api.startBatchMove(videoIds, targetPath)
    updateSelection({ moveProgress: { movedCount: 0, total: videoIds.length, current: null } })
    let final: Awaited<ReturnType<typeof api.pollBatchMoveProgress>>
    try {
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        const progress = await api.pollBatchMoveProgress(batchId)
        updateSelection({ moveProgress: { movedCount: progress.movedCount, total: progress.total, current: progress.current } })
        if (progress.state === 'done' || progress.state === 'failed') {
          final = progress
          break
        }
      }
    } finally {
      updateSelection({ moveProgress: null })
    }
    if (final.state === 'failed') {
      throw new Error(final.error ?? 'Batch move failed')
    }
    const { moved, failed } = final
    if (moved.length > 0) {
      const byOldId = new Map(moved.map(m => [m.oldId, m]))
      updateLibrary(s => ({
        videos: s.videos.flatMap(v => {
          const target = byOldId.get(v.id)
          return target ? [{ ...v, id: target.newId, path: target.path }] : [v]
        }),
      }))
      await refreshFaces()
    }
    return { moved, failed: failed ?? [] }
  }, [refreshFaces, updateLibrary, updateSelection])

  const setSelectionMode = useCallback((on: boolean) => {
    updateSelection(s => ({ selectionMode: on, selectedVideoIds: on ? s.selectedVideoIds : [] }))
  }, [updateSelection])

  const setSelectedVideoIds = useCallback((ids: string[]) => {
    updateSelection({ selectedVideoIds: ids })
  }, [updateSelection])

  const applyWatchState = useCallback((videoId: string, watch: WatchState | null) => {
    updateLibrary(s => ({ videos: s.videos.map(v => v.id === videoId ? { ...v, watch } : v) }))
  }, [updateLibrary])

  const saveProgress = useCallback(async (videoId: string, position: number, duration: number, meta?: ProgressMeta) => {
    // The response is the authoritative state; a dropped late report answers
    // with the newer server value, which this write-through then applies.
    try {
      const watch = await api.saveProgress(videoId, position, duration, meta)
      applyWatchState(videoId, watch)
    } catch (err) {
      // Offline blob playback (or a dropped connection): park the report so
      // the next online session replays it (server seq-dedup keeps replay
      // idempotent). Re-throw so callers' status effects stay honest.
      enqueueOfflineProgress({ videoId, position, duration, playedAt: Date.now(), ...meta })
      throw err
    }
  }, [applyWatchState])

  const setVideoWatched = useCallback(async (videoId: string, watched: boolean) => {
    const watch = await api.setVideoWatched(videoId, watched)
    applyWatchState(videoId, watch)
  }, [applyWatchState])

  const clearWatchHistory = useCallback(async () => {
    const { cleared } = await api.clearWatchHistory()
    updateLibrary(s => ({ videos: s.videos.map(v => ({ ...v, watch: null })) }))
    return cleared
  }, [updateLibrary])

  const reloadFolders = useCallback(async (scanPaths: string[]) => {
    // Three domains, one user action: the folder list moves to catalog, the
    // rows are dropped and re-streamed from library, and the two id filters
    // that point at folders/faces are cleared. React batches the three writes
    // into one render.
    updateLibrary({ videos: [], loading: true })
    updateCatalog({ scanPaths, faceClusters: [], faceProcessedIds: [] })
    updateView(s => ({ filters: { ...s.filters, selectedPath: null, faceClusterId: null } }))
    await refreshVideos()
    updateLibrary({ loading: false })
  }, [refreshVideos, updateLibrary, updateCatalog, updateView])

  const addScanPath = useCallback(async (p: string) => { await reloadFolders(await api.addScanPath(p)) }, [reloadFolders])
  const removeScanPath = useCallback(async (p: string) => { await reloadFolders(await api.removeScanPath(p)) }, [reloadFolders])
  const updateCountries = useCallback(async (list: string[]) => { await api.updateCountries(list); updateCatalog({ countries: list }) }, [updateCatalog])
  const updateScenes = useCallback(async (list: string[]) => { await api.updateScenes(list); updateCatalog({ scenes: list }) }, [updateCatalog])
  const updatePersons = useCallback(async (list: string[]) => { await api.updatePersons(list); updateCatalog({ persons: list }) }, [updateCatalog])

  const renameFaceCluster = useCallback(async (id: string, name: string) => { await api.renameFaceCluster(id, name); await refreshFaces() }, [refreshFaces])
  const deleteFaceCluster = useCallback(async (id: string, previewToken: string) => { await api.deleteFaceCluster(id, previewToken); await refreshFaces() }, [refreshFaces])
  const mergeFaceClusters = useCallback(async (sourceId: string, targetId: string, previewToken: string) => {
    await api.mergeFaceClusters(sourceId, targetId, previewToken)
    await refreshFaces()
  }, [refreshFaces])

  const view = useMemo(() => computeView({
    videos: library.videos,
    videosFullyLoaded: library.videosFullyLoaded,
    queryTotal: library.queryTotal,
    libraryCounts: library.libraryCounts,
    scanPaths: catalog.scanPaths,
    collections: catalog.collections,
    filters: viewPrefs.filters,
    sortField: viewPrefs.sortField,
    sortDirection: viewPrefs.sortDirection,
    shuffleSeed: viewPrefs.shuffleSeed,
    filtered,
    duplicatesByVideoId,
    collectionIndexes,
    seriesInfoByVideoId,
    queryActive,
    seriesLibraryCounts: library.libraryCounts?.seriesCounts ?? null,
    seriesGroups: seriesIndex.groups.map(group => ({ key: group.key, name: group.name, count: group.episodes.length })),
  }), [library, catalog, viewPrefs, filtered, duplicatesByVideoId, collectionIndexes, seriesInfoByVideoId, queryActive, seriesIndex])

  const setShuffleSeed = useCallback((seed: number | null) => updateView(() => ({
    shuffleSeed: seed,
    // Random order replaces the sort; clear the highlighted field too, or the
    // UI would claim a sort that the query no longer sends.
    ...(seed !== null ? { sortField: 'default' as SortField } : {}),
  })), [updateView])
  const reshuffle = useCallback(() => updateView({ shuffleSeed: Date.now(), sortField: 'default' as SortField }), [updateView])

  // The context value is assembled once per store change, not once per
  // render: the provider's only re-render cause is its own atoms, but the
  // memo keeps that guarantee explicit and gives the object a stable identity
  // between changes.
  const actions = useMemo<StoreActions>(() => ({
    setFilter, applyFilters, clearFilters, setViewMode, setSortField, setSortDirection, setGroupByMonth, setShowSettings,
    refreshVideos, loadMoreVideos, setSelectionMode, setSelectedVideoIds, saveProgress, setVideoWatched,
    clearWatchHistory,
    batchUpdateMeta, batchUpdateTags, deleteVideos, moveVideos,
    createCollection, addToCollection, addScanPath,
    setShuffleSeed, reshuffle,
    registerVisibleDuplicateVideo,
  }), [
    setFilter, applyFilters, clearFilters, setViewMode, setSortField, setSortDirection, setGroupByMonth, setShowSettings,
    refreshVideos, loadMoreVideos, setSelectionMode, setSelectedVideoIds, saveProgress, setVideoWatched,
    clearWatchHistory,
    batchUpdateMeta, batchUpdateTags, deleteVideos, moveVideos,
    createCollection, addToCollection, addScanPath,
    setShuffleSeed, reshuffle,
    registerVisibleDuplicateVideo,
  ])

  const contextValue = useMemo<AppContextType>(() => ({
    ...state, duplicatesByVideoId, duplicateScan, duplicateError,
    duplicateControlBusy, duplicatePrefixBusy, duplicateScopeBusy, duplicateControlError, setDuplicateScanPaused,
    setDuplicatePrefixMb,
    duplicateQueueError, duplicateCheckAllBusy, duplicateCheckAllError,
    registerVisibleDuplicateVideo, checkAllDuplicates, ...view,
    setFilter, applyFilters, clearFilters, setViewMode, setSortField, setSortDirection, setGroupByMonth, setShowSettings,
    refreshVideos, loadMoreVideos, refreshTags, addTag, updateTag, deleteTag,
    refreshCollections, createCollection, renameCollection, deleteCollection,
    addToCollection, removeFromCollection, setCollectionOrder,
    updateVideoTags, updateVideoClassification, updateVideoMeta, setVideoCover, confirmPersonName, batchUpdateMeta,
    batchUpdateTags, deleteVideos, moveVideos, setSelectionMode, setSelectedVideoIds,
    saveProgress, setVideoWatched, clearWatchHistory, switchMember,
    addScanPath, removeScanPath, updateCountries, updateScenes, updatePersons,
    refreshCountries, refreshScenes, refreshPersons,
    refreshFaces, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
    seriesGroups: seriesIndex.groups, seriesInfoByVideoId,
    shuffleSeed: state.shuffleSeed, setShuffleSeed, reshuffle,
    refreshTrash, restoreFromTrash, restoreAllFromTrash, discardTrashRecord, purgeTrashItem,
  }), [
    state, view, duplicatesByVideoId, duplicateScan, duplicateError,
    duplicateControlBusy, duplicatePrefixBusy, duplicateScopeBusy, duplicateControlError,
    duplicateQueueError, duplicateCheckAllBusy, duplicateCheckAllError,
    registerVisibleDuplicateVideo, checkAllDuplicates, setDuplicateScanPaused, setDuplicatePrefixMb,
    setFilter, applyFilters, clearFilters, setViewMode, setSortField, setSortDirection, setGroupByMonth, setShowSettings,
    refreshVideos, loadMoreVideos, refreshTags, addTag, updateTag, deleteTag,
    refreshCollections, createCollection, renameCollection, deleteCollection,
    addToCollection, removeFromCollection, setCollectionOrder,
    updateVideoTags, updateVideoClassification, updateVideoMeta, setVideoCover, confirmPersonName, batchUpdateMeta,
    batchUpdateTags, deleteVideos, moveVideos, setSelectionMode, setSelectedVideoIds,
    saveProgress, setVideoWatched, clearWatchHistory, switchMember,
    addScanPath, removeScanPath, updateCountries, updateScenes, updatePersons,
    refreshCountries, refreshScenes, refreshPersons,
    refreshFaces, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
    seriesInfoByVideoId, seriesIndex, setShuffleSeed, reshuffle,
    refreshTrash, restoreFromTrash, restoreAllFromTrash, discardTrashRecord, purgeTrashItem,
  ])

  return (
    // The merged context stays the OUTERMOST element: the node:test sandbox
    // (src/lib/store.test.cjs) mounts the provider and reaches the merged
    // value through element.type.context on this exact element.
    <AppContext.Provider value={contextValue}>
      <ActionsContext.Provider value={actions}>
        <LibraryContext.Provider value={libraryValue}>
          <CatalogContext.Provider value={catalog}>
            <ViewContext.Provider value={viewPrefs}>
              <SelectionContext.Provider value={selection}>
                <MemberContext.Provider value={memberRevision}>
                  <DerivedContext.Provider value={view}>
                    {children}
                  </DerivedContext.Provider>
                </MemberContext.Provider>
              </SelectionContext.Provider>
            </ViewContext.Provider>
          </CatalogContext.Provider>
        </LibraryContext.Provider>
      </ActionsContext.Provider>
    </AppContext.Provider>
  )
}

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used within AppProvider')
  return ctx
}

// --- Narrow subscriptions ---
// For per-card leaves and other high-count consumers. Each returns only its
// domain, so an update to any other domain — selection, settings, member —
// does not re-render the component at all.

export function useLibraryData() {
  const ctx = useContext(LibraryContext)
  if (!ctx) throw new Error('useLibraryData must be used within AppProvider')
  return ctx
}

export function useCatalog() {
  const ctx = useContext(CatalogContext)
  if (!ctx) throw new Error('useCatalog must be used within AppProvider')
  return ctx
}

export function useViewPrefs() {
  const ctx = useContext(ViewContext)
  if (!ctx) throw new Error('useViewPrefs must be used within AppProvider')
  return ctx
}

export function useSelection() {
  const ctx = useContext(SelectionContext)
  if (!ctx) throw new Error('useSelection must be used within AppProvider')
  return ctx
}

export function useStoreActions() {
  const ctx = useContext(ActionsContext)
  if (!ctx) throw new Error('useStoreActions must be used within AppProvider')
  return ctx
}

export function useMemberRevision() {
  const ctx = useContext(MemberContext)
  if (ctx === null) throw new Error('useMemberRevision must be used within AppProvider')
  return ctx
}

export function useDerived() {
  const ctx = useContext(DerivedContext)
  if (!ctx) throw new Error('useDerived must be used within AppProvider')
  return ctx
}
