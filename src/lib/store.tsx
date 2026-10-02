import React, { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { pinyin } from 'pinyin-pro'
import { api, ApiError } from './api'
import { buildSeriesIndex } from './series'
import type { VideoFile, Tag, Collection, TrashItem, SeriesGroup, SeriesInfo, VideoMeta, VideoClassification, Resolution, Orientation, Rating, DurationCategory, SortField, SortDirection, FaceClusterInfo, PersonNameConfirmation, PersonNameConfirmationResult, VideoDuplicatesResult, WatchState, VideoMigration } from './types'

export type WatchFilter = 'continue' | 'recent'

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
}

interface AppState {
  videos: VideoFile[]
  tags: Tag[]
  collections: Collection[]
  trashItems: TrashItem[]
  scanPaths: string[]
  countries: string[]
  scenes: string[]
  persons: string[]
  faceClusters: FaceClusterInfo[]
  faceProcessedIds: string[]
  loading: boolean
  filters: Filters
  sortField: SortField
  sortDirection: SortDirection
  viewMode: 'grid' | 'list'
  showSettings: boolean
  selectionMode: boolean
  selectedVideoIds: string[]
  lastScanMigrations: VideoMigration[]
  shuffleSeed: number | null
}

interface AppContextType extends AppState {
  duplicatesByVideoId: Record<string, VideoFile[]>
  duplicateScan: VideoDuplicatesResult | null
  duplicateError: string | null
  duplicateControlBusy: boolean
  duplicateScopeBusy: boolean
  duplicateControlError: string | null
  duplicateQueueError: string | null
  duplicateCheckAllBusy: boolean
  duplicateCheckAllError: string | null
  registerVisibleDuplicateVideo: (videoId: string) => () => void
  checkAllDuplicates: () => void
  setDuplicateScanPaused: (paused: boolean) => Promise<void>
  setFilter: <K extends keyof Filters>(key: K, value: Filters[K]) => void
  clearFilters: () => void
  setViewMode: (mode: 'grid' | 'list') => void
  setSortField: (field: SortField) => void
  setSortDirection: (dir: SortDirection) => void
  setShowSettings: (show: boolean) => void
  refreshVideos: () => Promise<void>
  refreshTags: () => Promise<void>
  addTag: (name: string, color: string) => Promise<Tag>
  updateTag: (id: string, name: string, color: string) => Promise<void>
  deleteTag: (id: string) => Promise<void>
  refreshCollections: () => Promise<void>
  createCollection: (name: string) => Promise<Collection>
  renameCollection: (id: string, name: string) => Promise<void>
  deleteCollection: (id: string) => Promise<void>
  addToCollection: (id: string, videoIds: string[]) => Promise<void>
  removeFromCollection: (id: string, videoIds: string[]) => Promise<void>
  setCollectionOrder: (id: string, videoIds: string[]) => Promise<void>
  updateVideoTags: (videoId: string, tagIds: string[]) => Promise<void>
  updateVideoClassification: (videoId: string, tagIds: string[], meta: Partial<VideoClassification>) => Promise<void>
  updateVideoMeta: (videoId: string, meta: Partial<VideoMeta>) => Promise<void>
  setVideoCover: (videoId: string, shotIndex: number, shotVersion: number) => Promise<void>
  confirmPersonName: (videoId: string, confirmation: PersonNameConfirmation) => Promise<PersonNameConfirmationResult>
  batchUpdateMeta: (updates: Record<string, Partial<VideoMeta>>) => Promise<void>
  batchUpdateTags: (videoIds: string[], mode: 'add' | 'replace', tagIds: string[]) => Promise<void>
  deleteVideos: (videoIds: string[]) => Promise<string[]>
  moveVideos: (videoIds: string[], targetPath: string) => Promise<Array<{ oldId: string; newId: string; name: string }>>
  saveProgress: (videoId: string, position: number, duration: number) => Promise<void>
  setVideoWatched: (videoId: string, watched: boolean) => Promise<void>
  clearWatchHistory: () => Promise<number>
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
  deleteFaceCluster: (id: string) => Promise<void>
  mergeFaceClusters: (sourceId: string, targetId: string) => Promise<void>
  filteredVideos: VideoFile[]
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
  collections: Collection[]
  collectionCounts: Record<string, number>
  seriesGroups: SeriesGroup[]
  seriesInfoByVideoId: Map<string, SeriesInfo>
  shuffleSeed: number | null
  setShuffleSeed: (seed: number | null) => void
  reshuffle: () => void
  trashItems: TrashItem[]
  refreshTrash: () => Promise<void>
  restoreFromTrash: (videoId: string) => Promise<void>
  discardTrashRecord: (videoId: string) => Promise<void>
  purgeTrashItem: (videoId: string) => Promise<{ purged: number }>
}

const defaultFilters: Filters = {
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
}

