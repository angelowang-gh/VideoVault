import { useEffect, useState } from 'react'
import { api } from '@/lib/api'

// The Cast progress switch, read once per player mount. Default on, and it
// stays on when the read fails: a settings endpoint that cannot be reached
// (older server, transient error) must not silently turn a film watched on
// the TV into one with no history. The settings page is the only place that
// changes it, and that write updates the server — the next mount reads it.
export function useCastProgressEnabled(): boolean {
  const [enabled, setEnabled] = useState(true)
  useEffect(() => {
    let cancelled = false
    // The call is made inside the try on purpose: an older server (or a test
    // double) without the method throws synchronously, before any promise
    // exists for the catch below to see.
    try {
      api.getCastProgress()
        .then(result => { if (!cancelled) setEnabled(result.enabled !== false) })
        .catch(() => { /* keep the default: progress is written */ })
    } catch { /* keep the default: progress is written */ }
    return () => { cancelled = true }
  }, [])
  return enabled
}
