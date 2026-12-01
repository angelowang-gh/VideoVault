import { useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'

// `?settings=<section>` on the library route is the settings panel's deep
// link: the panel takes its section from it when it mounts and writes the
// active section back to it as the user moves. MainPage treats a link that
// appears as a request to open the panel on that section — a bookmark at a
// cold start, a pasted link, or an entry point that uses this hook — so
// writing the link is all an entry point has to do.
export const SETTINGS_QUERY_KEY = 'settings'

// Opens the settings panel on a named section by writing its link.
//
// Deliberately not `setShowSettings(true)` as well. The panel reads its
// section from the URL when it mounts, and the two updates do not land
// together: the store write is synchronous while a navigation is a transition
// (react-router 7), so the panel would mount first, open on its default
// section and overwrite the link with that. MainPage opens the panel once the
// link is in place, which is the only ordering that holds.
export function useOpenSettings() {
  const [searchParams, setSearchParams] = useSearchParams()
  return useCallback((section: string) => {
    const next = new URLSearchParams(searchParams)
    next.set(SETTINGS_QUERY_KEY, section)
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])
}
