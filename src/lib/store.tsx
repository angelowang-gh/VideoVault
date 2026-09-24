import React, { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { api } from './api'
import type { VideoFile, Tag, VideoMeta, Resolution, Orientation, Rating, DurationCategory, SortField, SortDirection, FaceClusterInfo, PersonNameConfirmation, PersonNameConfirmationResult, VideoDuplicatesResult } from './types'

export interface Filters {
  searchQuery: string
  selectedTagIds: string[]
  selectedPath: string | null
  year: string | null
  resolution: Resolution | null
  orientation: Orientation | null
  rating: Rating | null
  duration: DurationCategory | null
  country: string | null
  scene: string | null
  person: string | null
  faceClusterId: string | null
}

interface AppState {
  videos: VideoFile[]
  tags: Tag[]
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
}

interface AppContextType extends AppState {
  duplicatesByVideoId: Record<string, VideoFile[]>
  duplicateScan: VideoDuplicatesResult | null
  duplicateError: string | null
  duplicateControlBusy: boolean
  duplicateControlError: string | null
  setDuplicateScanPaused: (paused: boolean) => Promise<void>
  setFilter: <K extends keyof Filters>(key: K, value: Filters[K]) => void
  clearFilters: () => void
  setViewMode: (mode: 'grid' | 'list') => void
  setSortField: (field: SortField) => void
  setSortDirection: (dir: SortDirection) => void
  setShowSettings: (show: boolean) => void
  refreshVideos: () => Promise<void>
  refreshTags: () => Promise<void>
  addTag: (name: string, color: string) => Promise<void>
  updateTag: (id: string, name: string, color: string) => Promise<void>
  deleteTag: (id: string) => Promise<void>
  updateVideoTags: (videoId: string, tagIds: string[]) => Promise<void>
  updateVideoMeta: (videoId: string, meta: Partial<VideoMeta>) => Promise<void>
  setVideoCover: (videoId: string, shotIndex: number, shotVersion: number) => Promise<void>
  confirmPersonName: (videoId: string, confirmation: PersonNameConfirmation) => Promise<PersonNameConfirmationResult>
  batchUpdateMeta: (updates: Record<string, Partial<VideoMeta>>) => Promise<void>
  addScanPath: (path: string) => Promise<void>
  removeScanPath: (path: string) => Promise<void>
  updateCountries: (list: string[]) => Promise<void>
  updateScenes: (list: string[]) => Promise<void>
  updatePersons: (list: string[]) => Promise<void>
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
  pathCounts: Record<string, number>
  yearCounts: Record<string, number>
}

const defaultFilters: Filters = {
  searchQuery: '',
  selectedTagIds: [],
  selectedPath: null,
  year: null,
  resolution: null,
  orientation: null,
  rating: null,
  duration: null,
  country: null,
  scene: null,
  person: null,
  faceClusterId: null,
}

function yearOf(timestamp: number): string {
  const year = new Date(timestamp).getFullYear()
  return timestamp && Number.isFinite(year) ? String(year) : 'unknown'
}

const AppContext = createContext<AppContextType | null>(null)

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState>({
    videos: [],
    tags: [],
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
  })

  const libraryRevision = useRef(0)
  const faceRequestRevision = useRef(0)
  const refreshingLibrary = useRef(false)
  const duplicateRequestRevision = useRef(0)
  const duplicateControlPending = useRef(false)
  const [duplicateControlBusy, setDuplicateControlBusy] = useState(false)
  const [duplicateControlError, setDuplicateControlError] = useState<string | null>(null)
  const [duplicatePollRevision, setDuplicatePollRevision] = useState(0)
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

  useEffect(() => {
    if (!state.scanPaths.length) return
    const paths = state.scanPaths
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const revision = libraryRevision.current
      const requestRevision = duplicateRequestRevision.current
      let delay = 3000
      try {
        if (refreshingLibrary.current || duplicateControlPending.current) return
        const data = await api.getVideoDuplicates(controller.signal)
        if (controller.signal.aborted || revision !== libraryRevision.current || requestRevision !== duplicateRequestRevision.current) return
        setDuplicateResult({ paths, data, error: null })
        delay = data.running ? 3000 : 30000
      } catch (error) {
        if (controller.signal.aborted || revision !== libraryRevision.current || requestRevision !== duplicateRequestRevision.current) return
        setDuplicateResult(previous => ({
          paths,
          data: previous?.paths === paths ? previous.data : null,
          error: (error as Error).message,
        }))
        delay = 30000
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, delay)
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [state.scanPaths, duplicatePollRevision])

  const setDuplicateScanPaused = useCallback(async (paused: boolean) => {
    if (refreshingLibrary.current || duplicateControlPending.current || !duplicateScan) return
    const revision = libraryRevision.current
    const paths = state.scanPaths
    // Invalidate older GETs and hold the POST lock even if the library refreshes.
    ++duplicateRequestRevision.current
    duplicateControlPending.current = true
    setDuplicateControlBusy(true)
    setDuplicateControlError(null)
    try {
      const result = await api.setVideoDuplicatesPaused(paused)
      if (revision !== libraryRevision.current) return
      setDuplicateResult(previous => previous?.paths === paths && previous.data ? {
        ...previous,
        data: {
          ...previous.data,
          paused: result.paused,
          running: !result.paused && previous.data.processed < previous.data.total,
        },
        error: null,
      } : previous)
    } catch (error) {
      if (revision === libraryRevision.current) {
        setDuplicateControlError(`${paused ? '暂停' : '继续'}检查失败，请重试：${(error as Error).message}`)
      }
    } finally {
      duplicateControlPending.current = false
      setDuplicateControlBusy(false)
      // Reconcile immediately, including when a refresh invalidated the POST result.
      setDuplicatePollRevision(value => value + 1)
    }
  }, [duplicateScan, state.scanPaths])

  const refreshVideos = useCallback(async () => {
    const revision = ++libraryRevision.current
    ++faceRequestRevision.current
    refreshingLibrary.current = true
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
        filters: {
          ...s.filters,
          selectedPath: scanPaths.includes(s.filters.selectedPath ?? '') ? s.filters.selectedPath : null,
          faceClusterId: faces.clusters.some(c => c.id === s.filters.faceClusterId) ? s.filters.faceClusterId : null,
        },
      }))
    } catch (err) { console.error('Failed to load videos:', err) }
    finally { if (revision === libraryRevision.current) refreshingLibrary.current = false }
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
      await Promise.all([refreshVideos(), refreshTags(), refreshCountries(), refreshScenes(), refreshPersons()])
      setState(s => ({ ...s, loading: false }))
    }
    init()
  }, [refreshVideos, refreshTags, refreshCountries, refreshScenes, refreshPersons])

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

  const addTag = useCallback(async (name: string, color: string) => { await api.createTag(name, color); await refreshTags() }, [refreshTags])
  const updateTag = useCallback(async (id: string, name: string, color: string) => { await api.updateTag(id, name, color); await refreshTags() }, [refreshTags])
  const deleteTag = useCallback(async (id: string) => { await api.deleteTag(id); await refreshTags(); await refreshVideos() }, [refreshTags, refreshVideos])

  const updateVideoTags = useCallback(async (videoId: string, tagIds: string[]) => {
    await api.updateVideoTags(videoId, tagIds)
    setState(s => ({ ...s, videos: s.videos.map(v => v.id === videoId ? { ...v, tagIds } : v) }))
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

  const { filters } = state
  const filtered = state.videos.filter(v => {
    if (filters.searchQuery && !v.name.toLowerCase().includes(filters.searchQuery.toLowerCase())) return false
    if (filters.selectedTagIds.length > 0 && !filters.selectedTagIds.some(tid => v.tagIds.includes(tid))) return false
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
    return true
  })

  const { sortField, sortDirection } = state
  const filteredVideos = sortField === 'default' ? filtered : [...filtered].sort((a, b) => {
    let cmp = 0
    switch (sortField) {
      case 'duration': cmp = (a.meta.duration || 0) - (b.meta.duration || 0); break
      case 'size': cmp = a.size - b.size; break
      case 'date': cmp = a.lastModified - b.lastModified; break
      case 'rating': cmp = a.meta.rating - b.meta.rating; break
    }
    return sortDirection === 'asc' ? cmp : -cmp
  })

  const resolutionCounts: Record<string, number> = {}
  const orientationCounts: Record<string, number> = {}
  const ratingCounts: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  const durationCounts: Record<string, number> = {}
  const countryCounts: Record<string, number> = {}
  const sceneCounts: Record<string, number> = {}
  const personCounts: Record<string, number> = {}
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
    for (const sp of state.scanPaths) {
      if (v.path.startsWith(sp)) { pathCounts[sp] = (pathCounts[sp] || 0) + 1; break }
    }
  }

  return (
    <AppContext.Provider value={{
      ...state, duplicatesByVideoId, duplicateScan, duplicateError,
      duplicateControlBusy, duplicateControlError, setDuplicateScanPaused,
      setFilter, clearFilters, setViewMode, setSortField, setSortDirection, setShowSettings,
      refreshVideos, refreshTags, addTag, updateTag, deleteTag,
      updateVideoTags, updateVideoMeta, setVideoCover, confirmPersonName, batchUpdateMeta,
      addScanPath, removeScanPath, updateCountries, updateScenes, updatePersons,
      refreshFaces, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
      filteredVideos, resolutionCounts, orientationCounts, ratingCounts,
      durationCounts, countryCounts, sceneCounts, personCounts, pathCounts, yearCounts,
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
