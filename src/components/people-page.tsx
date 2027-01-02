import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useApp } from '@/lib/store'
import { api, isLocalClient } from '@/lib/api'
import { usePoll } from '@/lib/use-poll'
import { Pencil, Check, X, Users, User, Film, Merge, RefreshCw, Sparkles, Wand2, UserX, LayoutGrid, ChevronDown, ChevronRight, Trash2, Loader2 } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { cn } from '@/lib/utils'
import { RenameMergeConfirmDialog, findSameNameClusters } from './person-rename-merge'
import { FaceEnginePanel } from './face-engine-panel'
import { FaceClusterManager } from './face-cluster-manager'
import { FACE_MERGE_UNDO_HELP, FaceMergeImpactList, useFaceMergeReview, useReviewedFaceMerge } from './face-merge-review'
import type { FaceClusterInfo, FaceMergePerson, FaceMergeSuggestion, FaceMergeSuggestionsResult, ClusterNameSuggestion, ClusterNameSuggestionsResult, OrphanCleanupCandidate, OrphanCleanupReport, FaceMergeHistoryEntry } from '@/lib/types'

const CONFIDENCE_LABELS: Record<ClusterNameSuggestion['confidence'], string> = {
  high: 'high confidence',
  medium: 'medium confidence',
  low: 'low confidence',
}

const isAutoName = (name: string) => /^Person\s+\d+$/i.test(name)

// Named people first (alphabetical); auto-generated "Person N" placeholders
// last (numerical).
function sortPeople(a: FaceClusterInfo, b: FaceClusterInfo): number {
  const ua = isAutoName(a.name) ? 1 : 0
  const ub = isAutoName(b.name) ? 1 : 0
  if (ua !== ub) return ua - ub
  return a.name.localeCompare(b.name, undefined, { numeric: true })
}

// Three buckets keep the page browsable at library scale:
// - identified: people the user actually named — their own collapsible card
//   at the top, so the curated set never drowns in auto-generated names.
// - unnamed: auto-named "Person N" groups with faces from several detections —
//   the main grid, i.e. the pool still to review.
// - unconfirmed: a single face from a single video is not a "person" yet; it
//   stays one click away in the collapsed section.
function splitPeople(clusters: FaceClusterInfo[]): { identified: FaceClusterInfo[]; unnamed: FaceClusterInfo[]; unconfirmed: FaceClusterInfo[] } {
  const identified: FaceClusterInfo[] = []
  const unnamed: FaceClusterInfo[] = []
  const unconfirmed: FaceClusterInfo[] = []
  for (const cluster of clusters) {
    if (!isAutoName(cluster.name)) identified.push(cluster)
    else if (cluster.faceCount >= 2) unnamed.push(cluster)
    else unconfirmed.push(cluster)
  }
  return { identified, unnamed, unconfirmed }
}

