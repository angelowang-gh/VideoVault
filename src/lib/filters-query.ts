import type { Filters, WatchFilter } from './store/types'
import type { Resolution, Orientation, DurationCategory, Rating, SortField } from './types'

// Filter state ⇄ URL query string. Field names double as parameter names so
// the mapping stays mechanical; every value is canonicalized on write (empty
// and default values are omitted) and validated on read (unknown values fall
// back to defaults), which makes shared links safe to normalize on load.

const RESOLUTIONS: Resolution[] = ['4K', '2K', '1080p', '720p', '480p', 'other']
const ORIENTATIONS: Orientation[] = ['landscape', 'portrait', 'square']
const DURATIONS: DurationCategory[] = ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min']
const WATCH_FILTERS: WatchFilter[] = ['continue', 'recent', 'watched']
const SORT_FIELDS: SortField[] = ['default', 'duration', 'size', 'date', 'rating']

// View-only state (how the same result is ordered and laid out). Kept apart from
// Filters because it never changes which videos match — only the order and the
// presentation — but it still belongs in the URL so a refresh or a copied link
// reproduces what the user was looking at.
export interface ViewStateParams {
  sortField?: SortField
  sortDirection?: 'asc' | 'desc'
  viewMode?: string
  groupByMonth?: boolean
  shuffleSeed?: number | null
}

// Every query key this module writes. Used to clear the slate before a
// rebuild so a carried copy of one of them cannot survive (see
// filtersToSearchParams).
const OWNED_QUERY_KEYS = [
  'searchQuery', 'selectedTagIds', 'tagMatch',
  'selectedPath', 'year', 'duplicateYear', 'country', 'scene', 'person', 'seriesKey', 'codec', 'faceClusterId', 'collectionId',
  'watchFilter', 'resolution', 'orientation', 'duration', 'rating', 'favorite',
  'shuffle', 'sort', 'dir', 'view', 'group',
] as const

export function filtersToSearchParams(
  filters: Filters,
  view?: ViewStateParams,
  // Parameters owned by other features on this route (the settings panel's
  // `settings` deep link). Rebuilding the query from the filters would drop
  // them; carrying them keeps one source of truth per key.
  carry?: URLSearchParams,
): URLSearchParams {
  const params = new URLSearchParams(carry)
  // Every key this function owns is cleared first, so a stale copy arriving
  // in `carry` can never survive a rebuild and re-parse as filter state. The
  // carry is for keys owned by other features only.
  for (const key of OWNED_QUERY_KEYS) params.delete(key)
  if (filters.searchQuery) params.set('searchQuery', filters.searchQuery)
  if (filters.selectedTagIds.length > 0) params.set('selectedTagIds', filters.selectedTagIds.join(','))
  if (filters.tagMatch !== 'any') params.set('tagMatch', filters.tagMatch)
  const optionalStrings: Array<[string, string | null]> = [
    ['selectedPath', filters.selectedPath],
    ['year', filters.year],
    ['duplicateYear', filters.duplicateYear],
    ['country', filters.country],
    ['scene', filters.scene],
    ['person', filters.person],
    ['seriesKey', filters.seriesKey],
    ['codec', filters.codec],
    ['faceClusterId', filters.faceClusterId],
    ['collectionId', filters.collectionId],
  ]
  for (const [name, value] of optionalStrings) {
    if (value) params.set(name, value)
  }
  if (filters.watchFilter) params.set('watchFilter', filters.watchFilter)
  if (filters.resolution) params.set('resolution', filters.resolution)
  if (filters.orientation) params.set('orientation', filters.orientation)
  if (filters.duration) params.set('duration', filters.duration)
  if (filters.rating !== null) params.set('rating', String(filters.rating))
  if (filters.favorite !== null) params.set('favorite', filters.favorite ? '1' : '0')
  if (view) {
    if (view.shuffleSeed != null) params.set('shuffle', String(view.shuffleSeed >>> 0))
    else if (view.sortField && view.sortField !== 'default') {
      params.set('sort', view.sortField)
      if (view.sortDirection) params.set('dir', view.sortDirection)
    }
    if (view.viewMode === 'list') params.set('view', 'list')
    if (view.groupByMonth === false) params.set('group', 'off')
  }
  return params
}

export function searchParamsToViewState(params: URLSearchParams): ViewStateParams {
  const sort = params.get('sort')
  const dir = params.get('dir')
  const shuffle = params.get('shuffle')
  const seed = shuffle !== null && /^\d+$/.test(shuffle) ? Number(shuffle) : null
  return {
    sortField: sort && SORT_FIELDS.includes(sort as SortField) ? (sort as SortField) : undefined,
    sortDirection: dir === 'asc' ? 'asc' : dir === 'desc' ? 'desc' : undefined,
    viewMode: params.get('view') === 'list' ? 'list' : undefined,
    groupByMonth: params.get('group') === 'off' ? false : undefined,
    shuffleSeed: seed,
  }
}

