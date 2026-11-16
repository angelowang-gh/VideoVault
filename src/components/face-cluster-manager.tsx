import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, isLocalClient } from '@/lib/api'
import { useApp } from '@/lib/store'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { useReviewedFaceMerge } from './face-merge-review'
import { cn } from '@/lib/utils'
import type { FaceCatalogEntry, FaceClusterInfo, SimilarClusterInfo } from '@/lib/types'
import { RefreshCw, UserMinus, UserX, X } from 'lucide-react'

// Every face of one person group in a selectable grid: move faces to another
// person (or split them into a new group) and mark false positives. This is
// what replaces the old all-or-nothing "delete the whole group" repair flow.
export function FaceClusterManager({ cluster, onClose }: { cluster: FaceClusterInfo; onClose: () => void }) {
  const { faceClusters, refreshFaces, mergeFaceClusters: commitMerge } = useApp()
  const { confirm, dialog } = useConfirm()
  const { mergeFaceClusters, dialog: mergeDialog } = useReviewedFaceMerge(commitMerge)
  const [faces, setFaces] = useState<FaceCatalogEntry[] | null>(null)
  const [similar, setSimilar] = useState<SimilarClusterInfo[] | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [engine, setEngine] = useState<string>('')
  const dialogRef = useRef<HTMLDialogElement>(null)

  const loadFaces = () => {
    api.getClusterFaces(cluster.id)
      .then(data => {
        setFaces(data.faces)
        setEngine(data.engine)
        setSelected(previous => new Set([...previous].filter(id => data.faces.some(face => face.id === id))))
      })
      .catch(err => {
        toast(`Could not load faces: ${(err as Error).message}`, 'error')
        setFaces([])
      })
  }

  const loadSimilar = () => {
    api.getSimilarClusters(cluster.id)
      .then(data => setSimilar(data.clusters))
      .catch(() => setSimilar([]))
  }

  useEffect(() => {
    loadFaces()
    loadSimilar()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cluster.id])

  useEffect(() => {
    const element = dialogRef.current!
    element.showModal()
    return () => element.close()
  }, [])

  const toggle = (faceId: string) => {
    setSelected(previous => {
      const next = new Set(previous)
      if (next.has(faceId)) next.delete(faceId)
      else next.add(faceId)
      return next
    })
  }

  const runForSelection = async (label: string, action: (faceIds: string[]) => Promise<void>) => {
    const faceIds = [...selected]
    if (faceIds.length === 0 || busy) return
    setBusy(true)
    try {
      await action(faceIds)
      await refreshFaces()
      loadFaces()
    } catch (err) {
      toast(`${label} failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const moveTo = async (target: { clusterId?: string; newClusterName?: string }) => {
    await runForSelection('Move', faceIds => api.moveFaces(faceIds, target).then(result => {
      toast(`${result.moved} face(s) moved to "${result.name}"`, 'success')
      setSelected(new Set())
    }))
  }

  const markFalsePositive = async () => {
    const faceIds = [...selected]
    const ok = await confirm(
      `Mark ${faceIds.length} face(s) as false positives?\nThey are removed from "${cluster.name}" and remembered, so re-analysis will not re-add the same wrong detections.`
    )
    if (!ok) return
    setBusy(true)
    try {
      let removed = 0
      const failed: string[] = []
      for (const faceId of faceIds) {
        try {
          // Each removal is irreversible, so the server wants the scope it
          // reported for this face (and whether it is suppressed).
          const impact = await api.getFaceDeleteImpact(faceId, true)
          await api.deleteFace(faceId, true, impact.previewToken)
          removed++
        } catch (err) {
          // Keep going so one bad row cannot block the rest, but never report
          // a partial run as an unqualified success (LAN clients get 403 here).
          failed.push(faceId)
          console.error('[face] could not mark false positive:', faceId, err)
        }
      }
      await refreshFaces()
      loadFaces()
      // Keep only the failed rows selected so one click retries exactly them.
      setSelected(new Set(failed))
      if (failed.length > 0) {
        toast(`${removed} face(s) removed, ${failed.length} failed — the failed rows are still selected for a retry`, 'error')
      } else {
        toast(`${removed} face(s) removed and marked as false positives`, 'success')
      }
    } finally {
      setBusy(false)
    }
  }

  // Borderline merges the auto-join missed: absorbing a similar group folds
  // its whole identity into this one. Each action here also anchors this
  // group, so future detections claim it at the higher similarity bar.
  const mergeIn = async (other: SimilarClusterInfo) => {
    if (busy) return
    setBusy(true)
    try {
      if (!await mergeFaceClusters(other.id, cluster.id)) return
      loadFaces()
      loadSimilar()
      toast('Merge completed — details saved in Merge history', 'success')
    } catch (err) {
      toast(`Merge failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const excludeSimilar = async (other: SimilarClusterInfo) => {
    const ok = await confirm(
      `Mark "${other.name}" and "${cluster.name}" as different people?\nThe pair is remembered and never suggested again.`
    )
    if (!ok) return
    setBusy(true)
    try {
      await api.excludeMergeSuggestion(cluster.id, other.id)
      setSimilar(previous => previous ? previous.filter(entry => entry.id !== other.id) : previous)
    } catch (err) {
      toast(`Could not exclude the pair: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  // Absorb the whole group into a target the user picks: unlike moving the
  // selected faces one batch at a time, this carries the entire identity
  // (including faces from unloaded folders) in one step and the target keeps
  // its name.
  const mergeInto = async (targetId: string) => {
    const target = faceClusters.find(candidate => candidate.id === targetId)
    if (!target || busy) return
    setBusy(true)
    try {
      if (!await mergeFaceClusters(cluster.id, targetId)) return
      toast('Merge completed — details saved in Merge history', 'success')
      onClose()
    } catch (err) {
      toast(`Merge failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const selectAll = () => {
    setSelected(previous => new Set(faces?.map(face => face.id) ?? [...previous]))
  }

  const clearSelection = () => setSelected(new Set())

  // The split target picker offers every other group plus "new group"; named
  // people first so real names are easy to find.
  const isUnnamed = (name: string) => /^Person\s+\d+$/i.test(name)
  const others = faceClusters
    .filter(candidate => candidate.id !== cluster.id)
    .sort((a, b) => {
      const ua = isUnnamed(a.name) ? 1 : 0
      const ub = isUnnamed(b.name) ? 1 : 0
      if (ua !== ub) return ua - ub
      return a.name.localeCompare(b.name, undefined, { numeric: true })
    })

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-label={`Manage faces of ${cluster.name}`}
      onCancel={event => { event.preventDefault(); if (!busy) onClose() }}
      onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-4xl overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="flex h-[80dvh] flex-col" onClick={event => event.stopPropagation()}>
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <img src={cluster.repFaceUrl} alt="" className="h-10 w-10 shrink-0 rounded-full border border-border object-cover" />
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold">{cluster.name}</h3>
              <p className="text-xs text-muted-foreground">
                {faces ? `${faces.length} face(s)` : 'loading…'}
                {engine && engine !== 'faceapi' ? ' · server engine' : ' · legacy browser engine'}
                {selected.size > 0 && ` · ${selected.size} selected`}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Close face manager"
            className="rounded-md p-1.5 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2">
          <select
            aria-label="Merge this person into another person"
            value=""
            disabled={busy || others.length === 0}
            onChange={event => {
              const value = event.target.value
              if (!value) return
              void mergeInto(value)
            }}
            className="h-8 rounded-md border border-border bg-surface px-2 text-xs disabled:opacity-50"
          >
            <option value="">Merge this person into…</option>
            {others.map(candidate => (
              <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
            ))}
          </select>
          <select
            aria-label="Move selected faces to another person"
            value=""
            disabled={selected.size === 0 || busy}
            onChange={event => {
              const value = event.target.value
              if (!value) return
              if (value === '__new__') void moveTo({})
              else void moveTo({ clusterId: value })
            }}
            className="h-8 rounded-md border border-border bg-surface px-2 text-xs disabled:opacity-50"
          >
            <option value="">Move {selected.size || ''} selected to…</option>
            <option value="__new__">New person (split out)</option>
            {others.map(candidate => (
              <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
            ))}
          </select>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || !faces || faces.length === 0 || selected.size === faces.length}
            onClick={selectAll}
          >
            Select all
          </Button>
          {selected.size > 0 && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={clearSelection}>
              Clear ({selected.size})
            </Button>
          )}
          {/* The server gates this on host-level access; a LAN client would
              only get 403 for every face, so do not offer the action at all. */}
          {isLocalClient && (
            <Button variant="outline" size="sm" disabled={selected.size === 0 || busy} onClick={() => void markFalsePositive()}>
              <UserMinus className="mr-1 h-3.5 w-3.5" />
              Mark false positive{selected.size > 0 ? ` (${selected.size})` : ''}
            </Button>
          )}
          <Button variant="ghost" size="sm" disabled={busy} onClick={loadFaces}>
            <RefreshCw className="mr-1 h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin p-4">
          {similar !== null && similar.length > 0 && (
            <div className="mb-4 rounded-lg border border-primary/30 bg-background/50 p-3">
              <p className="text-xs font-semibold text-foreground">Possibly the same person ({similar.length})</p>
              <p className="mt-0.5 text-[10px] text-muted-foreground">
                Closest groups by face similarity, above the suggestion floor — merge fixes a split; "not the same" never suggests it again.
              </p>
              <div className="mt-2 flex gap-2 overflow-x-auto pb-1">
                {similar.map(other => (
                  <div key={other.id} className="flex w-36 shrink-0 flex-col items-center gap-1.5 rounded-lg border border-border p-2">
                    <img src={other.faceUrl} alt="" loading="lazy" className="h-12 w-12 rounded-full border border-border object-cover" />
                    <span className="w-full truncate text-center text-[11px] font-medium text-foreground" title={other.name}>{other.name}</span>
                    <span className="text-[10px] text-muted-foreground">
                      similarity {other.similarity.toFixed(3)} · {other.videoCount} video(s)
                    </span>
                    <div className="flex items-center gap-1">
                      <Button variant="ghost" size="sm" className="h-6 px-1.5 text-[10px]" disabled={busy} title="Never suggest merging these two" onClick={() => void excludeSimilar(other)}>
                        <UserX className="h-3 w-3" />
                        Not same
                      </Button>
                      <Button variant="outline" size="sm" className="h-6 px-1.5 text-[10px]" disabled={busy} onClick={() => void mergeIn(other)}>
                        Merge in
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {faces === null ? (
            <p className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
              <span className="h-4 w-4 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              Loading faces…
            </p>
          ) : faces.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">No faces left in this group.</p>
          ) : (
            <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8">
              {faces.map(face => {
                const isSelected = selected.has(face.id)
                return (
                  <button
                    key={face.id}
                    type="button"
                    onClick={() => toggle(face.id)}
                    aria-pressed={isSelected}
                    title={`${face.videoName ?? face.videoId}${isSelected ? ' (selected)' : ''}`}
                    className={cn(
                      'flex flex-col items-center gap-1.5 rounded-lg border p-2 transition-smooth',
                      isSelected ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/50'
                    )}
                  >
                    <img
                      src={face.thumbUrl}
                      alt=""
                      loading="lazy"
                      className={cn('h-16 w-16 rounded-full border-2 object-cover', isSelected ? 'border-primary' : 'border-transparent')}
                    />
                    <span className="w-full truncate text-center text-[10px] text-muted-foreground">{face.videoName ?? ''}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>
      {dialog}
      {mergeDialog}
    </dialog>,
    document.body,
  )
}