// A collapsible, page-rendered group of person cards. Rendering in pages of
// 300 keeps thousands of thumbnails from freezing the page.
function PersonSection({ title, hint, clusters, expanded, onToggle, renderCard }: {
  title: string
  hint: string
  clusters: FaceClusterInfo[]
  expanded: boolean
  onToggle: () => void
  renderCard: (cluster: FaceClusterInfo) => ReactNode
}) {
  const [shown, setShown] = useState(300)
  if (clusters.length === 0) return null
  const page = clusters.slice(0, shown)
  return (
    <section className="rounded-xl border border-border bg-card/50">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-4 py-3 text-left"
      >
        {expanded
          ? <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
          : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
        <span className="text-sm font-medium text-foreground">{title}</span>
        <span className="text-xs text-muted-foreground">{clusters.length}</span>
        <span className="ml-2 truncate text-[11px] text-muted-foreground/70">{hint}</span>
      </button>
      {expanded && (
        <div className="border-t border-border px-4 pb-4 pt-3">
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(132px, 1fr))' }}
          >
            {page.map(renderCard)}
          </div>
          {shown < clusters.length && (
            <div className="mt-3 text-center">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShown(v => v + 300)}
              >
                Show more ({clusters.length - shown} left)
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function PeoplePage({ onSelectCluster }: { onSelectCluster: (id: string) => void }) {
  const { faceClusters } = useApp()
  const [editMode, setEditMode] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [showNameIdeas, setShowNameIdeas] = useState(false)
  const [showIdentified, setShowIdentified] = useState(true)
  const [showUnconfirmed, setShowUnconfirmed] = useState(false)
  const [showMergeHistory, setShowMergeHistory] = useState(false)
  const [managing, setManaging] = useState<FaceClusterInfo | null>(null)
  const { identified, unnamed, unconfirmed } = splitPeople(faceClusters)

  // The unnamed pool is unbounded (one card per unconfirmed face), while the
  // collapsible sections already page themselves. Window the pool grid the
  // same way the video grid does, so a large library does not mount thousands
  // of avatar cards at once.
  const unnamedList = useMemo(() => [...unnamed].sort(sortPeople), [unnamed])
  const scrollRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const [gridWidth, setGridWidth] = useState(0)
  useEffect(() => {
    const el = gridRef.current
    if (!el) return
    setGridWidth(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => setGridWidth(Math.round(entries[0]?.contentRect.width ?? el.clientWidth)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  // Same 132px minimum column as the CSS grid below; the gap is 12px.
  const gridCols = Math.max(1, Math.floor((gridWidth + 12) / 144))
  const poolVirtualizer = useVirtualizer({
    count: Math.ceil(unnamedList.length / gridCols),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 190,
    overscan: 4,
  })

  const renderCard = (cluster: FaceClusterInfo) => (
    <PersonCard
      key={cluster.id}
      cluster={cluster}
      editMode={editMode}
      editing={editingId === cluster.id}
      onStartEdit={() => setEditingId(cluster.id)}
      onStopEdit={() => setEditingId(null)}
      onOpen={() => onSelectCluster(cluster.id)}
      onManage={() => setManaging(cluster)}
    />
  )

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">People</h2>
          <span className="text-xs text-muted-foreground">{identified.length + unnamed.length}</span>
          {identified.length > 0 && (
            <span className="text-[10px] text-muted-foreground/70">{identified.length} identified</span>
          )}
          {unconfirmed.length > 0 && (
            <span className="text-[10px] text-muted-foreground/70">{unconfirmed.length} unconfirmed</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant={showNameIdeas ? 'default' : 'outline'}
            size="sm"
            aria-expanded={showNameIdeas}
            onClick={() => { setShowNameIdeas(!showNameIdeas); setShowSuggestions(false); setEditMode(false); setEditingId(null) }}
          >
            <Sparkles className="mr-1 h-3.5 w-3.5" />
            AI Name Suggestions
          </Button>
          <Button
            variant={showSuggestions ? 'default' : 'outline'}
            size="sm"
            aria-expanded={showSuggestions}
            onClick={() => { setShowSuggestions(!showSuggestions); setShowNameIdeas(false); setEditMode(false); setEditingId(null) }}
          >
            <Merge className="mr-1 h-3.5 w-3.5" />
            Merge Suggestions
          </Button>
          {faceClusters.length > 0 && (
            <Button
              variant={editMode ? 'default' : 'outline'}
              size="sm"
              onClick={() => { setEditMode(!editMode); setEditingId(null); setShowNameIdeas(false); setShowSuggestions(false) }}
            >
              <Pencil className="h-3.5 w-3.5 mr-1" />
              {editMode ? 'Done' : 'Edit'}
            </Button>
          )}
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto scrollbar-thin p-6">
        <div className="mb-3 flex justify-end">
          <Button variant={showMergeHistory ? 'default' : 'outline'} size="sm" aria-expanded={showMergeHistory} aria-controls="face-merge-history" onClick={() => setShowMergeHistory(value => !value)}>
            Merge history
          </Button>
        </div>
        {showMergeHistory && <MergeHistoryPanel />}
        <FaceEnginePanel className="mb-6" />
        {showSuggestions && <MergeSuggestions />}
        {showNameIdeas && <NameSuggestionsPanel />}
        {faceClusters.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <Users className="h-8 w-8" />
            <p className="text-sm">No faces detected yet</p>
          </div>
        ) : (
          <div className="space-y-6">
            <PersonSection
              title="Identified people"
              hint="named people you confirmed — separate from the unnamed pool"
              clusters={[...identified].sort(sortPeople)}
              expanded={showIdentified}
              onToggle={() => setShowIdentified(v => !v)}
              renderCard={renderCard}
            />
            <div ref={gridRef} style={{ height: poolVirtualizer.getTotalSize(), position: 'relative' }}>
              {poolVirtualizer.getVirtualItems().map(virtualRow => {
                const start = virtualRow.index * gridCols
                const rowClusters = unnamedList.slice(start, start + gridCols)
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    ref={poolVirtualizer.measureElement}
                    className="grid gap-3 pb-3"
                    style={{
                      gridTemplateColumns: 'repeat(auto-fill, minmax(132px, 1fr))',
                      position: 'absolute', top: 0, left: 0, width: '100%',
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    {rowClusters.map(renderCard)}
                  </div>
                )
              })}
            </div>
            <PersonSection
              title="Unconfirmed faces"
              hint="one detection in one video, not yet matched to anyone — they merge in as the library grows"
              clusters={[...unconfirmed].sort(sortPeople)}
              expanded={showUnconfirmed}
              onToggle={() => setShowUnconfirmed(v => !v)}
              renderCard={renderCard}
            />
            {unconfirmed.length > 0 && <OrphanCleanupPanel orphanCount={unconfirmed.length} />}
          </div>
        )}
      </div>
      {/* key: one dialog instance per cluster, so opening another group's
          manager while one is open remounts instead of re-rendering the old
          instance with new props — its local state belongs to the previous
          cluster. */}
      {managing && <FaceClusterManager key={managing.id} cluster={managing} onClose={() => setManaging(null)} />}
    </div>
  )
}

function MergeHistoryPanel() {
  const { faceClusters, refreshFaces, refreshVideos, refreshPersons } = useApp()
  const { confirm, dialog } = useConfirm()
  const [records, setRecords] = useState<FaceMergeHistoryEntry[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [undoing, setUndoing] = useState<string | null>(null)
  const requestVersion = useRef(0)
  const undoLock = useRef(false)

  const load = useCallback(async (offset = 0, clearError = true) => {
    const version = ++requestVersion.current
    setLoading(true)
    if (clearError) setError('')
    try {
      const result = await api.getFaceMergeHistory(offset)
      if (version !== requestVersion.current) return
      setRecords(previous => offset === 0 ? result.records : [...previous, ...result.records])
      setHasMore(result.hasMore)
    } catch (err) {
      if (version === requestVersion.current) setError(previous => [previous, `History refresh failed: ${(err as Error).message}`].filter(Boolean).join(' '))
    } finally {
      if (version === requestVersion.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    return () => { ++requestVersion.current }
  }, [faceClusters, load])

  const undo = async (entry: FaceMergeHistoryEntry) => {
    if (undoLock.current || loading || !entry.canUndo) return
    undoLock.current = true
    setUndoing(entry.id)
    try {
      const directions = entry.merges.map(merge => `${merge.source.name} → ${merge.target.name}`).join('\n')
      const ok = await confirm(`Undo this entire merge record?\n${directions}\nRestore the original albums and face ownership, including unloaded folders, plus any person labels changed by this merge. No faces, videos or images are deleted and no re-analysis is triggered. The server will check for conflicting changes.`)
      if (!ok) return
      setError('')
      await api.undoFaceMerge(entry.id)
      await Promise.all([refreshFaces(), refreshPersons(), ...(entry.personUpdates > 0 ? [refreshVideos()] : [])])
      await load()
      toast('Merge undone — albums and person metadata restored', 'success')
    } catch (err) {
      setError(`Undo failed: ${(err as Error).message}. History has been refreshed; review availability before trying again.`)
      await load(0, false)
    } finally {
      undoLock.current = false
      setUndoing(null)
    }
  }

  return (
    <section id="face-merge-history" aria-label="Merge history" className="mb-6 rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">Merge history</h3>
        <Button variant="outline" size="sm" disabled={loading || !!undoing} onClick={() => void load()}>Refresh</Button>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{FACE_MERGE_UNDO_HELP} History includes unloaded folders; older merges made before this feature are unavailable. Undo restores both albums and their person metadata, not just the visible folder.</p>
      {error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{error}</p>}
      {loading && <p role="status" className="mt-3 text-sm text-muted-foreground">Loading merge history…</p>}
      {!loading && !error && records.length === 0 && <p className="mt-3 text-sm text-muted-foreground">No recorded merges yet.</p>}
      <div className="mt-3 space-y-3">
        {records.map(entry => (
          <article key={entry.id} className="rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <time dateTime={new Date(entry.createdAt).toISOString()} className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString()}</time>
              {entry.canUndo && entry.undoneAt === null && <Button variant="outline" size="sm" disabled={loading || !!undoing} onClick={() => void undo(entry)}>{undoing === entry.id ? 'Please wait…' : 'Undo'}</Button>}
            </div>
            <p className="mt-2 text-sm">{entry.merges.length} merge pair(s) · {entry.personUpdates} video person-label update(s)</p>
            {entry.undoneAt !== null ? <p className="mt-1 text-xs text-muted-foreground">Undone {new Date(entry.undoneAt).toLocaleString()}</p>
              : entry.conflict ? <p className="mt-1 break-words text-xs text-destructive">Undo unavailable: {entry.conflict}</p>
                : !entry.canUndo && <p className="mt-1 text-xs text-muted-foreground">Undo unavailable — relevant records have changed.</p>}
            <details className="mt-2">
              <summary className="cursor-pointer break-words text-sm">{entry.merges.map(merge => `${merge.source.name} → ${merge.target.name}`).join('; ')} — historical affected counts</summary>
              <div className="mt-2"><FaceMergeImpactList merges={entry.merges} /></div>
            </details>
          </article>
        ))}
      </div>
      {hasMore && <Button variant="outline" size="sm" className="mt-3" disabled={loading || !!undoing} onClick={() => void load(records.length)}>Load more (20 at a time)</Button>}
      {dialog}
    </section>
  )
}

function OrphanCleanupPanel({ orphanCount }: { orphanCount: number }) {
  const { scanPaths, refreshFaces, mergeFaceClusters: commitMerge } = useApp()
  const { confirm, dialog } = useConfirm()
  const { review: reviewMerge, dialog: mergeDialog, mergeFaceClusters } = useReviewedFaceMerge(commitMerge)
  const [expanded, setExpanded] = useState(false)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ paths: string[]; revision: number; data?: OrphanCleanupReport; error?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [reviewShown, setReviewShown] = useState(10)

  useEffect(() => {
    if (!expanded) return
    let cancelled = false
    const scope = { paths: scanPaths, revision }
    api.getOrphanCleanup()
      .then(data => { if (!cancelled) setResult({ ...scope, data }) })
      .catch(err => { if (!cancelled) setResult({ ...scope, error: (err as Error).message }) })
    return () => { cancelled = true }
  }, [expanded, scanPaths, revision])

  const current = result?.paths === scanPaths && result.revision === revision ? result : null
  const report = current?.data
  const review = report?.review ?? []

  const mergeAll = async () => {
    if (!report || busy) return
    const pairs = report.merges.map(candidate => ({ orphanId: candidate.orphanId, targetId: candidate.targetId }))
    if (pairs.length === 0) return
    setBusy(true)
    setMessage(null)
    try {
      const outcome = await reviewMerge(() => api.previewOrphanMerge(pairs), token => api.mergeOrphans(pairs, token))
      if (outcome === null) return
      await refreshFaces()
      setMessage(`Merged ${outcome.merged} fragment(s); ${outcome.skipped.length} skipped (changed since the scan)`)
      setReviewShown(10)
      setRevision(value => value + 1)
    } catch (err) {
      toast(`Bulk merge failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const mergeOne = async (candidate: OrphanCleanupCandidate) => {
    if (busy) return
    setBusy(true)
    try {
      if (!await mergeFaceClusters(candidate.orphanId, candidate.targetId)) return
      setMessage('Fragment merged — details saved in Merge history')
      setRevision(value => value + 1)
    } catch (err) {
      toast(`Merge failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const excludePair = async (candidate: OrphanCleanupCandidate) => {
    if (busy) return
    const ok = await confirm(
      `Mark this fragment and "${candidate.targetName}" as different people?\nThe pair is remembered and never suggested again.`
    )
    if (!ok) return
    setBusy(true)
    try {
      await api.excludeMergeSuggestion(candidate.orphanId, candidate.targetId)
      setRevision(value => value + 1)
    } catch (err) {
      toast(`Could not exclude the pair: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const purge = async () => {
    if (!report || busy) return
    const ids = report.unmatchedIds
    if (ids.length === 0) return
    setBusy(true)
    setMessage(null)
    try {
      // Re-check against the server before naming a blast radius: the scan
      // report may be a few seconds old, and the purge only accepts the
      // scope its preview reported.
      const preview = await api.previewOrphanPurge(ids)
      if (preview.clusters === 0) {
        setMessage('Nothing to delete — those fragments changed since the scan')
        return
      }
      const ok = await confirm(
        `Delete ${preview.clusters} unmatched fragment(s) (${preview.faces} face${preview.faces === 1 ? '' : 's'})?\nOnly single-face, auto-named groups that matched no established person are deleted; their videos stay analyzed (Re-analyze all can rebuild them). This cannot be undone.`,
      )
      if (!ok) return
      const outcome = await api.purgeOrphans(ids, preview.previewToken)
      await refreshFaces()
      setMessage(`Deleted ${outcome.purged} fragment(s); ${outcome.skipped.length} skipped (changed since the scan)`)
      setRevision(value => value + 1)
    } catch (err) {
      toast(`Delete failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-label="Orphan cleanup" className="rounded-xl border border-border bg-card/50">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => { setExpanded(!expanded); setMessage(null) }}
        className="flex w-full items-center gap-2 px-4 py-3 text-left"
      >
        {expanded
          ? <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
          : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
        <span className="text-sm font-medium text-foreground">Orphan cleanup</span>
        <span className="text-xs text-muted-foreground">{orphanCount}</span>
        <span className="ml-2 truncate text-[11px] text-muted-foreground/70">
          attach or delete single-face fragments that never matched anyone — runs a one-off whole-library comparison
        </span>
      </button>
      {expanded && (
        <div className="border-t border-border px-4 pb-4 pt-3">
          {message && <p role="status" className="mb-2 text-sm text-primary">{message}</p>}
          {!current ? (
            <p role="status" className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
              <span className="h-4 w-4 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              Comparing {orphanCount} fragment(s) against every established person…
            </p>
          ) : current.error ? (
            <div className="py-3">
              <p role="alert" className="text-sm text-destructive">Could not analyze fragments: {current.error}</p>
              <Button variant="outline" size="sm" className="mt-2" onClick={() => setRevision(value => value + 1)}>Retry</Button>
            </div>
          ) : report && (
            <>
              <p className="text-xs text-muted-foreground">
                {report.totals.orphans} fragment(s): {report.totals.mergeHigh} high-confidence · {report.totals.mergeName} name-verified · {report.totals.review} to review · {report.totals.unmatched} unmatched
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {report.merges.length > 0 && (
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => void mergeAll()}>
                    <Merge className="mr-1 h-3.5 w-3.5" />
                    {busy ? 'Reviewing…' : `Review ${report.merges.length} suggested merge pair(s)`}
                  </Button>
                )}
                {report.unmatchedIds.length > 0 && isLocalClient && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void purge()}>
                    <Trash2 className="mr-1 h-3.5 w-3.5" />
                    Delete {report.totals.unmatched} unmatched
                  </Button>
                )}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setMessage(null); setReviewShown(10); setRevision(value => value + 1) }}>
                  <RefreshCw className={cn('mr-1 h-3.5 w-3.5', !current && 'animate-spin')} />
                  Re-scan
                </Button>
              </div>
              {review.length > 0 && (
                <div className="mt-3 space-y-2">
                  <p className="text-xs text-muted-foreground">
                    Borderline matches — similarity alone does not decide these; check the faces before merging.
                  </p>
                  {review.slice(0, reviewShown).map(candidate => (
                    <div key={candidate.orphanId} className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background/50 p-2.5">
                      <img src={candidate.faceUrl} alt="" loading="lazy" className="h-11 w-11 shrink-0 rounded-full border border-border object-cover" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-foreground" title={candidate.videoName}>
                          {candidate.videoName || 'unknown video'}
                        </p>
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground" title={candidate.targetName}>
                          → {candidate.targetName} · similarity {candidate.similarity.toFixed(3)} · {candidate.targetVideoCount} video(s)
                        </p>
                      </div>
                      <img src={candidate.targetFaceUrl} alt="" loading="lazy" className="h-11 w-11 shrink-0 rounded-full border border-border object-cover" />
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button variant="ghost" size="sm" disabled={busy} title="Never suggest merging these two" onClick={() => void excludePair(candidate)}>
                          <UserX className="mr-1 h-3.5 w-3.5" />
                          Not the same
                        </Button>
                        <Button variant="outline" size="sm" disabled={busy} onClick={() => void mergeOne(candidate)}>
                          Merge
                        </Button>
                      </div>
                    </div>
                  ))}
                  {reviewShown < review.length && (
                    <div className="text-center">
                      <Button variant="outline" size="sm" onClick={() => setReviewShown(v => v + 10)}>
                        Show more ({review.length - reviewShown} left)
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {dialog}
      {mergeDialog}
    </section>
  )
}

function MergeSuggestions() {
  const { scanPaths, mergeFaceClusters: commitMerge } = useApp()
  const { confirm, dialog } = useConfirm()
  const { mergeFaceClusters, dialog: mergeDialog } = useReviewedFaceMerge(commitMerge)
  const [result, setResult] = useState<{
    data?: FaceMergeSuggestionsResult
    error?: string
  } | null>(null)
  // Pages beyond the first 20 pairs, appended by "Load more"; a dismissed pair
  // shrinks the server-side total, so accumulated length stays a valid offset.
  const [extraPages, setExtraPages] = useState<FaceMergeSuggestion[]>([])
  const [loadingMore, setLoadingMore] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [selected, setSelected] = useState<FaceMergeSuggestion | null>(null)
  const [message, setMessage] = useState<{ paths: string[]; text: string } | null>(null)

  // Manual trigger by design: the pairwise suggestion scan is quadratic in the
  // cluster count, so it must not run just because the page mounted or the
  // face pipeline touched its state — every new cluster would re-trigger a
  // full recompute while thousands of videos are still queued. The server
  // answers instantly with its last snapshot and computing:true while its
  // chunked background scan grinds; poll until the fresh page lands.
  // `keepSelection` is for the polling call below: it refreshes the page data
  // without dismissing the merge confirmation the user is reading (the poll
  // used to null the selection every two seconds).
  const fetchSuggestions = useCallback(async (keepSelection = false) => {
    if (!keepSelection) {
      setSelected(null)
      setExtraPages([])
    }
    setRefreshing(true)
    try {
      const data = await api.getFaceMergeSuggestions()
      setResult({ data })
    } catch (err) {
      setResult({ error: (err as Error).message })
    } finally {
      setRefreshing(false)
    }
  }, [])
  // While the server is still grinding, keep asking for the fresh page — but
  // only while somebody is looking at it.
  usePoll(() => { void fetchSuggestions(true) }, 2000, { enabled: result?.data?.computing === true })

  const suggestions = result?.data?.suggestions ?? []
  const shown = [...suggestions, ...extraPages]
  // A poll replaces every suggestion object, so identity cannot hold the open
  // confirmation together — match the pair instead. Dismissing is reserved for
  // a pair that actually left the list (merged, excluded or no longer similar).
  const selectedKey = selected ? `${selected.left.id}:${selected.right.id}` : null
  const activeSelection = selectedKey
    ? shown.find(entry => `${entry.left.id}:${entry.right.id}` === selectedKey) ?? null
    : null
  const remaining = result?.data ? result.data.total - shown.length : 0
  const computing = result?.data?.computing ?? false

  const loadMore = async () => {
    if (!result?.data || loadingMore || computing) return
    setLoadingMore(true)
    try {
      const data = await api.getFaceMergeSuggestions(shown.length)
      setExtraPages(pages => [...pages, ...data.suggestions])
    } catch (err) {
      toast(`Could not load more suggestions: ${(err as Error).message}`, 'error')
    } finally {
      setLoadingMore(false)
    }
  }

  const excludePair = async (suggestion: FaceMergeSuggestion) => {
    const ok = await confirm(`Mark "${suggestion.left.name}" and "${suggestion.right.name}" as different people?\nThe pair is remembered and never suggested again. Merging stays possible through Edit on the People page.`)
    if (!ok) return
    try {
      await api.excludeMergeSuggestion(suggestion.left.id, suggestion.right.id)
      setMessage({ paths: scanPaths, text: `Marked "${suggestion.left.name}" and "${suggestion.right.name}" as different people` })
      void fetchSuggestions()
    } catch (err) {
      toast(`Could not exclude the pair: ${(err as Error).message}`, 'error')
    }
  }

  const confirmMerge = async (sourceId: string, targetId: string) => {
    if (!await mergeFaceClusters(sourceId, targetId)) return
    setSelected(null)
    setMessage({ paths: scanPaths, text: 'Merge completed — details saved in Merge history' })
    void fetchSuggestions()
  }

  return (
    <section aria-label="People merge suggestions" className="mb-6 rounded-xl border border-primary/30 bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Possibly the same person</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">Compares faces from loaded folders only; suggestions are not identity claims and nothing merges automatically. The comparison is expensive on large libraries, so it runs when asked — not on every page load.</p>
        </div>
        <Button variant="ghost" size="sm" disabled={refreshing} onClick={() => { setMessage(null); void fetchSuggestions() }}>
          <RefreshCw className={cn('mr-1 h-3.5 w-3.5', refreshing && 'animate-spin')} />
          Scan / Re-check
        </Button>
      </div>
      {message?.paths === scanPaths && <p role="status" className="mt-3 text-sm text-primary">{message.text}</p>}
      {!result ? (
        <div className="py-5">
          <p className="text-sm text-muted-foreground">Not scanned yet. Comparing every pair of people is expensive on large libraries and runs in the background; click "Scan" to start it.</p>
          <Button variant="outline" size="sm" className="mt-3" disabled={refreshing} onClick={() => void fetchSuggestions()}>
            <RefreshCw className={cn('mr-1 h-3.5 w-3.5', refreshing && 'animate-spin')} />
            Scan for merge suggestions
          </Button>
        </div>
      ) : result.error ? (
        <p role="alert" className="py-5 text-sm text-destructive">Could not load merge suggestions: {result.error}. Re-check to retry.</p>
      ) : computing && suggestions.length === 0 ? (
        <p role="status" className="flex items-center gap-2 py-5 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Comparing people in the background — the rest of the app stays responsive. Results appear here automatically.
        </p>
      ) : suggestions.length === 0 ? (
        <p className="py-5 text-sm text-muted-foreground">No merge suggestions right now; that does not guarantee every person is correctly separated.</p>
      ) : (
        <>
          {computing && (
            <p role="status" className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Recomputing in the background for the latest face data — the list below is the previous snapshot.
            </p>
          )}
          <p className="mt-3 text-xs text-muted-foreground">{result.data!.total} candidate pair(s), showing the closest {shown.length}; a smaller distance means more similar — this is not a confidence probability.</p>
          <div className="mt-3 grid gap-3 xl:grid-cols-2">
            {shown.map(suggestion => (
              <div key={`${suggestion.left.id}:${suggestion.right.id}`} className="rounded-lg border border-border bg-background/50 p-3">
                <div className="grid grid-cols-2 gap-3">
                  <MergePersonPreview person={suggestion.left} />
                  <MergePersonPreview person={suggestion.right} />
                </div>
                <div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-3">
                  <span className="text-xs text-muted-foreground">Distance {suggestion.distance.toFixed(3)}</span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      title="Never suggest merging these two"
                      onClick={() => void excludePair(suggestion)}
                    >
                      <UserX className="mr-1 h-3.5 w-3.5" />
                      Not the same person
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => setSelected(suggestion)}>Review & merge</Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          {remaining > 0 && (
            <div className="mt-3">
              <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
                <RefreshCw className={cn('mr-1 h-3.5 w-3.5', loadingMore && 'animate-spin')} />
                {loadingMore ? 'Loading…' : `Load more (${remaining} left)`}
              </Button>
            </div>
          )}
        </>
      )}
      {activeSelection && (
        <MergeConfirmation suggestion={activeSelection} onClose={() => setSelected(null)} onConfirm={confirmMerge} />
      )}
      {dialog}
      {mergeDialog}
    </section>
  )
}

// Metadata-based naming suggestions: the server infers each unnamed cluster's
// performer name from filename tokens across the videos it appears in. Every
// name is applied only after an explicit click; nothing is automatic.
function NameSuggestionsPanel() {
  const { faceClusters, scanPaths, refreshFaces, refreshVideos, refreshPersons } = useApp()
  const { review, dialog: mergeDialog } = useFaceMergeReview()
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{
    clusters: FaceClusterInfo[]
    paths: string[]
    revision: number
    data?: ClusterNameSuggestionsResult
    error?: string
  } | null>(null)
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const scope = { clusters: faceClusters, paths: scanPaths, revision }
    api.getClusterNameSuggestions()
      .then(data => { if (!cancelled) setResult({ ...scope, data }) })
      .catch(err => { if (!cancelled) setResult({ ...scope, error: (err as Error).message }) })
    return () => { cancelled = true }
  }, [faceClusters, scanPaths, revision])

  const current = result?.clusters === faceClusters && result.paths === scanPaths && result.revision === revision ? result : null
  const suggestions = current?.data?.suggestions ?? []
  const highCount = suggestions.filter(s => s.confidence === 'high').length

  const applyOne = async (suggestion: ClusterNameSuggestion) => {
    if (applyingId || bulk) return
    const name = suggestion.candidates[0]?.name
    if (!name) return
    setApplyingId(suggestion.clusterId)
    setMessage(null)
    try {
      const result = await review(
        () => api.previewClusterName(suggestion.clusterId, name, suggestion.clusterName),
        token => api.applyClusterName(suggestion.clusterId, name, suggestion.clusterName, token),
      )
      if (result === null) return
      await Promise.all([refreshFaces(), refreshVideos(), refreshPersons()])
      setMessage(result.merged
        ? `Merged "${suggestion.clusterName}" into "${result.cluster.name}" — the name matched an identified person, so both halves became one`
        : `Renamed "${suggestion.clusterName}" to "${name}"; the person label on ${result.videos} video(s) was updated`)
      setRevision(value => value + 1)
    } catch (err) {
      setMessage(`Apply failed: ${(err as Error).message}`)
    } finally {
      setApplyingId(null)
    }
  }

  const applyAllHigh = async () => {
    if (bulk || applyingId) return
    const targets = suggestions.filter(s => s.confidence === 'high' && s.candidates[0])
    if (targets.length === 0) return
    setBulk({ done: 0, total: targets.length })
    setMessage(null)
    let applied = 0
    let mergedCount = 0
    let skipped = 0
    let failed = 0
    let lastError = ''
    try {
      for (const target of targets) {
        const name = target.candidates[0].name
        try {
          const result = await review(
            () => api.previewClusterName(target.clusterId, name, target.clusterName),
            token => api.applyClusterName(target.clusterId, name, target.clusterName, token),
          )
          if (result === null) skipped++
          else {
            applied++
            if (result.merged) mergedCount++
          }
        } catch (err) {
          failed++
          lastError = (err as Error).message
        }
        setBulk(previous => previous ? { ...previous, done: previous.done + 1 } : previous)
      }
      if (applied > 0) await Promise.all([refreshFaces(), refreshVideos(), refreshPersons()])
      setMessage(`Applied ${applied}/${targets.length} names; ${mergedCount} reviewed merges; ${skipped} skipped; ${failed} failed${lastError ? `. Last error: ${lastError}. Failed rows can be retried individually.` : ''}`)
      setRevision(value => value + 1)
    } finally {
      setBulk(null)
    }
  }

  return (
    <section aria-label="AI name suggestions" className="mb-6 rounded-xl border border-primary/30 bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">AI Name Suggestions</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Infers names from the filenames of the videos each person appears in: real names recur across videos while studio prefixes and genre words do not. Purely local analysis — no faces or videos are uploaded. Applying renames the person and updates their videos' person labels. Every name gets a server preview; matching-person merges are reviewed individually, even with Apply all high confidence. Cancel skips that candidate; name-only updates need no extra confirmation.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" disabled={!current || !!bulk} onClick={() => { setMessage(null); setRevision(value => value + 1) }}>
            <RefreshCw className={cn('mr-1 h-3.5 w-3.5', !current && 'animate-spin')} />
            Re-analyze
          </Button>
          <Button variant="outline" size="sm" disabled={!current || bulk !== null || applyingId !== null || highCount === 0} onClick={() => void applyAllHigh()}>
            <Wand2 className="mr-1 h-3.5 w-3.5" />
            Apply all high confidence ({highCount})
          </Button>
        </div>
      </div>
      {bulk && (
        <p role="status" className="mt-3 text-xs text-primary">
          Bulk-naming… {bulk.done}/{bulk.total}
        </p>
      )}
      {message && <p role="status" className="mt-3 text-sm text-primary">{message}</p>}
      {!current ? (
        <p role="status" className="py-5 text-sm text-muted-foreground">Analyzing filenames for name clues…</p>
      ) : current.error ? (
        <p role="alert" className="py-5 text-sm text-destructive">Could not load name suggestions: {current.error}. Re-analyze to retry.</p>
      ) : suggestions.length === 0 ? (
        <p className="py-5 text-sm text-muted-foreground">
          No inferrable names (no recognizable performer names in filenames, or everyone is already named).
        </p>
      ) : (
        <div className="mt-3 space-y-2">
          {suggestions.map(suggestion => {
            const best = suggestion.candidates[0]
            if (!best) return null
            return (
              <div
                key={suggestion.clusterId}
                className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background/50 p-2.5"
              >
                <img
                  src={suggestion.repFaceUrl}
                  alt={suggestion.clusterName}
                  className="h-12 w-12 shrink-0 rounded-full border border-border bg-surface object-cover"
                />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-sm">
                    <span className="text-muted-foreground">{suggestion.clusterName}</span>
                    <span aria-hidden="true" className="text-muted-foreground">→</span>
                    <span className="font-medium text-foreground">{best.name}</span>
                    <span
                      className={cn(
                        'rounded px-1.5 py-0.5 text-[10px] font-medium',
                        suggestion.confidence === 'high' ? 'bg-green-500/15 text-green-600'
                          : suggestion.confidence === 'medium' ? 'bg-amber-500/15 text-amber-600'
                          : 'bg-surface text-muted-foreground'
                      )}
                    >
                      {CONFIDENCE_LABELS[suggestion.confidence]}
                    </span>
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {suggestion.videoCount} video(s) · name appears in {best.inCluster} of them ({best.inLibrary} across the library)
                    {suggestion.candidates.length > 1 && ` · alternatives: ${suggestion.candidates.slice(1).map(c => c.name).join(', ')}`}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={applyingId !== null || bulk !== null}
                  onClick={() => void applyOne(suggestion)}
                >
                  {applyingId === suggestion.clusterId ? 'Applying…' : 'Apply'}
                </Button>
              </div>
            )
          })}
        </div>
      )}
      {mergeDialog}
    </section>
  )
}

function MergePersonPreview({ person }: { person: FaceMergePerson }) {  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap gap-2">
        {person.faceUrls.map((url, index) => (
          <img key={url} src={url} alt={`${person.name} reference face ${index + 1}`} className="h-16 w-16 shrink-0 rounded-lg border border-border bg-surface object-cover" />
        ))}
      </div>
      <p className="truncate text-sm font-medium text-foreground" title={person.name}>{person.name}</p>
      <p className="mt-1 text-xs text-muted-foreground">{person.videoCount} video(s) · {person.faceCount} faces</p>
    </div>
  )
}

function MergeConfirmation({ suggestion, onClose, onConfirm }: {
  suggestion: FaceMergeSuggestion
  onClose: () => void
  onConfirm: (sourceId: string, targetId: string, name: string) => Promise<void>
}) {
  const { left, right } = suggestion
  const isNamed = (person: FaceMergePerson) => !/^Person\s+\d+$/i.test(person.name) && person.name !== 'New person'
  const preferred = isNamed(left) !== isNamed(right) ? (isNamed(left) ? left : right) : (left.videoCount >= right.videoCount ? left : right)
  const [targetId, setTargetId] = useState(preferred.id)
  const [merging, setMerging] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  const target = targetId === left.id ? left : right
  const source = targetId === left.id ? right : left

  useEffect(() => {
    const dialog = dialogRef.current!
    const opener = document.activeElement as HTMLElement | null
    dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      dialog.close()
      opener?.focus()
    }
  }, [])

  const submit = async () => {
    if (submitting.current) return
    submitting.current = true
    setMerging(true)
    setError('')
    try {
      await onConfirm(source.id, target.id, target.name)
    } catch (err) {
      setError(`Merge failed: ${(err as Error).message}`)
    } finally {
      submitting.current = false
      setMerging(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="merge-confirm-title"
      aria-describedby="merge-confirm-description"
      onCancel={e => { e.preventDefault(); if (!submitting.current) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !submitting.current) onClose() }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="merge-confirm-title" className="text-base font-semibold">Same person?</h3>
        <p id="merge-confirm-description" className="mt-2 text-sm text-muted-foreground">Compare the two face sets and pick which name and album to keep.</p>
        <fieldset disabled={merging} className="mt-4 grid grid-cols-2 gap-3">
          <legend className="mb-2 text-xs text-muted-foreground">Keep this person</legend>
          {[left, right].map(person => (
            <label key={person.id} className={cn('min-w-0 cursor-pointer rounded-lg border p-3', targetId === person.id ? 'border-primary bg-primary/5' : 'border-border')}>
              <div className="mb-3 flex items-center gap-2 text-xs">
                <input type="radio" name="merge-target" value={person.id} checked={targetId === person.id} onChange={() => setTargetId(person.id)} className="accent-primary" />
                Keep "{person.name}"
              </div>
              <MergePersonPreview person={person} />
            </label>
          ))}
        </fieldset>
        <p className="mt-4 break-words text-sm">Merges "{source.name}" into "{target.name}", keeping the latter's name and album.</p>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">Next, review authoritative historical counts including unloaded folders. No videos or avatars are deleted. Merge history offers undo while relevant people and face ownership remain unchanged, including background analysis.</p>
        {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <Button ref={cancelRef} variant="outline" disabled={merging} onClick={onClose}>Cancel</Button>
          <Button disabled={merging} onClick={submit}>{merging ? 'Reviewing…' : 'Review merge'}</Button>
        </div>
      </div>
    </dialog>
  )
}

function PersonCard({ cluster, editMode, editing, onStartEdit, onStopEdit, onOpen, onManage }: {
  cluster: FaceClusterInfo
  editMode: boolean
  editing: boolean
  onStartEdit: () => void
  onStopEdit: () => void
  onOpen: () => void
  onManage: () => void
}) {
  const { faceClusters, renameFaceCluster, mergeFaceClusters: commitMerge } = useApp()
  const { mergeFaceClusters, dialog: mergeDialog } = useReviewedFaceMerge(commitMerge)
  const [draft, setDraft] = useState(cluster.name)
  const [conflict, setConflict] = useState<{ name: string; targets: FaceClusterInfo[] } | null>(null)

  const startEdit = () => {
    setDraft(cluster.name)
    onStartEdit()
  }

  const commit = async () => {
    const name = draft.trim()
    if (!name || name === cluster.name) {
      onStopEdit()
      return
    }
    const duplicates = findSameNameClusters(faceClusters, cluster.id, name)
    if (duplicates.length > 0) {
      setConflict({ name, targets: duplicates })
      onStopEdit()
      return
    }
    await renameFaceCluster(cluster.id, name)
    onStopEdit()
  }

  const avatar = (
    <img
      src={cluster.repFaceUrl}
      alt={cluster.name}
      className="h-32 w-32 shrink-0 rounded-full border-2 border-border bg-surface-hover object-cover transition-smooth group-hover:border-primary"
    />
  )

  const nameBlock = editing ? (
    <div className="flex w-full items-center justify-center gap-1">
      <input
        autoFocus
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') onStopEdit()
        }}
        onClick={e => e.stopPropagation()}
        className="h-7 w-28 rounded-md border border-primary bg-surface px-2 text-center text-sm text-foreground focus-visible:outline-none"
      />
      <button
        onClick={e => { e.stopPropagation(); commit() }}
        className="rounded-md p-1 text-primary hover:bg-surface-hover transition-smooth"
        title="Save"
      >
        <Check className="h-3.5 w-3.5" />
      </button>
      <button
        onClick={e => { e.stopPropagation(); onStopEdit() }}
        className="rounded-md p-1 text-muted-foreground hover:bg-surface-hover transition-smooth"
        title="Cancel"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  ) : (
    <div className="flex w-full items-center justify-center gap-1.5">
      <span className="truncate text-xs font-medium text-foreground">{cluster.name}</span>
      {editMode && (
        <button
          onClick={e => { e.stopPropagation(); startEdit() }}
          className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
          title="Rename"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
    </div>
  )

  return (
    <div
      className={cn(
        "group flex flex-col items-center gap-2 rounded-xl border border-border bg-card p-3 transition-smooth",
        !editMode && "cursor-pointer hover:border-primary/50 hover:shadow-card-hover"
      )}
      onClick={!editMode ? onOpen : undefined}
    >
      {avatar}
      {nameBlock}
      {editMode && !editing && (
        <button
          type="button"
          onClick={e => { e.stopPropagation(); onManage() }}
          className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[10px] text-muted-foreground transition-smooth hover:border-primary hover:text-primary"
          title="Review every face in this group: split wrong faces out or mark them as false positives"
        >
          <LayoutGrid className="h-3 w-3" />
          Manage faces
        </button>
      )}
      <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
        <span className="flex items-center gap-0.5" title="Videos">
          <Film className="h-3 w-3" />
          {cluster.videoIds.length}
        </span>
        <span className="flex items-center gap-0.5" title="Faces">
          <User className="h-3 w-3" />
          {cluster.faceCount}
        </span>
      </div>
      {conflict && (
        <RenameMergeConfirmDialog
          source={cluster}
          targets={conflict.targets}
          newName={conflict.name}
          onClose={() => setConflict(null)}
          onRenameOnly={async () => {
            await renameFaceCluster(cluster.id, conflict.name)
            setConflict(null)
          }}
          onMerge={async target => {
            if (!await mergeFaceClusters(cluster.id, target.id)) return
            setConflict(null)
          }}
        />
      )}
      {mergeDialog}
    </div>
  )
}
