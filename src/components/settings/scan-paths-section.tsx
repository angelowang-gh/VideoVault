import { useEffect, useState } from 'react'
import { FolderPlus, FolderOpen, SlidersHorizontal, Trash2, Loader2, Wand2, ArrowRightLeft, RefreshCw, X } from 'lucide-react'
import { api, isLocalClient } from '@/lib/api'
import { Button } from '../ui/button'
import { FolderPicker } from '../folder-picker'
import { useConfirm } from '../ui/confirm'
import { useNativeModal } from '@/lib/use-modal-a11y'
import { toast } from '../ui/toast'
import type { ScanPathHealth, ScanPathStatus, ScanPathDefault, ScanJobState } from '@/lib/types'

const STATUS_DOT: Record<ScanPathStatus, string> = {
  online: 'bg-green-500',
  offline: 'bg-amber-500',
  failed: 'bg-red-500',
}
const STATUS_LABEL: Record<ScanPathStatus, string> = {
  online: 'online',
  offline: 'offline',
  failed: 'unreadable',
}

interface DefaultsDraft {
  country: string
  scene: string
  year: string
  rating: string
}

function draftFromDefaults(defaults: ScanPathDefault | undefined): DefaultsDraft {
  return {
    country: defaults?.country ?? '',
    scene: defaults?.scene ?? '',
    year: defaults?.year !== undefined && defaults?.year !== null ? String(defaults.year) : '',
    rating: defaults?.rating !== undefined && defaults?.rating !== null ? String(defaults.rating) : '',
  }
}

