import { useContext } from 'react'
import { ActionsContext, AppContext, CatalogContext, DerivedContext, LibraryContext, MemberContext, SelectionContext, ViewContext } from './contexts'

// The store's consumer hooks, split out of the provider file. They read the
// contexts (contexts.ts) and nothing else.

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used within AppProvider')
  return ctx
}

// --- Narrow subscriptions ---
// For per-card leaves and other high-count consumers. Each returns only its
// domain, so an update to any other domain — selection, settings, member —
// does not re-render the component at all.

export function useLibraryData() {
  const ctx = useContext(LibraryContext)
  if (!ctx) throw new Error('useLibraryData must be used within AppProvider')
  return ctx
}

export function useCatalog() {
  const ctx = useContext(CatalogContext)
  if (!ctx) throw new Error('useCatalog must be used within AppProvider')
  return ctx
}

export function useViewPrefs() {
  const ctx = useContext(ViewContext)
  if (!ctx) throw new Error('useViewPrefs must be used within AppProvider')
  return ctx
}

export function useSelection() {
  const ctx = useContext(SelectionContext)
  if (!ctx) throw new Error('useSelection must be used within AppProvider')
  return ctx
}

export function useStoreActions() {
  const ctx = useContext(ActionsContext)
  if (!ctx) throw new Error('useStoreActions must be used within AppProvider')
  return ctx
}

export function useMemberRevision() {
  const ctx = useContext(MemberContext)
  if (ctx === null) throw new Error('useMemberRevision must be used within AppProvider')
  return ctx
}

export function useDerived() {
  const ctx = useContext(DerivedContext)
  if (!ctx) throw new Error('useDerived must be used within AppProvider')
  return ctx
}
