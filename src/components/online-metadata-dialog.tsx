import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { useApp } from '@/lib/store'
import { Globe2, Loader2 } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { useNativeModal } from '@/lib/use-modal-a11y'
import { toast } from './ui/toast'
import type { OnlineMetadataProposal, OnlineMetadataStatus } from '@/lib/types'

// Preview-and-confirm step for the online (TMDB) matcher. Rows are only
// proposals until Apply; the server writes exclusively empty fields, so a
// hand-typed title/year/cast is never replaced. Failed rows stay in the list
// (their proposals are kept server-side) so a retry is one click away.
export function OnlineMetadataDialog({ onClose }: { onClose: () => void }) {
  const { refreshVideos } = useApp()
  const { confirm, dialog } = useConfirm()
  const dialogRef = useNativeModal()
  const [proposals, setProposals] = useState<OnlineMetadataProposal[] | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<OnlineMetadataStatus['apply'] | null>(null)

  useEffect(() => {
    let disposed = false
    api.getOnlineMetadataProposals()
      .then(({ proposals }) => {
        if (disposed) return
        setProposals(proposals)
        setChecked(new Set(proposals.map(proposal => proposal.videoId)))
      })
      .catch(err => {
        if (!disposed) toast(`Could not load online matches: ${(err as Error).message}`, 'error')
      })
    return () => { disposed = true }
  }, [])

  const rows = proposals ?? []
  const checkedIds = rows.filter(row => checked.has(row.videoId)).map(row => row.videoId)

  const toggle = (videoId: string) => {
    setChecked(prev => {
      const next = new Set(prev)
      if (next.has(videoId)) next.delete(videoId)
      else next.add(videoId)
      return next
    })
  }

  const apply = async () => {
    if (busy || checkedIds.length === 0) return
    const ok = await confirm(
      `Write online metadata to ${checkedIds.length} video(s)?\n`
      + 'Only empty fields are filled — a title, year or cast you typed is never replaced. '
      + 'Poster images are downloaded into the server data directory.',
    )
    if (!ok) return
    setBusy(true)
    setProgress(null)
    try {
      await api.applyOnlineMetadata(checkedIds)
      let status = await api.getOnlineMetadataStatus()
      while (status.apply.running) {
        setProgress(status.apply)
        await new Promise(resolve => { setTimeout(resolve, 1000) })
        status = await api.getOnlineMetadataStatus()
      }
      setProgress(status.apply)
      await refreshVideos()
      const { applied, posters, skipped, failed } = status.apply
      if (failed > 0) {
        toast(`Applied to ${applied} video(s) · ${failed} failed — the failed rows stay listed for a retry`, 'error')
        // Re-read the survivors: applied rows are gone, failures and untouched
        // proposals are still there.
        const fresh = await api.getOnlineMetadataProposals()
        setProposals(fresh.proposals)
        setChecked(new Set(fresh.proposals.map(proposal => proposal.videoId)))
        setBusy(false)
        return
      }
      toast(`Applied to ${applied} video(s) · ${posters} poster(s)${skipped > 0 ? ` · ${skipped} unchanged` : ''}`, 'success')
      onClose()
    } catch (err) {
      toast(`Online metadata failed: ${(err as Error).message}`, 'error')
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="online-metadata-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="online-metadata-title" className="flex items-center gap-2 text-base font-semibold">
          <Globe2 className="h-4 w-4 text-primary" />
          Online matches (TMDB)
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Every row is a proposal, not a write. Apply fills only fields that are still empty; cast, studio and
          synopsis are fetched at that moment and posters are stored in two sizes. Uncheck anything that is wrong.
        </p>
        {progress && busy && (
          <p className="mt-2 text-[11px] tabular-nums text-muted-foreground" role="status">
            Applying {progress.processed}/{progress.total} · {progress.applied} updated · {progress.posters} poster(s)
          </p>
        )}
        <div className="mt-4 max-h-[50dvh] space-y-1.5 overflow-y-auto scrollbar-thin pr-1">
          {proposals === null && (
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">
              Loading matches…
            </p>
          )}
          {proposals !== null && rows.length === 0 && (
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">
              No pending matches. Run “Match library online” in the settings overview first.
            </p>
          )}
          {rows.map(row => {
            const isChecked = checked.has(row.videoId)
            const sameTitle = row.currentTitle === row.candidateTitle
            return (
              <label
                key={row.videoId}
                className={isChecked ? 'block cursor-pointer rounded-lg border border-primary/40 bg-surface p-2' : 'block cursor-pointer rounded-lg border border-border bg-surface/50 p-2'}
              >
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={isChecked}
                    disabled={busy}
                    onChange={() => toggle(row.videoId)}
                    className="accent-primary"
                  />
                  <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" title={row.name}>{row.name}</span>
                  <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                    {Math.round(row.score * 100)}%
                  </span>
                  {row.hasPoster && (
                    <span className="shrink-0 rounded bg-primary/15 px-1 py-0.5 text-[9px] font-medium text-primary">poster</span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 pl-6 text-xs">
                  <span className="truncate text-muted-foreground" title={row.currentTitle ?? ''}>
                    {row.currentTitle ? `${row.currentTitle}${row.currentYear ? ` (${row.currentYear})` : ''}` : '(empty)'}
                  </span>
                  <span className="text-muted-foreground">→</span>
                  <span className={sameTitle ? 'truncate font-medium text-muted-foreground' : 'truncate font-medium text-foreground'}>
                    {row.candidateTitle}{row.candidateYear ? ` (${row.candidateYear})` : ''}
                  </span>
                  {row.reasons.length > 0 && (
                    <span className="w-full text-[10px] text-muted-foreground">{row.reasons.join(' · ')}</span>
                  )}
                </div>
              </label>
            )
          })}
        </div>
        {progress && progress.failures.length > 0 && (
          <div className="mt-3 rounded-lg border border-destructive/40 p-2.5">
            <p className="text-[11px] font-medium text-destructive">Failed ({progress.failed})</p>
            <ul className="mt-1 space-y-0.5">
              {progress.failures.slice(0, 5).map(failure => (
                <li key={`${failure.videoId}:${failure.error}`} className="break-words text-[11px] text-muted-foreground">
                  {failure.name || failure.videoId}: {failure.error}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="mt-4 flex items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">{checkedIds.length} / {rows.length} rows checked</span>
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button disabled={busy || checkedIds.length === 0} onClick={() => void apply()}>
              {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Apply to {checkedIds.length}
            </Button>
          </div>
        </div>
      </div>
      {dialog}
    </dialog>
  )
}
