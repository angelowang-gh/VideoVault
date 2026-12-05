import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useApp } from '@/lib/store'
import { api, getThumbnailUrl, canManage } from '@/lib/api'
import { toast, withSlowHint } from './ui/toast'
import { t } from '@/lib/i18n'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { Loader2, ScanSearch, Trash2, Equal } from 'lucide-react'

// Duplicate review: side-by-side comparison per confirmed group (resolution,
// codec, duration, size, bitrate), pick the keeper, optionally pull the
// donors' tags/ratings/favorites/watch progress into it, and recycle the rest
// through the restorable trash pipeline. Host-only — the tab appears only for
// host clients with confirmed groups.

interface ResolveMigrate {
  tags: boolean
  rating: boolean
  favorite: boolean
  watch: boolean
}

function bitrateOf(size: number, duration: number | undefined): string | null {
  if (!duration || duration <= 0) return null
  const kbits = (size * 8) / duration / 1000
  if (kbits >= 1000) return `${(kbits / 1000).toFixed(1)} Mbps`
  return `${Math.round(kbits)} kbps`
}

export function DuplicatesPage() {
  const navigate = useNavigate()
  const {
    videos, scanPaths, duplicateScan, duplicateError, duplicateControlError, duplicateQueueError,
    duplicateCheckAllBusy, duplicateCheckAllError, checkAllDuplicates,
  } = useApp()
  const { confirm, dialog } = useConfirm()
  const [migrate, setMigrate] = useState<ResolveMigrate>({ tags: true, rating: true, favorite: true, watch: true })
  const [busy, setBusy] = useState(false)
  const scanning = duplicateScan?.running === true
  // The button is disabled only for what the engine would refuse outright. A
  // library snapshot still on its way is not one of those: the request waits
  // for it and goes out when it arrives, so the button stays clickable. It
  // used to be disabled by nothing but a running scan, and a click that the
  // engine could not act on yet was dropped without a word.
  const scanRefused = !scanPaths?.length ? 'Add a video folder first'
    : duplicateScan?.paused ? 'Resume the check first: Scan for duplicates does not unpause it'
    : null
  const scanBusy = scanning || duplicateCheckAllBusy
  const scanLabel = scanning ? 'Scanning…'
    : duplicateCheckAllBusy ? (duplicateScan?.generation ? 'Submitting…' : 'Waiting for the library…')
    : 'Scan for duplicates'
  const scanTitle = duplicateCheckAllError || scanRefused || (scanning
    ? 'Scanning the whole library'
    : !duplicateCheckAllBusy
      ? 'Check the whole library for identical files, ignoring the current filters'
      : duplicateScan?.generation
        ? 'Submitting a full-library check'
        : 'Waiting for the library snapshot; the check starts as soon as it arrives')
  // Everything the sidebar's status reports about the check, on the page whose
  // only button starts it: a check-all refused or cancelled used to be visible
  // in the sidebar's tooltip alone.
  const problems = [duplicateCheckAllError, duplicateControlError, duplicateQueueError, duplicateError]
    .filter((problem): problem is string => !!problem)

  // Groups come straight from the confirmed scan; members not in the loaded
  // window resolve through the batch-ids endpoint the player already uses.
  const groups = useMemo(() => duplicateScan?.groups ?? [], [duplicateScan])
  const byId = useMemo(() => new Map(videos.map(video => [video.id, video])), [videos])
  const [details, setDetails] = useState<Record<string, typeof videos[number]>>({})
  const missingIds = useMemo(() => {
    const ids = new Set<string>()
    for (const group of groups) for (const id of group) if (!byId.has(id)) ids.add(id)
    return [...ids]
  }, [groups, byId])
  useEffect(() => {
    if (missingIds.length === 0) return
    let cancelled = false
    api.getVideosByIds(missingIds)
      .then(fetched => { if (!cancelled) setDetails(current => {
        const next = { ...current }
        for (const video of fetched) next[video.id] = video
        return next
      }) })
      .catch(() => { /* comparison falls back to the loaded window */ })
    return () => { cancelled = true }
  }, [missingIds])

  // Look a member up by id: the batch fetch above is keyed by id, and a member
  // outside the grid's loaded window has no row in `byId` at all — resolving
  // through `byId.get(id)` first made every such member fall back to the
  // loading placeholder forever.
  const resolveAt = (id: string) => details[id] ?? byId.get(id)

  const resolveGroup = async (group: string[]) => {
    const [keep, ...rest] = group
    const keeper = resolveAt(keep)
    const merging = [
      migrate.tags && 'tags', migrate.rating && 'ratings', migrate.favorite && 'favorites', migrate.watch && 'watch progress',
    ].filter(Boolean).join(', ') || 'nothing'
    const ok = await confirm(
      `Keep "${keeper?.name ?? keep}" and recycle the other ${rest.length} copy(ies)?\n`
      + `Merge ${merging} into the keeper first. Recycled copies can be restored from the recycle bin.`
    )
    if (!ok) return
    setBusy(true)
    try {
      const result = await withSlowHint(
        () => api.resolveDuplicates({ keepVideoId: keep, deleteVideoIds: rest, migrate }), t('toast.slowRecycle'))
      toast(`Kept 1, recycled ${result.deleted.length} copy(ies) — restorable from the recycle bin`, 'success')
      await checkAllDuplicates()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Resolve failed', 'error')
    } finally {
      setBusy(false)
    }
  }

  if (!canManage()) return null

  return (
    <div className="flex-1 overflow-y-auto">
      {dialog}
      <div className="mx-auto max-w-5xl px-6 py-6">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-foreground">Duplicates</h2>
            <p className="text-xs text-muted-foreground">
              {groups.length > 0
                ? `${groups.length} confirmed group(s) (full SHA-256 verified). Keep one copy per group; the rest go to the recycle bin.`
                : 'No confirmed duplicate groups yet. Click "Scan for duplicates" to compare the whole library.'}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={scanBusy || !!scanRefused}
            aria-busy={scanBusy}
            title={scanTitle}
            onClick={() => checkAllDuplicates()}
          >
            {scanBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanSearch className="h-4 w-4" />}
            {scanLabel}
          </Button>
        </div>
        {problems.length > 0 && (
          <div role="alert" className="mb-3 space-y-1 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {problems.map(problem => <p key={problem}>{problem}</p>)}
          </div>
        )}
        {groups.length === 0 && !scanning ? (
          <div className="rounded-lg border border-dashed border-border p-10 text-center text-sm text-muted-foreground">
            <Equal className="mx-auto mb-2 h-6 w-6" />
            No identical files found.
          </div>
        ) : (
          <div className="space-y-6">
            {groups.map((group, index) => (
              <div key={group.join(',')} className="rounded-lg border border-border bg-surface">
                <div className="flex items-center justify-between border-b border-border px-4 py-2">
                  <span className="text-xs font-medium text-muted-foreground">Group {index + 1} · {group.length} copies</span>
                  <Button size="sm" variant="destructive" disabled={busy || group.length < 2} onClick={() => void resolveGroup(group)}>
                    <Trash2 className="mr-1 h-3.5 w-3.5" /> Keep first, recycle the rest
                  </Button>
                </div>
                <div className="grid gap-3 p-3" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(240px, 1fr))` }}>
                  {group.map(id => {
                    const video = resolveAt(id)
                    if (!video) {
                      return (
                        <div key={id} className="rounded-md border border-border p-3 text-xs text-muted-foreground">
                          <Loader2 className="mr-1 inline h-3 w-3 animate-spin" /> {id}
                        </div>
                      )
                    }
                    const bitrate = bitrateOf(video.size, video.meta.duration)
                    return (
                      <div key={id} className="rounded-md border border-border bg-background overflow-hidden">
                        <button
                          type="button"
                          onClick={() => navigate(`/video/${video.id}`)}
                          className="block w-full"
                          title="Open in the player"
                        >
                          <img
                            src={getThumbnailUrl(video.id, video.meta.cover?.version)}
                            alt=""
                            className="aspect-video w-full object-cover"
                            loading="lazy"
                          />
                        </button>
                        <div className="space-y-1 p-2 text-xs">
                          <p className="truncate font-medium text-foreground" title={video.name}>{video.name}</p>
                          <p className="truncate text-muted-foreground" title={video.path}>{video.path}</p>
                          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
                            {video.meta.resolution && <span>{video.meta.resolution}</span>}
                            {video.meta.codec && <span>{video.meta.codec}</span>}
                            {video.meta.duration ? <span>{formatMinutes(video.meta.duration)}</span> : null}
                            <span>{formatBytes(video.size)}</span>
                            {bitrate && <span>{bitrate}</span>}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-4 py-2 text-xs text-muted-foreground">
                  <span>Merge into the keeper:</span>
                  {([['tags', 'tags'], ['rating', 'rating'], ['favorite', 'favorite'], ['watch', 'watch progress']] as const).map(([key, label]) => (
                    <label key={key} className="flex items-center gap-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={migrate[key]}
                        onChange={event => setMigrate(current => ({ ...current, [key]: event.target.checked }))}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function formatBytes(size: number): string {
  if (size >= 1024 * 1024 * 1024) return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${Math.round(size / 1024)} KB`
}

function formatMinutes(duration: number): string {
  const minutes = Math.floor(duration / 60)
  const seconds = Math.round(duration % 60)
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}
