import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from './ui/toast'
import { Button } from './ui/button'
import { useApp } from '@/lib/store'
import { api } from '@/lib/api'
import type { TagSuggestion } from '@/lib/types'
import { Loader2, Sparkles } from 'lucide-react'

// Preview-and-confirm for the rule-based suggestions. Applying recomputes the
// rules server-side, so selections made from a stale preview are rejected by
// the server instead of writing tags it no longer proposes.
export function TagSuggestionsDialog({ onClose }: { onClose: () => void }) {
  const { refreshTags, refreshVideos } = useApp()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [result, setResult] = useState<{ videos: number; suggestions: TagSuggestion[] } | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || dialog.open) return
    dialog.showModal()
    return () => dialog.close()
  }, [])

  useEffect(() => {
    let cancelled = false
    setResult(null)
    api.getTagSuggestions()
      .then(data => {
        if (cancelled) return
        setResult(data)
        setSelected(new Set(data.suggestions.map(suggestion => suggestion.tag)))
      })
      .catch(err => {
        if (cancelled) return
        toast(err instanceof Error ? err.message : 'Loading tag suggestions failed', 'error')
        setResult({ videos: 0, suggestions: [] })
      })
    return () => { cancelled = true }
  }, [reloadKey])

  const toggle = (tag: string) => {
    setSelected(previous => {
      const next = new Set(previous)
      if (next.has(tag)) next.delete(tag)
      else next.add(tag)
      return next
    })
  }

  const apply = async () => {
    if (!result || selected.size === 0 || busy) return
    setBusy(true)
    try {
      const applied = await api.applyTagSuggestions([...selected])
      const assignments = applied.applied.reduce((sum, row) => sum + row.count, 0)
      toast(
        `Applied ${applied.applied.length} tag${applied.applied.length === 1 ? '' : 's'} to ${assignments} video${assignments === 1 ? '' : 's'}`,
        'success',
      )
      await Promise.all([refreshTags(), refreshVideos()])
      setReloadKey(key => key + 1)
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Applying tag suggestions failed', 'error')
    } finally {
      setBusy(false)
    }
  }

  const suggestions = result?.suggestions ?? []
  const allSelected = suggestions.length > 0 && suggestions.every(suggestion => selected.has(suggestion.tag))

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-label="Suggested tags"
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-xl border border-border bg-card p-6 text-foreground shadow-card-hover backdrop:bg-background/80 backdrop:backdrop-blur-sm"
    >
      <div className="mb-1 flex items-center gap-2">
        <Sparkles className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-semibold">Suggested tags</h3>
      </div>
      <p className="mb-4 text-xs text-muted-foreground">
        Built from probed facts only: 4K/1080p/720p from height, decades from the release year, and
        Long (≥ 2.5 h) / Short (≤ 10 min). Videos that already carry the tag are skipped, so this is safe to re-run.
      </p>

      {result === null ? (
        <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Scanning metadata…
        </div>
      ) : suggestions.length === 0 ? (
        <p className="py-4 text-xs text-muted-foreground">
          Nothing to suggest right now. Metadata probing fills height, year and duration over time; once
          those exist, matching videos that lack a tag will appear here.
        </p>
      ) : (
        <>
          <div className="mb-2 flex items-center justify-between text-xs text-muted-foreground">
            <span>{result.videos} videos with metadata scanned</span>
            <button
              type="button"
              onClick={() => setSelected(allSelected ? new Set() : new Set(suggestions.map(suggestion => suggestion.tag)))}
              className="text-primary transition-smooth hover:underline"
            >
              {allSelected ? 'Clear all' : 'Select all'}
            </button>
          </div>
          <ul className="divide-y divide-border rounded-md border border-border">
            {suggestions.map(suggestion => (
              <li key={suggestion.tag}>
                <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5 text-xs hover:bg-surface-hover">
                  <input
                    type="checkbox"
                    checked={selected.has(suggestion.tag)}
                    onChange={() => toggle(suggestion.tag)}
                    className="mt-0.5"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-2">
                      <strong className="text-sm font-medium text-foreground">{suggestion.tag}</strong>
                      <span className="text-muted-foreground">{suggestion.reason}</span>
                      <span className="tabular-nums text-primary">{suggestion.count} videos</span>
                    </span>
                    <span className="mt-0.5 block truncate text-muted-foreground">
                      {suggestion.examples.join(', ')}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" disabled={busy || selected.size === 0 || suggestions.length === 0} onClick={() => void apply()}>
          {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          Apply {selected.size > 0 ? selected.size : ''}
        </Button>
      </div>
    </dialog>,
    document.body,
  )
}
