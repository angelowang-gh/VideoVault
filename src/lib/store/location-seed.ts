import { searchParamsToFilters, searchParamsToViewState } from '../filters-query'
import type { Filters } from './types'

// Browser-only store seed, split out of the provider: test harnesses render
// the provider inside VM sandboxes without a window/location, and both
// helpers degrade to "nothing seeded" there. Seeding from the URL happens
// before anything renders, so shared or refreshed links restore their filters
// on the very first frame; the provider's first refresh then re-validates ids
// (e.g. selectedPath) against the loaded folders.

export function initialFiltersFromLocation(): Partial<Filters> {
  try {
    if (typeof window === 'undefined') return {}
    return searchParamsToFilters(new URLSearchParams(window.location.search))
  } catch {
    return {}
  }
}

export function initialViewFromLocation(): ReturnType<typeof searchParamsToViewState> {
  try {
    if (typeof window === 'undefined') return {}
    return searchParamsToViewState(new URLSearchParams(window.location.search))
  } catch {
    return {}
  }
}