// Deterministic Fisher-Yates: the same seed keeps one shuffle stable across
// re-renders, a new seed reshuffles ("shuffle again").
function seededShuffle<T>(list: T[], seed: number): T[] {
  const arr = [...list]
  let s = seed >>> 0 || 1
  const rand = () => {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

function yearOf(timestamp: number): string {
  const year = new Date(timestamp).getFullYear()
  return timestamp && Number.isFinite(year) ? String(year) : 'unknown'
}

// Mirrors the server rule: near the end counts as finished.
function isWatchIncomplete(position: number, duration: number): boolean {
  if (!(duration > 0)) return true
  return position / duration < 0.95 && duration - position > 5
}

// --- Pinyin search ---
// Chinese filenames become searchable by full pinyin ("nihao") and by initials
// ("nh"). Conversion runs once per distinct text and is cached for the session;
// non-Chinese text passes through unchanged, so the extra haystack never hurts.
const pinyinCache = new Map<string, { full: string; initials: string }>()

function getPinyinKeys(text: string): { full: string; initials: string } {
  const cached = pinyinCache.get(text)
  if (cached) return cached
  const options = { toneType: 'none', type: 'array', nonZh: 'consecutive' } as const
  const entry = {
    full: pinyin(text, options).join('').toLowerCase(),
    initials: pinyin(text, { ...options, pattern: 'first' }).join('').toLowerCase(),
  }
  pinyinCache.set(text, entry)
  return entry
}

export function isInProgress(video: VideoFile): boolean {
  const w = video.watch
  return !!w && !w.watched && w.position >= 15 && isWatchIncomplete(w.position, w.duration)
}

const AppContext = createContext<AppContextType | null>(null)

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState>({
    videos: [],
    tags: [],
    collections: [],
    trashItems: [],
    scanPaths: [],
    countries: [],
    scenes: [],
    persons: [],
    faceClusters: [],
    faceProcessedIds: [],
    loading: true,
    filters: { ...defaultFilters },
    sortField: 'default' as SortField,
    sortDirection: 'desc' as SortDirection,
    viewMode: 'grid',
    showSettings: false,
    selectionMode: false,
    selectedVideoIds: [],
    lastScanMigrations: [],
    shuffleSeed: null,
  })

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
  const filtered = useMemo(() => {
    const query = filters.searchQuery.trim().toLowerCase()
    const collectionOrder = filters.collectionId ? collectionIndexes.get(filters.collectionId) : undefined
    return state.videos.filter(v => {
      if (query) {
        const haystack = [
          v.name,
          v.meta.title,
          v.meta.year ? String(v.meta.year) : '',
          ...v.tagIds.map(tid => tagNamesById[tid]),
          v.meta.person, v.meta.country, v.meta.scene, v.meta.device,
        ].filter(Boolean).join('\n').toLowerCase()
        if (!haystack.includes(query)) {
          // Miss on the raw text: try pinyin (full and initials) for the
          // fields users actually type: filename, description and person.
          const nameKeys = getPinyinKeys(v.name)
          const personKeys = v.meta.person ? getPinyinKeys(v.meta.person) : null
          const titleKeys = v.meta.title ? getPinyinKeys(v.meta.title) : null
          const pinyinHit = nameKeys.full.includes(query) || nameKeys.initials.includes(query)
            || (!!personKeys && (personKeys.full.includes(query) || personKeys.initials.includes(query)))
            || (!!titleKeys && (titleKeys.full.includes(query) || titleKeys.initials.includes(query)))
          if (!pinyinHit) return false
        }
      }
      if (filters.selectedTagIds.length > 0) {
        const has = (tid: string) => v.tagIds.includes(tid)
        const matched = filters.tagMatch === 'all'
          ? filters.selectedTagIds.every(has)
          : filters.selectedTagIds.some(has)
        if (!matched) return false
      }
      if (filters.selectedPath && !v.path.startsWith(filters.selectedPath)) return false
      if (filters.year && yearOf(v.lastModified) !== filters.year) return false
      if (filters.resolution && v.meta.resolution !== filters.resolution) return false
      if (filters.orientation && v.meta.orientation !== filters.orientation) return false
      if (filters.rating !== null && v.meta.rating !== filters.rating) return false
      if (filters.duration && v.meta.durationCategory !== filters.duration) return false
      if (filters.country && v.meta.country !== filters.country) return false
      if (filters.scene && v.meta.scene !== filters.scene) return false
      if (filters.person && v.meta.person !== filters.person) return false
      if (filters.faceClusterId) {
        const cluster = state.faceClusters.find(c => c.id === filters.faceClusterId)
        if (!cluster || !cluster.videoIds.includes(v.id)) return false
      }
      if (filters.seriesKey && seriesInfoByVideoId.get(v.id)?.key !== filters.seriesKey) return false
      if (filters.collectionId && !collectionOrder?.has(v.id)) return false
      return true
    })
  }, [state.videos, filters, state.faceClusters, tagNamesById, seriesInfoByVideoId, collectionIndexes])
  const duplicateSelection = useMemo(() => {
    const ids = filtered.map(video => video.id).sort()
    return { ids, key: ids.join('|'), allowed: new Set(ids) }
  }, [filtered])
  const duplicateSelectionRef = useRef(duplicateSelection)
  duplicateSelectionRef.current = duplicateSelection

  const libraryRevision = useRef(0)
  const faceRequestRevision = useRef(0)
  const refreshingLibrary = useRef(false)
  const duplicateRequestRevision = useRef(0)
  const duplicateControlPending = useRef(false)
  const duplicateControlController = useRef<AbortController | null>(null)
  const visibleDuplicateIds = useRef(new Map<string, number>())
  const previewedDuplicateIds = useRef({ key: duplicateSelection.key, ids: new Set<string>() })
  const duplicateQueue = useRef<{
    visibilityChanged: () => void
    refresh: () => void
    reset: () => void
    filterChanged: () => void
    checkAll: () => void
  } | null>(null)
  const [duplicateControlBusy, setDuplicateControlBusy] = useState(false)
  const [duplicateScopeBusy, setDuplicateScopeBusy] = useState(false)
  const [duplicateControlError, setDuplicateControlError] = useState<string | null>(null)
  const [duplicateQueueError, setDuplicateQueueError] = useState<string | null>(null)
  const [duplicateCheckAllBusy, setDuplicateCheckAllBusy] = useState(false)
  const [duplicateCheckAllError, setDuplicateCheckAllError] = useState<string | null>(null)
  const [duplicateResult, setDuplicateResult] = useState<{
    paths: string[]
    data: VideoDuplicatesResult | null
    error: string | null
  } | null>(null)
  const duplicateScan = duplicateResult?.paths === state.scanPaths ? duplicateResult.data : null
  const duplicateError = duplicateResult?.paths === state.scanPaths ? duplicateResult.error : null
  const duplicatesByVideoId = useMemo(() => {
    const result: Record<string, VideoFile[]> = {}
    const videos = new Map(state.videos.map(video => [video.id, video]))
    for (const group of duplicateScan?.groups ?? []) {
      const members = group.map(id => videos.get(id)).filter((video): video is VideoFile => !!video)
      if (members.length > 1) for (const video of members) result[video.id] = members
    }
    return result
  }, [duplicateScan, state.videos])

  const getPreviewedDuplicateIds = useCallback(() => {
    const selection = duplicateSelectionRef.current
    if (previewedDuplicateIds.current.key !== selection.key) {
      previewedDuplicateIds.current = {
        key: selection.key,
        ids: new Set(Array.from(visibleDuplicateIds.current.keys()).filter(id => selection.allowed.has(id))),
      }
    }
    return previewedDuplicateIds.current.ids
  }, [])

  // Stable across store renders: multiple thumbnails may represent the same video.
  const registerVisibleDuplicateVideo = useCallback((videoId: string) => {
    const visible = visibleDuplicateIds.current
    visible.set(videoId, (visible.get(videoId) ?? 0) + 1)
    if (duplicateSelectionRef.current.allowed.has(videoId)) getPreviewedDuplicateIds().add(videoId)
    duplicateQueue.current?.visibilityChanged()
    let registered = true
    return () => {
      if (!registered) return
      registered = false
      const count = visible.get(videoId) ?? 0
      if (count > 1) visible.set(videoId, count - 1)
      else visible.delete(videoId)
      duplicateQueue.current?.visibilityChanged()
    }
  }, [getPreviewedDuplicateIds])

  const checkAllDuplicates = useCallback(() => duplicateQueue.current?.checkAll(), [])

  useEffect(() => () => duplicateControlController.current?.abort(), [])

  useEffect(() => {
    setDuplicateCheckAllBusy(false)
    setDuplicateCheckAllError(null)
    setDuplicateQueueError(null)
    setDuplicateScopeBusy(!!state.scanPaths.length)
    if (!state.scanPaths.length) return
    const paths = state.scanPaths
    const submitted = new Set<string>()
    let snapshot: VideoDuplicatesResult | null = null
    let needsSnapshot = true
    let needsScope = true
    let disposed = false
    let allRequested = false
    let failures = 0
    let retryAt = 0
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let submitTimer: ReturnType<typeof setTimeout> | undefined
    let getController: AbortController | null = null
    // Keep the lock until an aborted request settles as well.
    let post: { controller: AbortController; ids: string[] | null } | null = null

    // Retain preview intent while metadata polling, retries, or pauses delay submission.
    const pendingIds = () => Array.from(getPreviewedDuplicateIds())
      .filter(id => duplicateSelectionRef.current.allowed.has(id) && !submitted.has(id)).slice(0, 100)
    const blocked = () => disposed || refreshingLibrary.current || duplicateControlPending.current

    function scheduleSubmit() {
      if (blocked() || post || submitTimer !== undefined || needsSnapshot || !snapshot?.generation) return
      if (!needsScope && !allRequested && (snapshot.scope === 'all' || !pendingIds().length)) return
      // Do not restart this timer on renders, polling, or additional registrations.
      submitTimer = setTimeout(() => {
        submitTimer = undefined
        void submit()
      }, Math.max(200, retryAt - Date.now()))
    }

    function refresh() {
      if (disposed) return
      needsSnapshot = true
      clearTimeout(pollTimer)
      getController?.abort()
      getController = null
      void poll()
    }

    async function poll() {
      if (disposed) return
      if (blocked()) {
        pollTimer = setTimeout(() => void poll(), 1000)
        return
      }
      const controller = new AbortController()
      getController = controller
      const revision = libraryRevision.current
      const requestRevision = duplicateRequestRevision.current
      const stale = () => disposed || controller.signal.aborted || revision !== libraryRevision.current || requestRevision !== duplicateRequestRevision.current
      let delay = 3000
      try {
        const data = await api.getVideoDuplicates(controller.signal)
        if (stale()) return
        if (snapshot?.generation !== data.generation) {
          needsScope = true
          setDuplicateScopeBusy(true)
          submitted.clear()
          post?.controller.abort()
          if (allRequested || post?.ids === null) {
            allRequested = false
            setDuplicateCheckAllBusy(false)
            setDuplicateCheckAllError('Library updated — click "Check all" again')
          }
        }
        snapshot = data
        needsSnapshot = false
        if (data.scope === 'visible') needsScope = true
        setDuplicateResult({ paths, data, error: null })
        delay = !data.generation || data.running ? 3000 : 30000
        scheduleSubmit()
      } catch (error) {
        if (stale()) return
        setDuplicateResult(previous => ({
          paths,
          data: previous?.paths === paths ? previous.data : null,
          error: (error as Error).message,
        }))
        delay = 30000
      } finally {
        if (!disposed && getController === controller) {
          getController = null
          pollTimer = setTimeout(() => void poll(), delay)
        }
      }
    }

    async function submit() {
      if (blocked() || post || needsSnapshot || !snapshot?.generation) return
      if (allRequested && snapshot.paused) {
        allRequested = false
        setDuplicateCheckAllBusy(false)
        setDuplicateCheckAllError('Check is paused — resume it before checking all')
      }
      const kind = needsScope ? 'scope' : allRequested ? 'all' : 'visible'
      const checkingAll = kind === 'all'
      const selection = duplicateSelectionRef.current
      const ids = kind === 'scope' ? selection.ids : checkingAll ? null : pendingIds()
      if (kind === 'visible' && (snapshot.scope === 'all' || !ids?.length)) return
      if (checkingAll) allRequested = false
      const generation = snapshot.generation
      const revision = libraryRevision.current
      const controller = new AbortController()
      const request = { controller, ids }
      post = request
      const requestRevision = ++duplicateRequestRevision.current
      getController?.abort()
      getController = null
      clearTimeout(pollTimer)
      const stale = () => disposed || controller.signal.aborted || revision !== libraryRevision.current
        || requestRevision !== duplicateRequestRevision.current || snapshot?.generation !== generation
        || selection.key !== duplicateSelectionRef.current.key
      try {
        const result = kind === 'scope'
          ? await api.setVideoDuplicatesScope({ generation, videoIds: selection.ids }, controller.signal)
          : await api.checkVideoDuplicates(ids === null ? { generation, all: true } : { generation, videoIds: ids }, controller.signal)
        if (stale()) return
        if (kind === 'visible' && result.generation !== generation) throw new ApiError('Library snapshot went stale', 409)
        if (kind === 'scope') {
          needsScope = false
          setDuplicateScopeBusy(false)
          const changedScope = result.generation !== generation
          if (changedScope) submitted.clear()
          snapshot = {
            ...snapshot, generation: result.generation, scope: 'filtered',
            ...(changedScope ? { groups: [], processed: 0, total: 0, failed: 0, running: false } : {}),
          }
          setDuplicateResult({ paths, data: snapshot, error: null })
        } else if (checkingAll) {
          snapshot = { ...snapshot, generation: result.generation, scope: 'all' }
          setDuplicateCheckAllError(null)
        } else {
          ids!.forEach(id => submitted.add(id))
        }
        failures = 0
        retryAt = 0
        setDuplicateQueueError(null)
      } catch (error) {
        if (stale()) return
        failures += 1
        retryAt = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5))
        const conflict = error instanceof ApiError && error.status === 409
        if (conflict) {
          needsSnapshot = true
          submitted.clear()
        }
        if (checkingAll) {
          setDuplicateCheckAllError(conflict
            ? 'Library updated — click "Check all" again'
            : `Check-all submit failed, retrying: ${(error as Error).message}`)
        } else {
          setDuplicateQueueError(conflict
            ? 'Library snapshot went stale — refreshing and retrying the current scope'
            : `${kind === 'scope' ? 'Scope update' : 'On-demand submit'} failed, retrying: ${(error as Error).message}`)
        }
      } finally {
        if (post === request) post = null
        if (!disposed && revision === libraryRevision.current) {
          if (checkingAll) setDuplicateCheckAllBusy(allRequested)
          // Reconcile accepted-but-aborted POSTs without allowing older GETs to overwrite results.
          ++duplicateRequestRevision.current
          refresh()
        } else {
          // A failed library refresh can keep this effect alive with a new revision.
          scheduleSubmit()
        }
      }
    }

    const actions = {
      visibilityChanged() {
        if (!needsScope && !allRequested && !pendingIds().length) {
          clearTimeout(submitTimer)
          submitTimer = undefined
        }
        scheduleSubmit()
      },
      refresh,
      filterChanged() {
        getPreviewedDuplicateIds()
        needsScope = true
        setDuplicateScopeBusy(true)
        submitted.clear()
        allRequested = false
        post?.controller.abort()
        clearTimeout(submitTimer)
        submitTimer = undefined
        setDuplicateCheckAllBusy(false)
        setDuplicateCheckAllError(null)
        ++duplicateRequestRevision.current
        refresh()
      },
      reset() {
        needsSnapshot = true
        needsScope = true
        setDuplicateScopeBusy(true)
        snapshot = null
        submitted.clear()
        allRequested = false
        failures = 0
        retryAt = 0
        post?.controller.abort()
        getController?.abort()
        getController = null
        clearTimeout(pollTimer)
        clearTimeout(submitTimer)
        submitTimer = undefined
        setDuplicateCheckAllBusy(false)
        setDuplicateCheckAllError(null)
        setDuplicateQueueError(null)
      },
      checkAll() {
        if (blocked() || !snapshot?.generation || allRequested || post?.ids === null) return
        if (!needsSnapshot && snapshot.paused) {
          setDuplicateCheckAllError('Check is paused — resume it before checking all')
          return
        }
        allRequested = true
        setDuplicateCheckAllBusy(true)
        setDuplicateCheckAllError(null)
        scheduleSubmit()
      },
    }
    duplicateQueue.current = actions
    void poll()
    return () => {
      disposed = true
      getController?.abort()
      post?.controller.abort()
      clearTimeout(pollTimer)
      clearTimeout(submitTimer)
      if (duplicateQueue.current === actions) duplicateQueue.current = null
    }
  }, [state.scanPaths, getPreviewedDuplicateIds])

  useEffect(() => {
    duplicateQueue.current?.filterChanged()
  }, [duplicateSelection.key])

  const setDuplicateScanPaused = useCallback(async (paused: boolean) => {
    if (refreshingLibrary.current || duplicateControlPending.current || !duplicateScan?.generation) return
    const selection = duplicateSelectionRef.current
    if (!paused && (duplicateScopeBusy || !selection.ids.length)) return
    const revision = libraryRevision.current
    const paths = state.scanPaths
    const controller = new AbortController()
    duplicateControlController.current = controller
    // Invalidate older GETs and hold the POST lock even if the library refreshes.
    ++duplicateRequestRevision.current
    duplicateControlPending.current = true
    setDuplicateControlBusy(true)
    setDuplicateControlError(null)
    if (!paused) duplicateQueue.current?.reset()
    try {
      const result: { paused: boolean; generation?: string } = paused
        ? await api.setVideoDuplicatesPaused(true, controller.signal)
        : await api.setVideoDuplicatesScope({ generation: duplicateScan.generation, videoIds: selection.ids, resume: true }, controller.signal)
      if (controller.signal.aborted || revision !== libraryRevision.current) return
      setDuplicateResult(previous => {
        if (previous?.paths !== paths || !previous.data) return previous
        const generation = result.generation ?? previous.data.generation
        const changedScope = generation !== previous.data.generation
        const data = changedScope
          ? { ...previous.data, generation, groups: [], processed: 0, total: 0, failed: 0 }
          : previous.data
        return {
          paths,
          data: {
            ...data,
            scope: paused ? data.scope : 'filtered',
            paused: result.paused,
            running: !result.paused && data.processed < data.total,
          },
          error: null,
        }
      })
    } catch (error) {
      if (!controller.signal.aborted && revision === libraryRevision.current) {
        setDuplicateControlError(`${paused ? 'Pause' : 'Resume'} failed, retrying: ${(error as Error).message}`)
      }
    } finally {
      duplicateControlPending.current = false
      duplicateControlController.current = null
      if (!controller.signal.aborted) {
        setDuplicateControlBusy(false)
        // Reconcile immediately, including when a refresh invalidated the POST result.
        duplicateQueue.current?.refresh()
      }
    }
  }, [duplicateScan, duplicateScopeBusy, state.scanPaths])

  const refreshVideos = useCallback(async () => {
    const revision = ++libraryRevision.current
    ++faceRequestRevision.current
    refreshingLibrary.current = true
    duplicateQueue.current?.reset()
    setDuplicateResult(null)
    setDuplicateControlError(null)
    try {
      const [result, scanPaths, faces] = await Promise.all([api.getVideos(), api.getScanPaths(), api.getFaces()])
      if (revision !== libraryRevision.current) return
      setState(s => ({
        ...s,
        videos: result.videos,
        scanPaths,
        faceClusters: faces.clusters,
        faceProcessedIds: faces.processedVideoIds,
        // Exposed so the UI can notify about moved/renamed files; set on every scan.
        lastScanMigrations: result.migrations ?? [],
        filters: {
          ...s.filters,
          selectedPath: scanPaths.includes(s.filters.selectedPath ?? '') ? s.filters.selectedPath : null,
          faceClusterId: faces.clusters.some(c => c.id === s.filters.faceClusterId) ? s.filters.faceClusterId : null,
        },
      }))
    } catch (err) { console.error('Failed to load videos:', err) }
    finally {
      if (revision === libraryRevision.current) {
        refreshingLibrary.current = false
        // Restart even on failure, when scanPaths retains its previous identity.
        duplicateQueue.current?.refresh()
      }
    }
  }, [])

  const refreshTags = useCallback(async () => {
    try {
      const tags = await api.getTags()
      setState(s => ({ ...s, tags }))
    } catch (err) { console.error('Failed to load tags:', err) }
  }, [])

  const refreshCountries = useCallback(async () => {
    try { const c = await api.getCountries(); setState(s => ({ ...s, countries: c })) }
    catch (err) { console.error('Failed to load countries:', err) }
  }, [])

  const refreshScenes = useCallback(async () => {
    try { const sc = await api.getScenes(); setState(s => ({ ...s, scenes: sc })) }
    catch (err) { console.error('Failed to load scenes:', err) }
  }, [])

  const refreshPersons = useCallback(async () => {
    try { const p = await api.getPersons(); setState(s => ({ ...s, persons: p })) }
    catch (err) { console.error('Failed to load persons:', err) }
  }, [])

  const refreshCollections = useCallback(async () => {
    try { const collections = await api.getCollections(); setState(s => ({ ...s, collections })) }
    catch (err) { console.error('Failed to load collections:', err) }
  }, [])

  const refreshTrash = useCallback(async () => {
    try {
      const { items } = await api.getTrash()
      setState(s => ({ ...s, trashItems: items }))
    } catch (err) { console.error('Failed to load trash:', err) }
  }, [])

  const restoreFromTrash = useCallback(async (videoId: string) => {
    await api.restoreFromTrash(videoId)
    setState(s => ({ ...s, trashItems: s.trashItems.filter(item => item.videoId !== videoId) }))
    // The restored file may carry back its old id; reload the library.
    await refreshVideos()
  }, [refreshVideos])

  const discardTrashRecord = useCallback(async (videoId: string) => {
    await api.discardTrashRecord(videoId)
    setState(s => ({ ...s, trashItems: s.trashItems.filter(item => item.videoId !== videoId) }))
  }, [])

  const purgeTrashItem = useCallback(async (videoId: string) => {
    const result = await api.purgeTrashItem(videoId)
    setState(s => ({ ...s, trashItems: s.trashItems.filter(item => item.videoId !== videoId) }))
    return result
  }, [])

  const createCollection = useCallback(async (name: string) => {
    const collection = await api.createCollection(name)
    setState(s => ({ ...s, collections: [...s.collections, collection] }))
    return collection
  }, [])

  const renameCollection = useCallback(async (id: string, name: string) => {
    const collection = await api.renameCollection(id, name)
    setState(s => ({ ...s, collections: s.collections.map(c => c.id === id ? collection : c) }))
  }, [])

  const deleteCollection = useCallback(async (id: string) => {
    await api.deleteCollection(id)
    setState(s => ({
      ...s,
      collections: s.collections.filter(c => c.id !== id),
      // A removed collection must not keep filtering the grid to nothing.
      filters: s.filters.collectionId === id ? { ...s.filters, collectionId: null } : s.filters,
    }))
  }, [])

  const replaceCollection = useCallback((collection: Collection) => {
    setState(s => ({ ...s, collections: s.collections.map(c => c.id === collection.id ? collection : c) }))
  }, [])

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
      setState(s => ({
        ...s,
        faceClusters: result.clusters,
        faceProcessedIds: result.processedVideoIds,
        filters: {
          ...s.filters,
          faceClusterId: result.clusters.some(c => c.id === s.filters.faceClusterId) ? s.filters.faceClusterId : null,
        },
      }))
    } catch (err) { console.error('Failed to load faces:', err) }
  }, [])

  useEffect(() => {
    async function init() {
      setState(s => ({ ...s, loading: true }))
      await Promise.all([refreshVideos(), refreshTags(), refreshCollections(), refreshTrash(), refreshCountries(), refreshScenes(), refreshPersons()])
      setState(s => ({ ...s, loading: false }))
    }
    init()
  }, [refreshVideos, refreshTags, refreshCollections, refreshTrash, refreshCountries, refreshScenes, refreshPersons])

  // Follow server-side library changes (folder watching, deletes, moves): poll
  // a cheap version counter and refresh only when it moved. The first poll
  // establishes the baseline instead of refreshing.
  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let baseline: number | null = null
    const tick = async () => {
      try {
        const { version } = await api.getLibraryVersion()
        if (disposed) return
        if (baseline !== null && version !== baseline && !refreshingLibrary.current && !document.hidden) {
          baseline = version
          await refreshVideos()
          if (disposed) return
        } else {
          baseline = version
        }
      } catch { /* server briefly unreachable; retry on the next tick */ }
      if (!disposed) timer = setTimeout(() => { void tick() }, 5000)
    }
    void tick()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [refreshVideos])

  const setFilter = useCallback(<K extends keyof Filters>(key: K, value: Filters[K]) => {
    setState(s => ({ ...s, filters: { ...s.filters, [key]: value } }))
  }, [])

  const clearFilters = useCallback(() => {
    setState(s => ({ ...s, filters: { ...defaultFilters } }))
  }, [])

  const setViewMode = useCallback((mode: 'grid' | 'list') => { setState(s => ({ ...s, viewMode: mode })) }, [])
  const setSortField = useCallback((field: SortField) => { setState(s => ({ ...s, sortField: field })) }, [])
  const setSortDirection = useCallback((dir: SortDirection) => { setState(s => ({ ...s, sortDirection: dir })) }, [])
  const setShowSettings = useCallback((show: boolean) => { setState(s => ({ ...s, showSettings: show })) }, [])

  const addTag = useCallback(async (name: string, color: string) => {
    const tag = await api.createTag(name, color)
    setState(s => ({ ...s, tags: [...s.tags, tag] }))
    return tag
  }, [])
  const updateTag = useCallback(async (id: string, name: string, color: string) => {
    const tag = await api.updateTag(id, name, color)
    setState(s => ({ ...s, tags: s.tags.map(t => t.id === id ? tag : t) }))
  }, [])
  const deleteTag = useCallback(async (id: string) => { await api.deleteTag(id); await refreshTags(); await refreshVideos() }, [refreshTags, refreshVideos])

  const updateVideoTags = useCallback(async (videoId: string, tagIds: string[]) => {
    await api.updateVideoTags(videoId, tagIds)
    setState(s => ({ ...s, videos: s.videos.map(v => v.id === videoId ? { ...v, tagIds } : v) }))
  }, [])

  const updateVideoClassification = useCallback(async (videoId: string, tagIds: string[], meta: Partial<VideoClassification>) => {
    const updated = await api.updateVideoClassification(videoId, tagIds, meta)
    setState(s => ({ ...s, videos: s.videos.map(v => v.id === videoId ? { ...v, tagIds: updated.tagIds, meta: updated.meta } : v) }))
  }, [])

  const updateVideoMeta = useCallback(async (videoId: string, meta: Partial<VideoMeta>) => {
    const updated = await api.updateVideoMeta(videoId, meta)
    setState(s => ({ ...s, videos: s.videos.map(v => v.id === videoId ? { ...v, meta: updated } : v) }))
  }, [])

  const setVideoCover = useCallback(async (videoId: string, shotIndex: number, shotVersion: number) => {
    const cover = await api.setVideoCover(videoId, shotIndex, shotVersion)
    setState(s => ({ ...s, videos: s.videos.map(v => v.id === videoId ? { ...v, meta: { ...v.meta, cover } } : v) }))
  }, [])

  const confirmPersonName = useCallback(async (videoId: string, confirmation: PersonNameConfirmation) => {
    const revision = libraryRevision.current
    const result = await api.confirmPersonName(videoId, confirmation)
    if (revision === libraryRevision.current) {
      ++faceRequestRevision.current
      setState(s => ({
        ...s,
        persons: result.persons,
        videos: s.videos.map(v => v.id === videoId ? { ...v, meta: { ...v.meta, person: result.person } } : v),
        faceClusters: s.faceClusters.map(c => c.id === result.cluster?.id ? { ...c, name: result.cluster.name } : c),
      }))
    }
    return result
  }, [])

  const batchUpdateMeta = useCallback(async (updates: Record<string, Partial<VideoMeta>>) => {
    await api.batchUpdateMeta(updates)
    setState(s => ({
      ...s,
      videos: s.videos.map(v => { const u = updates[v.id]; return u ? { ...v, meta: { ...v.meta, ...u } } : v }),
    }))
  }, [])

  const batchUpdateTags = useCallback(async (videoIds: string[], mode: 'add' | 'replace', tagIds: string[]) => {
    const result = await api.batchUpdateTags(videoIds, mode, tagIds)
    setState(s => ({
      ...s,
      videos: s.videos.map(v => { const t = result.updated[v.id]; return t ? { ...v, tagIds: t } : v }),
    }))
  }, [])

  // The server moves files into the recycle bin; whatever vanished is gone from
  // the library together with its metadata, faces and thumbnail caches.
  const deleteVideos = useCallback(async (videoIds: string[]) => {
    const { deleted } = await api.deleteVideos(videoIds)
    if (deleted.length > 0) {
      const removed = new Set(deleted)
      setState(s => ({ ...s, videos: s.videos.filter(v => !removed.has(v.id)) }))
      await refreshFaces()
      await refreshTrash()
    }
    return deleted
  }, [refreshFaces, refreshTrash])

  const moveVideos = useCallback(async (videoIds: string[], targetPath: string) => {
    const { moved } = await api.moveVideos(videoIds, targetPath)
    if (moved.length > 0) {
      const byOldId = new Map(moved.map(m => [m.oldId, m]))
      setState(s => ({
        ...s,
        videos: s.videos.flatMap(v => {
          const target = byOldId.get(v.id)
          return target ? [{ ...v, id: target.newId, path: target.path }] : [v]
        }),
      }))
      await refreshFaces()
    }
    return moved
  }, [refreshFaces])

  const setSelectionMode = useCallback((on: boolean) => {
    setState(s => ({ ...s, selectionMode: on, selectedVideoIds: on ? s.selectedVideoIds : [] }))
  }, [])

  const setSelectedVideoIds = useCallback((ids: string[]) => {
    setState(s => ({ ...s, selectedVideoIds: ids }))
  }, [])

  const applyWatchState = useCallback((videoId: string, watch: WatchState | null) => {
    setState(s => ({ ...s, videos: s.videos.map(v => v.id === videoId ? { ...v, watch } : v) }))
  }, [])

  const saveProgress = useCallback(async (videoId: string, position: number, duration: number) => {
    const watch = await api.saveProgress(videoId, position, duration)
    applyWatchState(videoId, watch)
  }, [applyWatchState])

  const setVideoWatched = useCallback(async (videoId: string, watched: boolean) => {
    const watch = await api.setVideoWatched(videoId, watched)
    applyWatchState(videoId, watch)
  }, [applyWatchState])

  const clearWatchHistory = useCallback(async () => {
    const { cleared } = await api.clearWatchHistory()
    setState(s => ({ ...s, videos: s.videos.map(v => ({ ...v, watch: null })) }))
    return cleared
  }, [])

  const reloadFolders = useCallback(async (scanPaths: string[]) => {
    setState(s => ({
      ...s,
      scanPaths,
      videos: [],
      faceClusters: [],
      faceProcessedIds: [],
      filters: { ...s.filters, selectedPath: null, faceClusterId: null },
      loading: true,
    }))
    await refreshVideos()
    setState(s => ({ ...s, loading: false }))
  }, [refreshVideos])

  const addScanPath = useCallback(async (p: string) => { await reloadFolders(await api.addScanPath(p)) }, [reloadFolders])
  const removeScanPath = useCallback(async (p: string) => { await reloadFolders(await api.removeScanPath(p)) }, [reloadFolders])
  const updateCountries = useCallback(async (list: string[]) => { await api.updateCountries(list); setState(s => ({ ...s, countries: list })) }, [])
  const updateScenes = useCallback(async (list: string[]) => { await api.updateScenes(list); setState(s => ({ ...s, scenes: list })) }, [])
  const updatePersons = useCallback(async (list: string[]) => { await api.updatePersons(list); setState(s => ({ ...s, persons: list })) }, [])

  const renameFaceCluster = useCallback(async (id: string, name: string) => { await api.renameFaceCluster(id, name); await refreshFaces() }, [refreshFaces])
  const deleteFaceCluster = useCallback(async (id: string) => { await api.deleteFaceCluster(id); await refreshFaces() }, [refreshFaces])
  const mergeFaceClusters = useCallback(async (sourceId: string, targetId: string) => { await api.mergeFaceClusters(sourceId, targetId); await refreshFaces() }, [refreshFaces])

  const yearDuplicateCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const video of filtered) {
      if (!duplicatesByVideoId[video.id]) continue
      const year = yearOf(video.lastModified)
      counts[year] = (counts[year] || 0) + 1
    }
    return counts
  }, [filtered, duplicatesByVideoId])

  // Result-only filtering must not change the scan scope and invalidate its own results.
  const duplicateViewed = filters.duplicateYear === null ? filtered : filtered.filter(video =>
    yearOf(video.lastModified) === filters.duplicateYear && !!duplicatesByVideoId[video.id])
  // Watch views are recency-based; the user's sort field does not apply inside them.
  const displayed = filters.watchFilter === null ? duplicateViewed : duplicateViewed
    .filter(video => filters.watchFilter === 'continue' ? isInProgress(video) : !!video.watch)
    .sort((a, b) => (b.watch?.lastPlayedAt ?? 0) - (a.watch?.lastPlayedAt ?? 0))
  const { sortField, sortDirection } = state
  let ordered = filters.watchFilter !== null ? displayed : sortField === 'default' ? displayed : [...displayed].sort((a, b) => {
    let cmp = 0
    switch (sortField) {
      case 'duration': cmp = (a.meta.duration || 0) - (b.meta.duration || 0); break
      case 'size': cmp = a.size - b.size; break
      case 'date': cmp = a.lastModified - b.lastModified; break
      case 'rating': cmp = a.meta.rating - b.meta.rating; break
    }
    return sortDirection === 'asc' ? cmp : -cmp
  })
  // Collection and series views follow their own stored / episode order until
  // the user picks an explicit sort field.
  if (filters.watchFilter === null && sortField === 'default') {
    if (filters.collectionId) {
      const order = collectionIndexes.get(filters.collectionId)
      if (order) {
        ordered = [...ordered].sort((a, b) =>
          (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER))
      }
    } else if (filters.seriesKey) {
      ordered = [...ordered].sort((a, b) => {
        const sa = seriesInfoByVideoId.get(a.id)
        const sb = seriesInfoByVideoId.get(b.id)
        return (sa?.season ?? 0) - (sb?.season ?? 0)
          || (sa?.episode ?? 0) - (sb?.episode ?? 0)
          || a.name.localeCompare(b.name)
      })
    }
  }
  const filteredVideos = state.shuffleSeed === null ? ordered : seededShuffle(ordered, state.shuffleSeed)

  const resolutionCounts: Record<string, number> = {}
  const orientationCounts: Record<string, number> = {}
  const ratingCounts: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  const durationCounts: Record<string, number> = {}
  const countryCounts: Record<string, number> = {}
  const sceneCounts: Record<string, number> = {}
  const personCounts: Record<string, number> = {}
  const tagCounts: Record<string, number> = {}
  const pathCounts: Record<string, number> = {}
  const yearCounts: Record<string, number> = {}

  for (const v of state.videos) {
    const year = yearOf(v.lastModified)
    yearCounts[year] = (yearCounts[year] || 0) + 1
    if (v.meta.resolution) resolutionCounts[v.meta.resolution] = (resolutionCounts[v.meta.resolution] || 0) + 1
    if (v.meta.orientation) orientationCounts[v.meta.orientation] = (orientationCounts[v.meta.orientation] || 0) + 1
    ratingCounts[v.meta.rating] = (ratingCounts[v.meta.rating] || 0) + 1
    if (v.meta.durationCategory) durationCounts[v.meta.durationCategory] = (durationCounts[v.meta.durationCategory] || 0) + 1
    if (v.meta.country) countryCounts[v.meta.country] = (countryCounts[v.meta.country] || 0) + 1
    if (v.meta.scene) sceneCounts[v.meta.scene] = (sceneCounts[v.meta.scene] || 0) + 1
    if (v.meta.person) personCounts[v.meta.person] = (personCounts[v.meta.person] || 0) + 1
    for (const tid of v.tagIds) tagCounts[tid] = (tagCounts[tid] || 0) + 1
    for (const sp of state.scanPaths) {
      if (v.path.startsWith(sp)) { pathCounts[sp] = (pathCounts[sp] || 0) + 1; break }
    }
  }

  const continueCount = state.videos.filter(isInProgress).length
  const recentCount = state.videos.filter(v => v.watch !== null).length

  const collectionCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    const libraryIds = new Set(state.videos.map(v => v.id))
    for (const collection of state.collections) {
      counts[collection.id] = collection.items.reduce((sum, item) => sum + (libraryIds.has(item.videoId) ? 1 : 0), 0)
    }
    return counts
  }, [state.collections, state.videos])

  const setShuffleSeed = useCallback((seed: number | null) => setState(s => ({ ...s, shuffleSeed: seed })), [])
  const reshuffle = useCallback(() => setState(s => ({ ...s, shuffleSeed: Date.now() })), [])

  return (
    <AppContext.Provider value={{
      ...state, duplicatesByVideoId, duplicateScan, duplicateError,
      duplicateControlBusy, duplicateScopeBusy, duplicateControlError, setDuplicateScanPaused,
      duplicateQueueError, duplicateCheckAllBusy, duplicateCheckAllError,
      registerVisibleDuplicateVideo, checkAllDuplicates,
      setFilter, clearFilters, setViewMode, setSortField, setSortDirection, setShowSettings,
      refreshVideos, refreshTags, addTag, updateTag, deleteTag,
      refreshCollections, createCollection, renameCollection, deleteCollection,
      addToCollection, removeFromCollection, setCollectionOrder,
      updateVideoTags, updateVideoClassification, updateVideoMeta, setVideoCover, confirmPersonName, batchUpdateMeta,
      batchUpdateTags, deleteVideos, moveVideos, setSelectionMode, setSelectedVideoIds,
      saveProgress, setVideoWatched, clearWatchHistory, continueCount, recentCount,
      addScanPath, removeScanPath, updateCountries, updateScenes, updatePersons,
      refreshCountries, refreshScenes, refreshPersons,
      refreshFaces, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
      filteredVideos, resolutionCounts, orientationCounts, ratingCounts,
      durationCounts, countryCounts, sceneCounts, personCounts, tagCounts, pathCounts, yearCounts,
      yearDuplicateCounts, duplicateScopeCount: filtered.length,
      collections: state.collections, collectionCounts, seriesGroups: seriesIndex.groups, seriesInfoByVideoId,
      shuffleSeed: state.shuffleSeed, setShuffleSeed, reshuffle,
      trashItems: state.trashItems, refreshTrash, restoreFromTrash, discardTrashRecord, purgeTrashItem,
    }}>
      {children}
    </AppContext.Provider>
  )
}

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used within AppProvider')
  return ctx
}
