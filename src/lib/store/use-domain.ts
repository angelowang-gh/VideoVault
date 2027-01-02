import { useCallback, useState } from 'react'
import type { DomainPatch } from './types'

// One atom per store domain. The update takes a patch (plain or functional),
// so callers keep stable `[]` dependency lists while still reading fresh state.
export function useDomain<S>(initial: S | (() => S)): [S, (patch: DomainPatch<S>) => void] {
  const [slice, setSlice] = useState(initial)
  const update = useCallback((patch: DomainPatch<S>) => {
    setSlice(prev => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))
  }, [])
  return [slice, update]
}
