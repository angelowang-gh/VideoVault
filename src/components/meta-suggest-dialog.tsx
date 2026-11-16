import { useMemo, useState } from 'react'
import { useApp } from '@/lib/store'
import { parseTitleInfo } from '@/lib/meta-suggest'
import { Sparkles, Loader2 } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { useNativeModal } from '@/lib/use-modal-a11y'
import { toast } from './ui/toast'
import type { VideoFile } from '@/lib/types'

// Smart recognition: parse title/year from filenames for the selected videos, preview
// everything in an editable table, and apply the checked rows in one batch.
// Purely offline filename parsing; the user confirms every write.
export function MetaSuggestDialog({ videos, onClose }: {
  videos: VideoFile[]
  onClose: () => void
}) {
  const { batchUpdateMeta } = useApp()
  const { confirm, dialog } = useConfirm()
  const dialogRef = useNativeModal()
  const [busy, setBusy] = useState(false)

  const initial = useMemo(() => {
    const rows = new Map<string, { title: string; year: string; checked: boolean }>()
    for (const video of videos) {
      const parsed = parseTitleInfo(video.name, video.path)
      const hasChange = (parsed.title && parsed.title !== video.name.replace(/\.[^.]+$/, ''))
        || parsed.year !== null
      rows.set(video.id, {
        title: parsed.title ?? '',
        year: parsed.year !== null ? String(parsed.year) : '',
        checked: !!hasChange,
      })
    }
    return rows
  }, [videos])
  const [rows, setRows] = useState(initial)

  const checkedIds = videos.filter(v => rows.get(v.id)?.checked).map(v => v.id)

  const apply = async () => {
    if (busy || checkedIds.length === 0) return
    const updates: Record<string, { title?: string; year?: number }> = {}
    for (const id of checkedIds) {
      const row = rows.get(id)!
      const update: { title?: string; year?: number } = {}
      const title = row.title.trim()
      if (title) update.title = title
      const year = Number(row.year)
      if (row.year.trim() && Number.isFinite(year) && year >= 1900 && year <= 2100) update.year = year
      if (Object.keys(update).length > 0) updates[id] = update
    }
    if (Object.keys(updates).length === 0) {
      toast('Nothing to apply (rows with an empty description are skipped)', 'error')
      return
    }
    const ok = await confirm(`Write the parsed description/year to ${Object.keys(updates).length} video(s)?\nExisting values are overwritten and can be edited later.`)
    if (!ok) return
    setBusy(true)
    try {
      await batchUpdateMeta(updates)
      toast(`Updated ${Object.keys(updates).length} video(s)`, 'success')
      onClose()
    } catch (err) {
      toast(`Write failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="meta-suggest-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="meta-suggest-title" className="flex items-center gap-2 text-base font-semibold">
          <Sparkles className="h-4 w-4 text-primary" />
          Smart Recognition: parse description/year from filenames
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Fully offline parsing (strips S01E02, resolution and release tags; extracts the year). Results are search-only and never change displayed filenames; only checked rows are written, and everything stays editable.
        </p>
        <div className="mt-4 max-h-[50dvh] space-y-1.5 overflow-y-auto scrollbar-thin pr-1">
          {videos.map(video => {
            const row = rows.get(video.id)!
            return (
              <div key={video.id} className={row.checked ? 'rounded-lg border border-primary/40 bg-surface p-2' : 'rounded-lg border border-border bg-surface/50 p-2'}>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={row.checked}
                    onChange={() => setRows(prev => {
                      const next = new Map(prev)
                      next.set(video.id, { ...row, checked: !row.checked })
                      return next
                    })}
                    className="accent-primary"
                  />
                  <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" title={video.name}>{video.name}</span>
                </div>
                <div className="mt-1.5 flex items-center gap-2 pl-6">
                  <input
                    type="text"
                    value={row.title}
                    placeholder="Description (parsed title, search only)"
                    onChange={e => setRows(prev => new Map(prev).set(video.id, { ...row, title: e.target.value }))}
                    className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                  />
                  <input
                    type="text"
                    value={row.year}
                    placeholder="Year"
                    inputMode="numeric"
                    onChange={e => setRows(prev => new Map(prev).set(video.id, { ...row, year: e.target.value.replace(/[^\d]/g, '') }))}
                    className="h-8 w-20 shrink-0 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                  />
                </div>
              </div>
            )
          })}
        </div>
        <div className="mt-4 flex items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">{checkedIds.length} / {videos.length} rows checked</span>
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button disabled={busy || checkedIds.length === 0} onClick={apply}>
              {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Apply to selected
            </Button>
          </div>
        </div>
      </div>
      {dialog}
    </dialog>
  )
}
