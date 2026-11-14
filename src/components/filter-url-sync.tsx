import { useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useApp } from '@/lib/store'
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
  const {
    filters, applyFilters, sortField, sortDirection, viewMode, groupByMonth, shuffleSeed,
    setSortField, setSortDirection, setViewMode, setGroupByMonth, setShuffleSeed,
  } = useApp()
  const [searchParams, setSearchParams] = useSearchParams()
  const lastWritten = useRef<string | null>(null)

  // URL → store: initial share link, refresh, back/forward navigation.
  useEffect(() => {
    const incoming = searchParams.toString()
    if (incoming === lastWritten.current) return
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
    const params = filtersToSearchParams(filters, { sortField, sortDirection, viewMode, groupByMonth, shuffleSeed })
    const serialized = params.toString()
    if (serialized === lastWritten.current) return
    lastWritten.current = serialized
    setSearchParams(params, { replace: true })
  }, [filters, sortField, sortDirection, viewMode, groupByMonth, shuffleSeed, setSearchParams])

  return null
}
