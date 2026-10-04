import type { Filters, WatchFilter } from './store/types'
import type { Resolution, Orientation, DurationCategory, Rating } from './types'

// Filter state ⇄ URL query string. Field names double as parameter names so
// the mapping stays mechanical; every value is canonicalized on write (empty
// and default values are omitted) and validated on read (unknown values fall
// back to defaults), which makes shared links safe to normalize on load.

const RESOLUTIONS: Resolution[] = ['4K', '2K', '1080p', '720p', '480p', 'other']
const ORIENTATIONS: Orientation[] = ['landscape', 'portrait', 'square']
const DURATIONS: DurationCategory[] = ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min']
const WATCH_FILTERS: WatchFilter[] = ['continue', 'recent']

export function filtersToSearchParams(filters: Filters): URLSearchParams {
  const params = new URLSearchParams()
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
  return params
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
