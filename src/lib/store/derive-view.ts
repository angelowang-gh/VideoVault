import type { Filters } from './types'
import { yearOf, isInProgress } from './utils'
import { getPinyinKeys } from '../pinyin'
import { parseSearchQuery, ratingMatches } from '../search-query'
import type { Collection, LibraryCounts, SortField, SortDirection, VideoFile } from '../types'

// Mirrors the grid's month grouping and the server's aggregate key format, so
// a month header can be labelled with a library-wide count.
function monthKeyOf(timestamp: number): string {
  const date = new Date(timestamp)
  if (!timestamp || !Number.isFinite(timestamp) || Number.isNaN(date.getTime())) return 'unknown'
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

interface FilterInput {
  videos: VideoFile[]
  filters: Filters
  faceClusters: import('../types').FaceClusterInfo[]
  /** Tag id → name, for searching beyond the filename. */
  tagNamesById: Record<string, string>
  seriesInfoByVideoId: Map<string, import('../types').SeriesInfo>
  collectionIndexes: Map<string, Map<string, number>>
}

// The pure filter half of the view: what matches the current filters, in
// library order. Sorting, watch views and shuffle happen in computeView.
export function filterVideos({ videos, filters, faceClusters, tagNamesById, seriesInfoByVideoId, collectionIndexes }: FilterInput): VideoFile[] {
  const query = filters.searchQuery.trim()
  const predicates = parseSearchQuery(query)
  const freeTerms = predicates.freeText
  const collectionOrder = filters.collectionId ? collectionIndexes.get(filters.collectionId) : undefined
  return videos.filter(v => {
    if (freeTerms.length > 0 || predicates.resolutions.length > 0 || predicates.durations.length > 0
      || predicates.ratings.length > 0 || predicates.years.length > 0 || predicates.countries.length > 0
      || predicates.scenes.length > 0 || predicates.persons.length > 0 || predicates.tagNames.length > 0) {
      if (freeTerms.length > 0) {
        const haystack = [
          v.name,
          v.meta.title ?? '',
          v.meta.year ? String(v.meta.year) : '',
          ...v.tagIds.map(tid => tagNamesById[tid]),
          ...(v.meta.cast ?? []),
          v.meta.studio ?? '',
          v.meta.synopsis ?? '',
          v.meta.person, v.meta.country, v.meta.scene, v.meta.device,
        ].filter(Boolean).join('\n').toLowerCase()
        const textHit = (term: string) => haystack.includes(term)
        const pinyinHit = (term: string) => {
          const nameKeys = getPinyinKeys(v.name)
          const personKeys = v.meta.person ? getPinyinKeys(v.meta.person) : null
          const titleKeys = v.meta.title ? getPinyinKeys(v.meta.title) : null
          return nameKeys.full.includes(term) || nameKeys.initials.includes(term)
            || (!!personKeys && (personKeys.full.includes(term) || personKeys.initials.includes(term)))
            || (!!titleKeys && (titleKeys.full.includes(term) || titleKeys.initials.includes(term)))
        }
        if (!freeTerms.every(term => textHit(term) || pinyinHit(term))) return false
      }
      if (predicates.resolutions.length > 0 && !predicates.resolutions.includes(v.meta.resolution ?? '')) return false
      if (predicates.durations.length > 0 && !predicates.durations.includes(v.meta.durationCategory ?? '')) return false
      if (predicates.ratings.length > 0 && !predicates.ratings.some(rating => ratingMatches(v, rating))) return false
      if (predicates.years.length > 0 && !predicates.years.includes(v.meta.year ?? -1)) return false
      if (predicates.countries.length > 0 && !predicates.countries.some(country => (v.meta.country || '').toLowerCase().includes(country))) return false
      if (predicates.scenes.length > 0 && !predicates.scenes.some(scene => (v.meta.scene || '').toLowerCase().includes(scene))) return false
      if (predicates.persons.length > 0 && !predicates.persons.some(person => (v.meta.person || '').toLowerCase().includes(person))) return false
      if (predicates.tagNames.length > 0 && !predicates.tagNames.every(tagName =>
        v.tagIds.some(tid => (tagNamesById[tid] || '').toLowerCase().includes(tagName)))) return false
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
      const cluster = faceClusters.find(c => c.id === filters.faceClusterId)
      if (!cluster || !cluster.videoIds.includes(v.id)) return false
    }
    if (filters.seriesKey && seriesInfoByVideoId.get(v.id)?.key !== filters.seriesKey) return false
    if (filters.collectionId && !collectionOrder?.has(v.id)) return false
    if (filters.codec && v.meta.codec !== filters.codec) return false
    // favorite filters both ways: true keeps favorites only, false keeps only
    // the unrated-by-heart rows (the old `filters.favorite &&` form silently
    // ignored favorite=false).
    if (filters.favorite !== null && v.meta.favorite !== filters.favorite) return false
    return true
  })
}

export interface ViewInput {
  // The narrow fields computeView actually reads — view preferences, the
  // library envelope and two catalog lists. Selection, settings and the
  // member revision are deliberately absent: the derived value's identity
  // must not move when those change, or every derived consumer (the sidebar
  // census, the grid) would re-render on a selection toggle.
  videos: VideoFile[]
  videosFullyLoaded: boolean
  queryTotal: number | null
  libraryCounts?: LibraryCounts | null
  scanPaths: string[]
  collections: Collection[]
  filters: Filters
  sortField: SortField
  sortDirection: SortDirection
  shuffleSeed: number | null
  filtered: VideoFile[]
  duplicatesByVideoId: Record<string, VideoFile[]>
  collectionIndexes: Map<string, Map<string, number>>
  seriesInfoByVideoId: Map<string, import('../types').SeriesInfo>
  // Server query mode: the grid window holds only matching rows, so local
  // counting/reordering would describe a fraction of the truth.
  queryActive: boolean
  seriesLibraryCounts: Array<{ key: string; name: string; count: number }> | null
  // Local series groups (default mode's navigation source, already built once
  // per library change by buildSeriesIndex).
  seriesGroups: Array<{ key: string; name: string; count: number }>
}

// The result half of the view: watch/duplicate sub-filters, sorting, shuffle
// and every counter the sidebar facets render. Runs per render on purpose —
// the counters are cheap and the state they read changes often.
export function computeView({ videos, videosFullyLoaded, queryTotal, libraryCounts, scanPaths, collections, filters, sortField, sortDirection, shuffleSeed, filtered, duplicatesByVideoId, collectionIndexes, seriesInfoByVideoId, queryActive, seriesLibraryCounts, seriesGroups }: ViewInput) {
  const yearDuplicateCounts: Record<string, number> = {}
  for (const video of filtered) {
    if (!duplicatesByVideoId[video.id]) continue
    const year = yearOf(video.lastModified)
    yearDuplicateCounts[year] = (yearDuplicateCounts[year] || 0) + 1
  }

  // Result-only filtering must not change the scan scope and invalidate its own results.
  const duplicateViewed = filters.duplicateYear === null ? filtered : filtered.filter(video =>
    yearOf(video.lastModified) === filters.duplicateYear && !!duplicatesByVideoId[video.id])
  // Watch views are recency-based; the user's sort field does not apply inside them.
  const displayed = filters.watchFilter === null ? duplicateViewed : duplicateViewed
    .filter(video => filters.watchFilter === 'continue' ? isInProgress(video) : !!video.watch)
    .sort((a, b) => (b.watch?.lastPlayedAt ?? 0) - (a.watch?.lastPlayedAt ?? 0))
  // The random order is produced by the server over the WHOLE filtered scope
  // (a hash of the seed against every matching id). The window the client
  // holds is already in that order, so it must not be re-sorted or shuffled
  // again — doing so would only reshuffle the loaded page, which is exactly
  // the bug the server-side shuffle replaces.
  const shuffleActive = shuffleSeed !== null
  let ordered = filters.watchFilter !== null || shuffleActive
    ? displayed
    : sortField === 'default' ? displayed : [...displayed].sort((a, b) => {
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
  // the user picks an explicit sort field. In query mode the server has
  // already applied that order to the window — re-sorting here is a no-op at
  // best and wrong at the window's edges.
  if (!queryActive && !shuffleActive && filters.watchFilter === null && sortField === 'default') {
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
  // The shuffle order arrives from the server, so the window is already in
  // its final order — no local reordering happens in any mode.
  const filteredVideos = ordered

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
  const monthCounts: Record<string, number> = {}
  const codecCounts: Record<string, number> = {}
  let favoriteCount = 0

  // The grid streams the library 500 rows at a time, so counting the rows in
  // `state.videos` would label the sidebar with the first window ("500 videos"
  // for a 3,800-item library). Until every page has arrived the server's
  // aggregates describe the whole library; once it has, the local loop is both
  // exact and reactive to edits that do not trigger a refresh. In query mode
  // the window never becomes the library, so the server census always wins.
  const counts = (videosFullyLoaded && !queryActive) ? null : libraryCounts

  if (counts) {
    Object.assign(resolutionCounts, counts.resolutionCounts)
    Object.assign(orientationCounts, counts.orientationCounts)
    Object.assign(ratingCounts, counts.ratingCounts)
    Object.assign(durationCounts, counts.durationCounts)
    Object.assign(countryCounts, counts.countryCounts)
    Object.assign(sceneCounts, counts.sceneCounts)
    Object.assign(personCounts, counts.personCounts)
    Object.assign(tagCounts, counts.tagCounts)
    Object.assign(pathCounts, counts.pathCounts)
    Object.assign(yearCounts, counts.yearCounts)
    Object.assign(monthCounts, counts.monthCounts)
    Object.assign(codecCounts, counts.codecCounts)
    favoriteCount = counts.favoriteCount
  } else {
    for (const v of videos) {
      const year = yearOf(v.lastModified)
      yearCounts[year] = (yearCounts[year] || 0) + 1
      const month = monthKeyOf(v.lastModified)
      monthCounts[month] = (monthCounts[month] || 0) + 1
      if (v.meta.resolution) resolutionCounts[v.meta.resolution] = (resolutionCounts[v.meta.resolution] || 0) + 1
      if (v.meta.orientation) orientationCounts[v.meta.orientation] = (orientationCounts[v.meta.orientation] || 0) + 1
      ratingCounts[v.meta.rating] = (ratingCounts[v.meta.rating] || 0) + 1
      if (v.meta.durationCategory) durationCounts[v.meta.durationCategory] = (durationCounts[v.meta.durationCategory] || 0) + 1
      if (v.meta.country) countryCounts[v.meta.country] = (countryCounts[v.meta.country] || 0) + 1
      if (v.meta.scene) sceneCounts[v.meta.scene] = (sceneCounts[v.meta.scene] || 0) + 1
      if (v.meta.person) personCounts[v.meta.person] = (personCounts[v.meta.person] || 0) + 1
      for (const tid of v.tagIds) tagCounts[tid] = (tagCounts[tid] || 0) + 1
      if (v.meta.codec) codecCounts[v.meta.codec] = (codecCounts[v.meta.codec] || 0) + 1
      if (v.meta.favorite) favoriteCount++
      for (const sp of scanPaths) {
        if (v.path.startsWith(sp)) { pathCounts[sp] = (pathCounts[sp] || 0) + 1; break }
      }
    }
  }

  // The grid header counts the FILTERED set: in query mode that is the
  // server's filtered total (the window is not the whole result), otherwise
  // the full-library census / local rows as before.
  const totalCount = queryActive ? (queryTotal ?? 0) : counts ? counts.total : videos.length
  const continueCount = counts ? counts.continueCount : videos.filter(isInProgress).length
  const recentCount = counts ? counts.recentCount : videos.filter(v => v.watch !== null).length

  // Playlist length is membership, not "how many of my loaded rows are in it",
  // so it reacts to add/remove immediately without a library refresh.
  const collectionCounts: Record<string, number> = {}
  for (const collection of collections) {
    collectionCounts[collection.id] = collection.items.length
  }

  // Series navigation: query mode reads the server's whole-library census
  // (the window only holds matching rows); default mode uses the local index.
  // Both share the {key, name, count} shape the sidebar renders.
  const seriesNavGroups = queryActive
    ? (seriesLibraryCounts ?? []).map(group => ({ key: group.key, name: group.name, count: group.count }))
    : seriesGroups

  return {
    filteredVideos,
    totalCount, monthCounts,
    resolutionCounts, orientationCounts, ratingCounts, durationCounts,
    countryCounts, sceneCounts, personCounts, tagCounts, pathCounts, yearCounts,
    yearDuplicateCounts,
    duplicateScopeCount: filtered.length,
    continueCount, recentCount, collectionCounts,
    codecCounts, favoriteCount,
    seriesNavGroups,
  }
}