// One folder's baseline metadata: new videos pick it up at scan time, and the
// apply button backfills it onto existing videos (blanks only, never
// overwriting a set value).
function DefaultsDialog({
  scanPath,
  countries,
  scenes,
  initial,
  onClose,
  onChanged,
}: {
  scanPath: string
  countries: string[]
  scenes: string[]
  initial: DefaultsDraft
  onClose: () => void
  onChanged: (defaults: Record<string, ScanPathDefault | null>) => void
}) {
  const dialogRef = useNativeModal()
  const [draft, setDraft] = useState<DefaultsDraft>(initial)
  const [busy, setBusy] = useState<'save' | 'apply' | 'clear' | null>(null)
  const yearNum = Number(draft.year)
  const yearValid = draft.year === '' || (Number.isInteger(yearNum) && yearNum >= 1900 && yearNum <= 2100)
  const valid = yearValid

  const buildDefaults = (): ScanPathDefault | null => {
    const defaults: ScanPathDefault = {}
    if (draft.country) defaults.country = draft.country
    if (draft.scene) defaults.scene = draft.scene
    if (draft.year !== '') defaults.year = yearNum
    if (draft.rating !== '') defaults.rating = Number(draft.rating)
    return Object.keys(defaults).length > 0 ? defaults : null
  }

  const save = async (thenApply: boolean) => {
    if (busy || !valid) return
    setBusy(thenApply ? 'apply' : 'save')
    try {
      const { defaults } = await api.updateScanPathDefaults(scanPath, buildDefaults())
      onChanged({ [scanPath]: defaults ?? null })
      if (!thenApply) {
        toast('Default metadata saved — new videos pick it up automatically', 'success')
        onClose()
        return
      }
      const result = await api.applyScanPathDefaults(scanPath)
      const parts = [
        result.fields.country ? `${result.fields.country} countries` : null,
        result.fields.scene ? `${result.fields.scene} scenes` : null,
        result.fields.year ? `${result.fields.year} years` : null,
        result.fields.rating ? `${result.fields.rating} ratings` : null,
      ].filter(Boolean)
      toast(result.updated > 0
        ? `Filled blanks on ${result.updated} video(s)${parts.length ? ` (${parts.join(', ')})` : ''}`
        : 'Nothing to fill — every video in this folder already has these values set', 'info')
      onClose()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to save default metadata', 'error')
    } finally {
      setBusy(null)
    }
  }

  const clear = async () => {
    if (busy) return
    setBusy('clear')
    try {
      await api.updateScanPathDefaults(scanPath, null)
      onChanged({ [scanPath]: null })
      toast('Default metadata cleared', 'info')
      onClose()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to clear default metadata', 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="scan-path-defaults-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto w-[calc(100%-2rem)] max-w-md overflow-hidden rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-4" onClick={e => e.stopPropagation()}>
        <h3 id="scan-path-defaults-title" className="flex items-center gap-2 text-sm font-semibold">
          <SlidersHorizontal className="h-4 w-4 text-primary" />
          Default metadata for new videos
        </h3>
        <p className="mt-1 break-all text-[11px] text-muted-foreground" title={scanPath}>{scanPath}</p>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          Videos added under this folder start with these values (filename years, like <span className="font-mono">…-2024-…</span>, still win).
          Apply to existing videos fills blanks only — a set country, scene, year or rating is never overwritten.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2">
          <label className="min-w-0 space-y-1">
            <span className="block text-[11px] text-muted-foreground">Country</span>
            <select
              value={draft.country}
              onChange={e => setDraft({ ...draft, country: e.target.value })}
              className="h-8 w-full rounded-md border border-border bg-surface px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
            >
              <option value="">Not set</option>
              {countries.map(country => <option key={country} value={country}>{country}</option>)}
            </select>
          </label>
          <label className="min-w-0 space-y-1">
            <span className="block text-[11px] text-muted-foreground">Scene</span>
            <select
              value={draft.scene}
              onChange={e => setDraft({ ...draft, scene: e.target.value })}
              className="h-8 w-full rounded-md border border-border bg-surface px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
            >
              <option value="">Not set</option>
              {scenes.map(scene => <option key={scene} value={scene}>{scene}</option>)}
            </select>
          </label>
          <label className="min-w-0 space-y-1">
            <span className="block text-[11px] text-muted-foreground">Year</span>
            <input
              type="text"
              inputMode="numeric"
              value={draft.year}
              placeholder="e.g. 2024"
              onChange={e => setDraft({ ...draft, year: e.target.value.replace(/[^\d]/g, '') })}
              className="h-8 w-full rounded-md border border-border bg-surface px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
            />
          </label>
          <label className="min-w-0 space-y-1">
            <span className="block text-[11px] text-muted-foreground">Rating</span>
            <select
              value={draft.rating}
              onChange={e => setDraft({ ...draft, rating: e.target.value })}
              className="h-8 w-full rounded-md border border-border bg-surface px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
            >
              <option value="">Not set</option>
              {[1, 2, 3, 4, 5].map(rating => <option key={rating} value={String(rating)}>{rating} star{rating > 1 ? 's' : ''}</option>)}
            </select>
          </label>
        </div>
        {!yearValid && <p role="alert" className="mt-2 text-xs text-destructive">Year must be between 1900 and 2100</p>}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" size="sm" className="h-8 px-3 text-xs" disabled={busy !== null} onClick={() => void clear()}>
            Clear
          </Button>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" className="h-8 px-3 text-xs" disabled={busy !== null || !valid} onClick={() => void save(false)}>
              {busy === 'save' && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}Save
            </Button>
            <Button size="sm" className="h-8 px-3 text-xs" disabled={busy !== null || !valid} onClick={() => void save(true)}>
              {busy === 'apply' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Wand2 className="mr-1 h-3.5 w-3.5" />}
              Save &amp; apply to existing
            </Button>
          </div>
        </div>
      </div>
    </dialog>
  )
}

// Path remap: video ids hash the absolute path, so renaming a root folder on
// disk (or moving the library to another drive) would re-id the whole subtree
// at the next scan and detach tags, ratings, progress, faces and collections.
// The remap migrates the recorded ids to the new prefix before any rescan.
function RemapDialog({
  scanPath,
  onClose,
  onRemapped,
}: {
  scanPath: string
  onClose: () => void
  onRemapped: (newPath: string) => Promise<void>
}) {
  const dialogRef = useNativeModal()
  const [picking, setPicking] = useState(false)
  const [target, setTarget] = useState('')
  const [jobId, setJobId] = useState<string | null>(null)
  const [progress, setProgress] = useState<Awaited<ReturnType<typeof api.pollScanPathRemap>> | null>(null)
  const [busy, setBusy] = useState(false)
  // True while a forced second attempt is on its way to the server; the
  // blocked panel stays up (with its button disabled) until it answers.
  const [forcing, setForcing] = useState(false)

  // `force` commits the videos that are at the new location even though
  // others are not; the server refuses to do that on a plain request. `busy`
  // is cleared when a job ends, so a blocked job leaves the second start open.
  const start = async (force = false) => {
    if (!target || busy || forcing) return
    setBusy(true)
    if (force) setForcing(true)
    try {
      const { jobId: id } = await api.startScanPathRemap(scanPath, target, force)
      setJobId(id)
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to start the remap', 'error')
      setBusy(false)
      setForcing(false)
    }
  }

  // Poll the job until a terminal state; the server keeps the result for a
  // few minutes, so a slow reader still gets the verdict. 'blocked' is one:
  // the user has to finish the move or say "force" before anything happens,
  // so the job ends there with a second start still possible.
  useEffect(() => {
    if (!jobId) return
    let cancelled = false
    const poll = async () => {
      try {
        const next = await api.pollScanPathRemap(jobId)
        if (cancelled) return
        setProgress(next)
        if (next.state === 'done' || next.state === 'failed' || next.state === 'blocked') {
          setBusy(false)
          setForcing(false)
          return
        }
      } catch { /* transient — keep polling */ }
      if (!cancelled) setTimeout(() => void poll(), 800)
    }
    void poll()
    return () => { cancelled = true }
  }, [jobId])

  const finished = progress?.state === 'done' || progress?.state === 'failed'
  // The videos the server did find at the new location while others are
  // missing: what a forced remap would commit.
  const found = progress ? progress.total - progress.unmatched.length : 0
  const close = async () => {
    if (progress?.state === 'done') {
      // The server already swapped the configured folders; refresh the store
      // list (and the library) from what the server answers.
      try { await onRemapped(target) } catch { /* the section still shows the old list */ }
    }
    onClose()
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="scan-path-remap-title"
      onCancel={e => { e.preventDefault(); if (!finished) onClose() }}
      onClick={e => { e.preventDefault(); if (e.target === e.currentTarget && !finished) onClose() }}
      className="m-auto w-[calc(100%-2rem)] max-w-md overflow-hidden rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-4" onClick={e => e.stopPropagation()}>
        <h3 id="scan-path-remap-title" className="flex items-center gap-2 text-sm font-semibold">
          <ArrowRightLeft className="h-4 w-4 text-primary" />
          Re-attach metadata to a moved folder
        </h3>
        <p className="mt-1 break-all text-[11px] text-muted-foreground" title={scanPath}>{scanPath}</p>
        {!progress ? (
          <>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              Renamed this folder on disk, or moved it to another drive? Video ids come from the
              full path, so a plain rescan would detach tags, ratings, watch progress, faces and
              collections from every video under it. Pick the folder&apos;s new location and the
              recorded ids are migrated to it before the next scan. Files are never moved by this
              action.
            </p>
            <div className="mt-3 flex gap-2">
              <Button variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => setPicking(true)}>
                <FolderOpen className="mr-1 h-3.5 w-3.5" />
                Pick new location
              </Button>
              {target && <span className="min-w-0 flex-1 truncate self-center text-xs text-foreground" title={target}>{target}</span>}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={onClose}>Cancel</Button>
              <Button size="sm" className="h-8 px-3 text-xs" disabled={!target || busy} onClick={() => void start()}>
                {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                Remap
              </Button>
            </div>
          </>
        ) : progress.state === 'failed' ? (
          <>
            <p role="alert" className="mt-2 text-xs text-destructive">Remap failed: {progress.error ?? 'unknown error'}</p>
            <p className="mt-1 text-xs text-muted-foreground">Nothing was changed — the operation rolls back as a whole.</p>
            <div className="mt-4 flex justify-end">
              <Button variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => void close()}>Close</Button>
            </div>
          </>
        ) : progress.state === 'blocked' ? (
          <>
            <p role="status" className="mt-2 text-xs text-foreground">
              {found === 0
                ? `None of the ${progress.total} recorded video(s) is at the new location.`
                : `Not remapped yet: ${progress.unmatched.length} of ${progress.total} video(s) were not found at the new location.`}
            </p>
            <div className="mt-2 max-h-32 space-y-1 overflow-y-auto scrollbar-thin rounded-lg border border-dashed border-border p-2">
              <p className="text-[11px] text-muted-foreground">
                Nothing has been changed. Finish copying or restoring the folder, then check again.
                {found > 0 && ' Or continue with the videos that are there: the others keep their old records and are listed in the orphan report. If those files turn up later, they come in as new videos without their tags, ratings or progress.'}
              </p>
              {progress.unmatched.map(entry => (
                <p key={entry.path} className="break-all text-[11px] text-muted-foreground" title={entry.path}>{entry.name}</p>
              ))}
            </div>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={onClose}>{found > 0 ? 'Cancel' : 'Close'}</Button>
              {/* A plain retry from where the user stands: the folder is picked,
                  only the files have to arrive. Closing the dialog to start
                  over costs a trip through the folder picker. */}
              <Button variant="outline" size="sm" className="h-8 px-3 text-xs" disabled={busy || forcing} onClick={() => void start()}>
                {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                Check again
              </Button>
              {found > 0 && (
                <Button size="sm" className="h-8 px-3 text-xs" disabled={forcing} onClick={() => void start(true)}>
                  {forcing && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                  Remap the {found} found
                </Button>
              )}
            </div>
          </>
        ) : (
          <>
            <p className="mt-2 text-xs text-foreground" role="status">
              {progress.state === 'done'
                ? `Remapped ${progress.migratedCount} of ${progress.total} video(s) to the new location.`
                : `Remapping ${progress.migratedCount}/${progress.total}${progress.current ? ` — ${progress.current}` : ''}…`}
            </p>
            {progress.unmatched.length > 0 && (
              <div className="mt-2 max-h-32 space-y-1 overflow-y-auto scrollbar-thin rounded-lg border border-dashed border-border p-2">
                <p className="text-[11px] text-muted-foreground">
                  {progress.unmatched.length} file(s) were not found at the new location. Their records stay under the old
                  {' '}path and are listed in the orphan report, where they can be cleaned up; should those files turn up
                  {' '}later, they come in as new videos without their metadata.
                </p>
                {progress.unmatched.map(entry => (
                  <p key={entry.path} className="break-all text-[11px] text-muted-foreground" title={entry.path}>{entry.name}</p>
                ))}
              </div>
            )}
            {progress.state === 'done' && (
              <div className="mt-4 flex justify-end">
                <Button size="sm" className="h-8 px-3 text-xs" onClick={() => void close()}>Done</Button>
              </div>
            )}
          </>
        )}
      </div>
      <FolderPicker
        open={picking}
        title="Pick the folder's new location"
        onClose={() => setPicking(false)}
        onPick={folder => { setTarget(folder); setPicking(false) }}
      />
    </dialog>
  )
}

// ETA from the directories completed so far. The total is a pre-count, so the
// estimate is stable for a whole folder (it does not jump as the walk
// discovers more subfolders).
function scanEta(job: ScanJobState): string | null {
  if (job.state !== 'scanning' || !job.dirsTotal || job.dirsDone <= 0) return null
  const remaining = Math.max(0, job.dirsTotal - job.dirsDone)
  if (remaining === 0) return null
  const perDir = Math.max(0, Date.now() - job.startedAt) / job.dirsDone
  const ms = perDir * remaining
  if (!Number.isFinite(ms) || ms <= 0) return null
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function scanPercent(job: ScanJobState): number | null {
  if (!job.dirsTotal || job.dirsTotal <= 0) return null
  return Math.min(100, Math.round((job.dirsDone / job.dirsTotal) * 100))
}

export function ScanPathsSection({
  scanPaths,
  countries,
  scenes,
  onAdd,
  onRemove,
}: {
  scanPaths: string[]
  countries: string[]
  scenes: string[]
  onAdd: (path: string) => Promise<void>
  onRemove: (path: string) => Promise<void>
}) {
  const [newPath, setNewPath] = useState('')
  const [isAdding, setIsAdding] = useState(false)
  const [picking, setPicking] = useState(false)
  const [health, setHealth] = useState<ScanPathHealth[]>([])
  const [defaultsMap, setDefaultsMap] = useState<Record<string, ScanPathDefault | null>>({})
  const [editing, setEditing] = useState<string | null>(null)
  const [remapping, setRemapping] = useState<string | null>(null)
  const [scanJobs, setScanJobs] = useState<ScanJobState[]>([])
  const [scanPoll, setScanPoll] = useState(0)
  const [startingScan, setStartingScan] = useState(false)
  const { confirm, dialog } = useConfirm()
  const scanning = scanJobs.some(job => job.state === 'scanning')

  // Removal is destructive: confirm first, then wait for the server before
  // claiming success (an unawaited rejection used to leave the list unchanged
  // while the toast said "Folder removed").
  const handleRemove = async (path: string) => {
    const ok = await confirm(
      `Remove "${path}" from the scan paths?\nVideos already in the library keep their metadata; only future scans stop covering this folder.`
    )
    if (!ok) return
    try {
      await onRemove(path)
      toast('Folder removed', 'info')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to remove folder', 'error')
    }
  }

  // Reachability per folder, refetched whenever the folder list changes — an
  // unplugged external drive must be visible here, not just silently missing
  // from the library. The defaults map rides along so the edit dialog opens
  // with what is stored, not with empty fields.
  useEffect(() => {
    let cancelled = false
    api.getScanHealth()
      .then(({ paths }) => { if (!cancelled) setHealth(paths) })
      .catch(() => { /* badges are informational */ })
    api.getScanPathDefaults()
      .then(map => { if (!cancelled) setDefaultsMap(map) })
      .catch(() => { /* the defaults dialog falls back to empty */ })
    return () => { cancelled = true }
  }, [scanPaths])

  // Poll the explicit scan jobs while any folder is walking; a committed scan
  // bumps the library structure version and the store reloads on its own.
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const poll = async () => {
      try {
        const { jobs } = await api.getScanProgress()
        if (cancelled) return
        setScanJobs(jobs)
        if (jobs.some(job => job.state === 'scanning')) timer = setTimeout(() => void poll(), 800)
      } catch { /* transient — the next tick retries while scanning */ }
    }
    void poll()
    return () => { cancelled = true; if (timer) clearTimeout(timer) }
  }, [scanPaths, scanPoll])

  const startScan = async () => {
    if (startingScan || scanning) return
    setStartingScan(true)
    try {
      await api.startScan()
      setScanPoll(value => value + 1)
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to start the scan', 'error')
    } finally {
      setStartingScan(false)
    }
  }

  const cancelScan = async (scanPath: string) => {
    try {
      await api.cancelScan(scanPath)
      setScanPoll(value => value + 1)
      toast('Scan cancelled — the library keeps what it had before', 'info')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to cancel the scan', 'error')
    }
  }

  const jobsByPath = new Map(scanJobs.map(job => [job.scanPath, job]))

  const healthByPath = new Map(health.map(entry => [entry.path, entry]))

  const handleAdd = async () => {
    if (!newPath.trim()) return
    setIsAdding(true)
    try {
      await onAdd(newPath.trim())
      setNewPath('')
      toast('Folder added — scanning in the background', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to add folder', 'error')
    }
    setIsAdding(false)
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <FolderOpen className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Video Folders</h3>
        {isLocalClient && scanPaths.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto h-8 px-3 text-xs"
            onClick={() => void startScan()}
            disabled={startingScan || scanning}
            title="Walk every folder again and report progress"
          >
            {startingScan || scanning
              ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
              : <RefreshCw className="mr-1 h-3.5 w-3.5" />}
            {scanning ? 'Scanning…' : 'Scan now'}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        Add folders containing video files. All subdirectories will be scanned.
      </p>

      {/* Add new path (host-only: the server refuses scan-path writes from LAN
          clients, so the input would only produce a 403) */}
      {isLocalClient && (
        <>
          <div className="flex gap-2 mb-4">
            <input
              type="text"
              placeholder="Enter folder path, e.g. D:\Videos"
              value={newPath}
              onChange={e => setNewPath(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleAdd()}
              className="flex-1 h-9 rounded-lg border border-border bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
            />
            <Button onClick={() => setPicking(true)} disabled={isAdding} variant="outline" size="sm" title="Browse for a folder">
              <FolderOpen className="h-4 w-4 mr-1" />
              Browse…
            </Button>
            <Button onClick={handleAdd} disabled={isAdding || !newPath.trim()} size="sm">
              <FolderPlus className="h-4 w-4 mr-1" />
              Add
            </Button>
          </div>
          <FolderPicker
            open={picking}
            title="Choose a video folder"
            onClose={() => setPicking(false)}
            onPick={folder => { setNewPath(folder); setPicking(false) }}
          />
        </>
      )}
      {/* Path list */}
      <div className="space-y-2">
        {scanPaths.map(p => {
          const entry = healthByPath.get(p)
          const defaults = defaultsMap[p]
          const hasDefaults = !!defaults && Object.keys(defaults).length > 0
          const job = jobsByPath.get(p)
          const percent = job ? scanPercent(job) : null
          const eta = job ? scanEta(job) : null
          return (
            <div key={p} className="flex items-center justify-between rounded-lg border border-border bg-surface px-4 py-2.5">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex items-center gap-2 min-w-0">
                  <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" />
                  <span className="text-sm text-foreground truncate">{p}</span>
                  {entry && job?.state !== 'scanning' && (
                    <span className="ml-1 flex items-center gap-1.5 shrink-0" title={entry.status !== 'online'
                      ? 'Videos in this folder are temporarily missing from the library'
                      : entry.unreadableDirs > 0
                        ? `${entry.unreadableDirs} subfolder(s) could not be read, so the listing is incomplete`
                        : 'Folder is readable'}>
                      <span className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[entry.status]}`} />
                      <span className="text-[11px] text-muted-foreground">{STATUS_LABEL[entry.status]}</span>
                      {entry.status === 'online' && entry.unreadableDirs > 0 && (
                        <span className="text-[11px] text-amber-400">{entry.unreadableDirs} subfolder(s) unreadable</span>
                      )}
                    </span>
                  )}
                </div>
                {job?.state === 'scanning' && (
                  <div className="max-w-sm" role="status" aria-live="polite">
                    {/* dirsTotal is 0 until the pre-count lands; `??` would
                        print "12/0", contradicting the bar, which treats 0 as
                        unknown (scanPercent). */}
                    <p className="text-[11px] text-muted-foreground">
                      Scanning {job.dirsDone}/{job.dirsTotal ? job.dirsTotal : '?'} folders · {job.filesFound} video(s)
                      {eta ? ` · about ${eta} left` : ''}
                    </p>
                    {percent !== null && (
                      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-surface-foreground/10">
                        <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${percent}%` }} />
                      </div>
                    )}
                  </div>
                )}
                {job?.state === 'failed' && (
                  <p className="text-[11px] text-destructive">Scan failed: {job.error ?? 'unknown error'}</p>
                )}
              </div>
              <div className="ml-2 flex shrink-0 items-center gap-1">
                {isLocalClient && job?.state === 'scanning' && (
                  <button
                    onClick={() => void cancelScan(p)}
                    title="Cancel this scan"
                    className="rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
                {isLocalClient && (
                  <>
                    <button
                      onClick={() => setRemapping(p)}
                      title="Folder renamed or moved on disk? Re-attach tags, ratings, progress and faces to the new location"
                      className="rounded-md p-1.5 text-muted-foreground hover:bg-surface-foreground/5 hover:text-foreground transition-smooth"
                    >
                      <ArrowRightLeft className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => setEditing(p)}
                      title={hasDefaults ? `Default metadata: ${Object.entries(defaults).map(([key, value]) => `${key} ${value}`).join(', ')}` : 'Set default metadata for new videos in this folder'}
                      className={`rounded-md p-1.5 transition-smooth ${hasDefaults ? 'text-primary hover:bg-primary/10' : 'text-muted-foreground hover:bg-surface-foreground/5 hover:text-foreground'}`}
                    >
                      <SlidersHorizontal className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => void handleRemove(p)}
                      className="rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </>
                )}
              </div>
            </div>
          )
        })}
        {scanPaths.length === 0 && (
          <div className="rounded-lg border border-dashed border-border px-6 py-8 text-center">
            <FolderOpen className="h-8 w-8 text-muted-foreground/30 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">No folders added yet</p>
            <p className="text-xs text-muted-foreground mt-1">Add a folder to start scanning for videos</p>
          </div>
        )}
      </div>

      {isLocalClient && editing && (
        <DefaultsDialog
          scanPath={editing}
          countries={countries}
          scenes={scenes}
          initial={draftFromDefaults(defaultsMap[editing] ?? undefined)}
          onClose={() => setEditing(null)}
          onChanged={patch => setDefaultsMap(previous => ({ ...previous, ...patch }))}
        />
      )}
      {isLocalClient && remapping && (
        <RemapDialog
          scanPath={remapping}
          onClose={() => setRemapping(null)}
          onRemapped={onAdd}
        />
      )}
      {dialog}
    </section>
  )
}
