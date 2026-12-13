import { useCallback, useEffect, useState } from 'react'
import { api, canManage } from '@/lib/api'
import type { SavedFilterInfo } from '@/lib/types'
import { searchParamsToFilters, hasQueryCriteria, queryCriteriaToParams } from '@/lib/filters-query'
import type { Filters } from '@/lib/store/types'
import type { SortField, SortDirection } from '@/lib/types'
import { useStoreActions, useViewPrefs } from '@/lib/store'
import { toast, toastUndo } from './ui/toast'
import { Bookmark, Plus, Trash2, Pencil } from 'lucide-react'
import { cn } from '@/lib/utils'

// Saved searches ("smart collections"): the sidebar lists them, clicking one
// applies its criteria to the current view, and the count badge is computed
// live (limit=1 page read) so membership is never stale. The save button
// lives next to the active-filter chips — saving is exactly "keep what I
// just typed".

export const SAVED_FILTERS_CHANGED_EVENT = 'vv-saved-filters-changed'

export function notifySavedFiltersChanged(): void {
  window.dispatchEvent(new Event(SAVED_FILTERS_CHANGED_EVENT))
}

export function SmartFiltersSection({ onApply }: { onApply?: () => void }) {
  const { applyFilters } = useStoreActions()
  const [items, setItems] = useState<SavedFilterInfo[] | null>(null)
  const [counts, setCounts] = useState<Record<string, number | '…'>>({})
  const [renaming, setRenaming] = useState<SavedFilterInfo | null>(null)
  const [renameInput, setRenameInput] = useState('')

  const load = useCallback((signal?: AbortSignal) => {
    api.getSavedFilters(signal)
      .then(list => setItems(list))
      .catch(() => { /* the section is optional; a failure just hides it */ })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    load(controller.signal)
    const onChange = () => load()
    window.addEventListener(SAVED_FILTERS_CHANGED_EVENT, onChange)
    return () => {
      controller.abort()
      window.removeEventListener(SAVED_FILTERS_CHANGED_EVENT, onChange)
    }
  }, [load])

  // Counts are fetched lazily, one page request per item (limit=1 — the
  // server answers with the filtered total). Kept out of the store: they are
  // cosmetic badges, not state other views depend on.
  useEffect(() => {
    if (!items) return
    for (const item of items) {
      if (counts[item.id] !== undefined) continue
      setCounts(current => ({ ...current, [item.id]: '…' }))
      api.getVideos({ limit: 1, query: item.criteria })
        .then(result => setCounts(current => ({ ...current, [item.id]: result.total })))
        .catch(() => setCounts(current => ({ ...current, [item.id]: 0 })))
    }
  }, [items, counts])

  const apply = (item: SavedFilterInfo) => {
    const patch = searchParamsToFilters(new URLSearchParams(item.criteria))
    applyFilters(patch)
    onApply?.()
  }

  // L0 (risk-tier review): deleting a smart collection destroys nothing but
  // the saved search — no videos are touched — and the name plus criteria are
  // enough to bring it back. So it goes at once with an Undo that recreates
  // it, instead of a dialog for every tidy-up click.
  const remove = async (item: SavedFilterInfo) => {
    try {
      await api.deleteSavedFilter(item.id)
      notifySavedFiltersChanged()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Delete failed', 'error')
      return
    }
    toastUndo(`Deleted smart collection "${item.name}"`, async () => {
      await api.createSavedFilter(item.name, item.criteria)
      notifySavedFiltersChanged()
    })
  }

  const commitRename = async () => {
    const item = renaming
    const name = renameInput.trim()
    setRenaming(null)
    if (!item || !name) return
    try {
      await api.updateSavedFilter(item.id, { name })
      notifySavedFiltersChanged()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Rename failed', 'error')
    }
  }

  if (!items || items.length === 0) return null

  return (
    <div>
      <p className="mb-1 px-3 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Smart collections</p>
      {items.map(item => (
        <div key={item.id} className="group flex items-center pr-2">
          <button
            type="button"
            onClick={() => apply(item)}
            title={`Apply filters: ${Object.entries(item.criteria).map(([key, value]) => `${key}=${value}`).join(', ')}`}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-3 py-1.5 text-left text-sm text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
          >
            <Bookmark className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{item.name}</span>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">
              {counts[item.id] === undefined ? '' : counts[item.id] === '…' ? '…' : counts[item.id]}
            </span>
          </button>
          {canManage() && (
            <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
              <button
                title="Rename"
                aria-label="Rename smart collection"
                onClick={() => { setRenaming(item); setRenameInput(item.name) }}
                className="rounded p-1 text-muted-foreground hover:text-foreground"
              >
                <Pencil className="h-3 w-3" />
              </button>
              <button
                title="Delete"
                aria-label="Delete smart collection"
                onClick={() => void remove(item)}
                className="rounded p-1 text-muted-foreground hover:text-destructive"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </span>
          )}
        </div>
      ))}
      {renaming && (
        <div className="px-3 py-1.5">
          <input
            autoFocus
            value={renameInput}
            maxLength={60}
            onKeyDown={event => { if (event.key === 'Enter') void commitRename(); if (event.key === 'Escape') setRenaming(null) }}
            onChange={event => setRenameInput(event.target.value)}
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-primary"
            aria-label="Smart collection name"
          />
          <div className="mt-1.5 flex justify-end gap-1.5">
            <button
              onClick={() => setRenaming(null)}
              className="rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
            <button
              onClick={() => void commitRename()}
              disabled={!renameInput.trim()}
              className="rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-40"
            >
              Save
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// The chips-row save affordance: visible whenever the current view carries
// real query criteria. Saving stores exactly the parameters the grid is
// querying with, so the smart collection reproduces this view verbatim.
export function SaveSmartFilterButton() {
  const { filters, sortField, sortDirection, shuffleSeed } = useViewPrefs()
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  const hasCriteria = hasQueryCriteria(filters as Filters, sortField as SortField, shuffleSeed)
  if (!canManage() || !hasCriteria) return null

  const save = async () => {
    const trimmed = name.trim()
    if (!trimmed) return
    setBusy(true)
    try {
      const criteria = queryCriteriaToParams(
        filters as Filters,
        sortField as SortField,
        sortDirection as SortDirection,
        shuffleSeed,
      )
      await api.createSavedFilter(trimmed, criteria)
      toast(`Smart collection "${trimmed}" saved`, 'success')
      setNaming(false)
      setName('')
      notifySavedFiltersChanged()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Save failed', 'error')
    } finally {
      setBusy(false)
    }
  }

  if (!naming) {
    return (
      <button
        onClick={() => setNaming(true)}
        title="Save the current filters as a smart collection (dynamic membership, always reflects the latest library)"
        className="flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
      >
        <Plus className="h-3.5 w-3.5" /> Save as smart list
      </button>
    )
  }

  return (
    <span className="flex items-center gap-1">
      <input
        autoFocus
        value={name}
        maxLength={60}
        placeholder="Collection name"
        onChange={event => setName(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') void save()
          if (event.key === 'Escape') setNaming(false)
        }}
        className="h-7 w-40 rounded-md border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-primary"
        aria-label="Smart collection name"
      />
      <button
        onClick={() => void save()}
        disabled={busy || !name.trim()}
        className={cn('rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-40')}
      >
        Save
      </button>
      <button
        onClick={() => setNaming(false)}
        className="rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground"
      >
        Cancel
      </button>
    </span>
  )
}
