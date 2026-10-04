import { useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useApp } from '@/lib/store'
import { filtersToSearchParams, searchParamsToFilters } from '@/lib/filters-query'

// Two-way sync between the store's filter state and the URL query string:
// filter changes rewrite the URL (replace — no history spam), while shared
// links, refreshes and back/forward land here first and are applied to the
// store. `lastWritten` breaks the feedback loop between the two directions.
// Mounted on the library route only: the player keeps its own query params.
export function FilterUrlSync() {
  const { filters, applyFilters } = useApp()
  const [searchParams, setSearchParams] = useSearchParams()
  const lastWritten = useRef<string | null>(null)

  // URL → store: initial share link, refresh, back/forward navigation.
  useEffect(() => {
    const incoming = searchParams.toString()
    if (incoming === lastWritten.current) return
    applyFilters(searchParamsToFilters(searchParams))
    lastWritten.current = incoming
  }, [searchParams, applyFilters])

  // Store → URL: canonicalizes a shared link's param order once, then follows
  // every filter edit.
  useEffect(() => {
    const serialized = filtersToSearchParams(filters).toString()
    if (serialized === lastWritten.current) return
    lastWritten.current = serialized
    setSearchParams(filtersToSearchParams(filters), { replace: true })
  }, [filters, setSearchParams])

  return null
}