export function searchParamsToFilters(params: URLSearchParams): Partial<Filters> {
  const stringOrNull = (name: string): string | null => {
    const value = params.get(name)
    return value === null || value === '' ? null : value
  }
  const enumOrNull = <T extends string>(name: string, allowed: T[]): T | null => {
    const value = params.get(name)
    return value !== null && (allowed as string[]).includes(value) ? (value as T) : null
  }

  const patch: Partial<Filters> = {}
  // Every field is written: arriving at a parameter-less URL (back/forward,
  // cleared share link) resets the filters instead of leaving stale state.
  patch.searchQuery = stringOrNull('searchQuery') ?? ''
  patch.selectedTagIds = (params.get('selectedTagIds') ?? '').split(',').filter(Boolean)
  patch.tagMatch = params.get('tagMatch') === 'all' ? 'all' : 'any'
  patch.selectedPath = stringOrNull('selectedPath')
  patch.year = stringOrNull('year')
  patch.duplicateYear = stringOrNull('duplicateYear')
  patch.country = stringOrNull('country')
  patch.scene = stringOrNull('scene')
  patch.person = stringOrNull('person')
  patch.seriesKey = stringOrNull('seriesKey')
  patch.codec = stringOrNull('codec')
  patch.faceClusterId = stringOrNull('faceClusterId')
  patch.collectionId = stringOrNull('collectionId')
  patch.watchFilter = enumOrNull('watchFilter', WATCH_FILTERS)
  patch.resolution = enumOrNull('resolution', RESOLUTIONS)
  patch.orientation = enumOrNull('orientation', ORIENTATIONS)
  patch.duration = enumOrNull('duration', DURATIONS)
  const rating = params.get('rating')
  patch.rating = rating !== null && /^[0-5]$/.test(rating) ? (Number(rating) as Rating) : null
  const favorite = params.get('favorite')
  patch.favorite = favorite === '1' ? true : favorite === '0' ? false : null
  return patch
}

// True when the current state needs the server's query mode: any filter
// (except duplicateYear — it is a result-level client-side sub-filter that
// must never shrink the scan scope), a non-default sort field, or the random
// shuffle (the server orders the whole filtered scope by a hash of the seed,
// so the client must not reorder the window it received).
export function hasQueryCriteria(filters: Filters, sortField: SortField, shuffleSeed: number | null = null): boolean {
  if (shuffleSeed !== null) return true
  if (sortField !== 'default') return true
  return filters.searchQuery.trim() !== ''
    || filters.selectedTagIds.length > 0
    || filters.selectedPath !== null
    || filters.year !== null
    || filters.watchFilter !== null
    || filters.resolution !== null
    || filters.orientation !== null
    || filters.rating !== null
    || filters.duration !== null
    || filters.country !== null
    || filters.scene !== null
    || filters.person !== null
    || filters.faceClusterId !== null
    || filters.collectionId !== null
    || filters.seriesKey !== null
    || filters.codec !== null
    || filters.favorite !== null
}

// The /api/videos query-mode parameters for the current state. Names mirror
// filtersToSearchParams so the mapping to the server's parseVideoQuery stays
// mechanical; values the server treats as absent are omitted.
export function queryCriteriaToParams(
  filters: Filters,
  sortField: SortField,
  sortDirection: 'asc' | 'desc',
  shuffleSeed: number | null = null,
): Record<string, string> {
  const params: Record<string, string> = {}
  if (filters.searchQuery.trim() !== '') params.searchQuery = filters.searchQuery.trim()
  if (filters.selectedTagIds.length > 0) {
    params.selectedTagIds = filters.selectedTagIds.join(',')
    if (filters.tagMatch !== 'any') params.tagMatch = filters.tagMatch
  }
  if (filters.selectedPath !== null) params.selectedPath = filters.selectedPath
  if (filters.year !== null) params.year = filters.year
  if (filters.watchFilter !== null) params.watchFilter = filters.watchFilter
  if (filters.resolution !== null) params.resolution = filters.resolution
  if (filters.orientation !== null) params.orientation = filters.orientation
  if (filters.rating !== null) params.rating = String(filters.rating)
  if (filters.duration !== null) params.duration = filters.duration
  if (filters.country !== null) params.country = filters.country
  if (filters.scene !== null) params.scene = filters.scene
  if (filters.person !== null) params.person = filters.person
  if (filters.faceClusterId !== null) params.faceClusterId = filters.faceClusterId
  if (filters.collectionId !== null) params.collectionId = filters.collectionId
  if (filters.seriesKey !== null) params.seriesKey = filters.seriesKey
  if (filters.codec !== null) params.codec = filters.codec
  if (filters.favorite !== null) params.favorite = filters.favorite ? '1' : '0'
  if (shuffleSeed !== null) {
    // The shuffle IS the order: the server hashes the seed against every
    // matching id and pages through that order, so the sort fields are not
    // sent (they would only reshuffle the first page).
    params.shuffle = String(shuffleSeed >>> 0)
    return params
  }
  if (sortField !== 'default') {
    params.sort = sortField
    params.dir = sortDirection
  }
  return params
}
