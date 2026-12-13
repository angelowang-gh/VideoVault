import { useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useStoreActions, useViewPrefs } from '@/lib/store'
import { filtersToSearchParams, searchParamsToFilters, searchParamsToViewState } from '@/lib/filters-query'

// Two-way sync between the store's filter state and the URL query string:
// filter changes rewrite the URL (replace — no history spam), while shared
// links, refreshes and back/forward land here first and are applied to the
// store. `lastWritten` breaks the feedback loop between the two directions.
// Mounted on the library route only: the player keeps its own query params.
//
// The view state (sort, layout, grouping, shuffle) rides along: without it a
// refresh silently fell back to the default order, so "shuffle" and "list view"
// could not be shared or restored.
export function FilterUrlSync() {
  // Pure view-domain consumer: the URL mirrors what the user is looking at.
  const viewPrefs = useViewPrefs()
  const {
    applyFilters, setSortField, setSortDirection, setViewMode, setGroupByMonth, setShuffleSeed,
  } = useStoreActions()
  const { filters, sortField, sortDirection, viewMode, groupByMonth, shuffleSeed } = viewPrefs
  const [searchParams, setSearchParams] = useSearchParams()
  const lastWritten = useRef<string | null>(null)

  // The settings panel owns `?settings=`. Strip it before comparing, so the
  // panel moving between sections (a URL change with no filter meaning) does
  // not re-apply the filters, and carry it on write so a filter edit does not
  // drop the deep link.
  const withoutSettings = (serialized: string) => serialized.replace(/(^|&)settings=[^&]*/, '$1').replace(/&$/, '')
  // The deep link's value is the only thing that decides what gets carried,
  // so it is the dependency; the params object is rebuilt inside the effect.
  const settingsParam = searchParams.get('settings')

  // URL → store: initial share link, refresh, back/forward navigation.
  useEffect(() => {
    const incoming = searchParams.toString()
    if (withoutSettings(incoming) === withoutSettings(lastWritten.current ?? '')) {
      lastWritten.current = incoming
      return
    }
    applyFilters(searchParamsToFilters(searchParams))
    const view = searchParamsToViewState(searchParams)
    setSortField(view.sortField ?? 'default')
    setSortDirection(view.sortDirection ?? 'desc')
    setViewMode(view.viewMode === 'list' ? 'list' : 'grid')
    setGroupByMonth(view.groupByMonth ?? true)
    setShuffleSeed(view.shuffleSeed ?? null)
    lastWritten.current = incoming
  }, [searchParams, applyFilters, setSortField, setSortDirection, setViewMode, setGroupByMonth, setShuffleSeed])

  // Store → URL: canonicalizes a shared link's param order once, then follows
  // every filter or view edit.
  useEffect(() => {
    const carried = new URLSearchParams()
    if (settingsParam) carried.set('settings', settingsParam)
    const params = filtersToSearchParams(filters, { sortField, sortDirection, viewMode, groupByMonth, shuffleSeed }, carried)
    const serialized = params.toString()
    if (serialized === lastWritten.current) return
    lastWritten.current = serialized
    setSearchParams(params, { replace: true })
  }, [filters, sortField, sortDirection, viewMode, groupByMonth, shuffleSeed, settingsParam, setSearchParams])

  return null
}
