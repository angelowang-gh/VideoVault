import { useMemo, useRef, useState } from 'react'
import { useApp } from '@/lib/store'
import { api } from '@/lib/api'
import { X, FolderPlus, Trash2, Plus, FolderOpen, Globe, Clapperboard, Users, ScanFace, GitMerge, BarChart3, DatabaseBackup, Download, Upload, Loader2, FileWarning, ScanSearch } from 'lucide-react'
import { Button } from './ui/button'
import { RenameMergeConfirmDialog, findSameNameClusters } from './person-rename-merge'
import { useConfirm } from './ui/confirm'
import { formatFileSize } from '@/lib/utils'
import { toast } from './ui/toast'
import type { FaceClusterInfo, OrphanEntry } from '@/lib/types'

function OrphanDataSection() {
  const { confirm, dialog } = useConfirm()
  const [scanning, setScanning] = useState(false)
  const [entries, setEntries] = useState<OrphanEntry[] | null>(null)
  const [cleaning, setCleaning] = useState<string | null>(null)

  const scan = async () => {
    setScanning(true)
    try {
      const { entries } = await api.getOrphans()
      setEntries(entries)
      if (entries.length === 0) toast('No orphaned data found — the library is clean', 'success')
    } catch (err) {
      toast(`Scan failed: ${(err as Error).message}`, 'error')
    } finally {
      setScanning(false)
    }
  }

  const clean = async (ids: string[], label: string) => {
    const ok = await confirm(`Permanently clean ${label} from the library?\nTheir metadata (tags, ratings, watch progress, faces) and cached images will be removed. This cannot be undone.`)
    if (!ok) return
    setCleaning(ids.join(','))
    try {
      await api.cleanupOrphans(ids)
      setEntries(e => (e ? e.filter(entry => !ids.includes(entry.id)) : e))
      toast(`Cleaned ${ids.length} orphaned entr${ids.length === 1 ? 'y' : 'ies'}`, 'success')
    } catch (err) {
      toast(`Cleanup failed: ${(err as Error).message}`, 'error')
    } finally {
      setCleaning(null)
    }
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-2">
        <FileWarning className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Orphaned Data</h3>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground mb-3">
        Lists records (tags, ratings, watch progress, face data) and cached images whose video file no longer exists on disk — leftovers from files deleted or moved outside the app. Cleaning them is permanent; live videos and recycle-bin records are never touched.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={scanning || cleaning !== null} onClick={() => void scan()}>
          {scanning ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="mr-1 h-3.5 w-3.5" />}
          Scan for orphaned data
        </Button>
        {entries && entries.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={cleaning !== null}
            onClick={() => clean(entries.map(entry => entry.id), `all ${entries.length} orphaned entries`)}
          >
            {cleaning === entries.map(entry => entry.id).join(',') ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
            Clean all {entries.length}
          </Button>
        )}
        {entries && entries.length === 0 && <span className="text-xs text-muted-foreground">Nothing to clean.</span>}
      </div>
      {entries && entries.length > 0 && (
        <div className="mt-3 space-y-1.5 max-h-64 overflow-y-auto scrollbar-thin">
          {entries.map(entry => (
            <div key={entry.id} className="flex items-center gap-3 rounded-lg border border-border bg-surface px-2.5 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-foreground" title={entry.name}>{entry.name}</p>
                <p className="truncate text-[11px] text-muted-foreground" title={entry.path ?? entry.id}>
                  {entry.path ?? entry.id}
                  {entry.size !== null && entry.size > 0 ? ` · ${formatFileSize(entry.size)}` : ''}
                  <span className="ml-2 rounded bg-surface-hover px-1 text-[10px] uppercase">{entry.kinds.join('/')}</span>
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive shrink-0"
                disabled={cleaning !== null}
                title="Clean this orphaned entry"
                onClick={() => clean([entry.id], `"${entry.name}"`)}
              >
                {cleaning === entry.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              </Button>
            </div>
          ))}
        </div>
      )}
      {dialog}
    </section>
  )
}

export function SettingsPanel() {
  const {
    scanPaths, addScanPath, removeScanPath,
    countries, updateCountries,
    scenes, updateScenes,
    persons, updatePersons,
    faceClusters, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
  } = useApp()

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto scrollbar-thin p-6 space-y-8">
          {/* Library overview */}
          <StatsSection />

          {/* Backup & restore */}
          <BackupSection />

          {/* Orphaned data */}
          <OrphanDataSection />

          {/* Scan Paths */}
          <ScanPathsSection
            scanPaths={scanPaths}
            onAdd={addScanPath}
            onRemove={removeScanPath}
          />

          {/* Face Recognition People */}
          <FaceManagementSection
            clusters={faceClusters}
            onRename={renameFaceCluster}
            onDelete={deleteFaceCluster}
            onMerge={mergeFaceClusters}
          />

          {/* Country List */}
          <ListManagementSection
            icon={<Globe className="h-5 w-5 text-primary" />}
            title="Countries"
            description="Manage country classification options for videos."
            items={countries}
            onUpdate={updateCountries}
          />

          {/* Scene List */}
          <ListManagementSection
            icon={<Clapperboard className="h-5 w-5 text-primary" />}
            title="Scenes"
            description="Manage scene/category classification options for videos."
            items={scenes}
            onUpdate={updateScenes}
          />

          {/* Person List */}
          <ListManagementSection
            icon={<Users className="h-5 w-5 text-primary" />}
            title="Persons"
            description="Manage person/character classification options for videos."
            items={persons}
            onUpdate={updatePersons}
          />
        </div>
    </div>
  )
}

function StatsSection() {
  const { videos } = useApp()
  const stats = useMemo(() => {
    let totalDuration = 0
    let unknownDuration = 0
    let totalSize = 0
    let watched = 0
    let inProgress = 0
    const ratings: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
    for (const video of videos) {
      totalSize += video.size
      if (video.meta.duration && video.meta.duration > 0) totalDuration += video.meta.duration
      else unknownDuration++
      const watch = video.watch
      if (watch?.watched) watched++
      else if (watch && watch.position > 0) inProgress++
      ratings[video.meta.rating] = (ratings[video.meta.rating] || 0) + 1
    }
    const hours = Math.floor(totalDuration / 3600)
    const minutes = Math.round((totalDuration % 3600) / 60)
    return {
      total: videos.length,
      durationText: `${hours} h ${minutes} min`,
      unknownDuration,
      totalSize,
      watched,
      watchedPct: videos.length ? Math.round((watched / videos.length) * 100) : 0,
      inProgress,
      ratings,
    }
  }, [videos])

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <BarChart3 className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Library Overview</h3>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Total videos" value={String(stats.total)} />
        <StatTile
          label="Total duration"
          value={stats.durationText}
          sub={stats.unknownDuration > 0 ? `${stats.unknownDuration} video(s) without a probed duration` : undefined}
        />
        <StatTile label="Total size" value={formatFileSize(stats.totalSize)} />
        <StatTile
          label="Watched"
          value={String(stats.watched)}
          sub={`${stats.watchedPct}% · ${stats.inProgress} in progress`}
        />
      </div>
      <div className="mt-3 rounded-lg border border-border p-3">
        <p className="mb-2 text-xs text-muted-foreground">Rating distribution</p>
        <div className="space-y-1.5">
          {[5, 4, 3, 2, 1, 0].map(rating => {
            const count = stats.ratings[rating] || 0
            const pct = stats.total ? Math.round((count / stats.total) * 100) : 0
            return (
              <div key={rating} className="flex items-center gap-2 text-xs">
                <span className="w-14 shrink-0 text-muted-foreground">
                  {rating === 0 ? 'Unrated' : '★'.repeat(rating)}
                </span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface">
                  <div
                    className="h-full rounded-full bg-primary/70 transition-smooth"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="w-14 shrink-0 text-right text-muted-foreground">
                  {count} · {pct}%
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}

function StatTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold text-foreground">{value}</p>
      {sub && <p className="mt-0.5 text-[10px] text-muted-foreground">{sub}</p>}
    </div>
  )
}

function BackupSection() {
  const { refreshVideos, refreshTags, refreshCountries, refreshScenes, refreshPersons, refreshFaces } = useApp()
  const { confirm, dialog } = useConfirm()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'export' | 'import' | null>(null)

  const handleExport = async () => {
    setBusy('export')
    try {
      const result = await api.exportAppData()
      toast(`Exported ${result.filename} (${formatFileSize(result.size)}) with tags, ratings, face clusters, watch history and scan paths`, 'success')
    } catch (err) {
      toast(`Export failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleImportFile = async (file: File) => {
    const ok = await confirm(`Replace all current data with "${file.name}"?\nThe import replaces tags, ratings, face clusters, watch history and scan paths; the current data is backed up into data/ first.`)
    if (!ok) return
    setBusy('import')
    try {
      const result = await api.importAppData(file)
      await Promise.all([refreshVideos(), refreshTags(), refreshCountries(), refreshScenes(), refreshPersons(), refreshFaces()])
      const counts = result.counts
      toast(`Imported ${counts.tags} tags · ${counts.videos} video metadata entries · ${counts.faces} faces · ${counts.watchRecords} watch records${result.backup ? ` (previous data backed up as ${result.backup})` : ''}`, 'success')
    } catch (err) {
      toast(`Import failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-2">
        <DatabaseBackup className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Backup & Restore</h3>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground mb-3">
        Exports a JSON file with all data (tags, ratings, face clusters, watch history, scan paths). Importing replaces the current data with the chosen file; a backup is written into data/ first and the last 5 are kept. Thumbnail, screenshot and face image caches are unaffected.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={handleExport}>
          {busy === 'export' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1 h-3.5 w-3.5" />}
          Export app-data.json
        </Button>
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => fileInputRef.current?.click()}>
          {busy === 'import' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Upload className="mr-1 h-3.5 w-3.5" />}
          Import backup
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void handleImportFile(file)
          }}
        />
      </div>
      {dialog}
    </section>
  )
}

function ScanPathsSection({
  scanPaths,
  onAdd,
  onRemove,
}: {
  scanPaths: string[]
  onAdd: (path: string) => Promise<void>
  onRemove: (path: string) => Promise<void>
}) {
  const [newPath, setNewPath] = useState('')
  const [isAdding, setIsAdding] = useState(false)

  const handleAdd = async () => {
    if (!newPath.trim()) return
    setIsAdding(true)
    try {
      await onAdd(newPath.trim())
      setNewPath('')
      toast('Folder added and scanned', 'success')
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
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        Add folders containing video files. All subdirectories will be scanned.
      </p>

      {/* Add new path */}
      <div className="flex gap-2 mb-4">
        <input
          type="text"
          placeholder="Enter folder path, e.g. D:\Videos"
          value={newPath}
          onChange={e => setNewPath(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleAdd()}
          className="flex-1 h-9 rounded-lg border border-border bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary transition-smooth"
        />
        <Button onClick={handleAdd} disabled={isAdding || !newPath.trim()} size="sm">
          <FolderPlus className="h-4 w-4 mr-1" />
          Add
        </Button>
      </div>

      {/* Path list */}
      <div className="space-y-2">
        {scanPaths.map(p => (
          <div key={p} className="flex items-center justify-between rounded-lg border border-border bg-surface px-4 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" />
              <span className="text-sm text-foreground truncate">{p}</span>
            </div>
            <button
              onClick={() => { onRemove(p); toast('Folder removed', 'info') }}
              className="ml-2 rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        {scanPaths.length === 0 && (
          <div className="rounded-lg border border-dashed border-border px-6 py-8 text-center">
            <FolderOpen className="h-8 w-8 text-muted-foreground/30 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">No folders added yet</p>
            <p className="text-xs text-muted-foreground mt-1">Add a folder to start scanning for videos</p>
          </div>
        )}
      </div>
    </section>
  )
}


function FaceManagementSection({
  clusters,
  onRename,
  onDelete,
  onMerge,
}: {
  clusters: FaceClusterInfo[]
  onRename: (id: string, name: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onMerge: (sourceId: string, targetId: string) => Promise<void>
}) {
  const [editId, setEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [mergeId, setMergeId] = useState<string | null>(null)
  const [mergeTarget, setMergeTarget] = useState('')
  const [renameConflict, setRenameConflict] = useState<{ source: FaceClusterInfo; name: string; targets: FaceClusterInfo[] } | null>(null)

  const handleRename = async (id: string) => {
    const name = editName.trim()
    if (!name) return
    const duplicates = findSameNameClusters(clusters, id, name)
    if (duplicates.length > 0) {
      const source = clusters.find(c => c.id === id)
      if (!source) return
      setRenameConflict({ source, name, targets: duplicates })
      return
    }
    try {
      await onRename(id, name)
      setEditId(null)
      toast('Person renamed', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to rename', 'error')
    }
  }

  const handleDelete = async (id: string) => {
    try {
      await onDelete(id)
      setConfirmDeleteId(null)
      toast('Person removed', 'info')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to delete', 'error')
    }
  }

  const handleMerge = async () => {
    if (!mergeId || !mergeTarget) return
    try {
      await onMerge(mergeId, mergeTarget)
      setMergeId(null)
      setMergeTarget('')
      toast('People merged', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to merge', 'error')
    }
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <ScanFace className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">People (Face Recognition)</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        People are detected automatically from video frames. Rename, merge or remove groups here.
      </p>

      <div className="space-y-2">
        {clusters.map(c => (
          <div key={c.id} className="rounded-lg border border-border bg-surface p-3">
            {editId === c.id ? (
              <div className="space-y-3 animate-fade-in">
                <input
                  type="text"
                  value={editName}
                  onChange={e => setEditName(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && handleRename(c.id)}
                  autoFocus
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary transition-smooth"
                />
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => handleRename(c.id)}>Save</Button>
                  <Button variant="ghost" size="sm" onClick={() => setEditId(null)}>Cancel</Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <img src={c.repFaceUrl} alt={c.name} className="h-9 w-9 rounded-full border border-border object-cover" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{c.name}</p>
                      <p className="text-xs text-muted-foreground">{c.videoIds.length} video{c.videoIds.length !== 1 ? 's' : ''} · {c.faceCount} face{c.faceCount !== 1 ? 's' : ''}</p>
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button
                      onClick={() => { setEditId(c.id); setEditName(c.name); setConfirmDeleteId(null); setMergeId(null) }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => { setMergeId(mergeId === c.id ? null : c.id); setMergeTarget(''); setConfirmDeleteId(null) }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
                    >
                      Merge
                    </button>
                    <button
                      onClick={() => { setConfirmDeleteId(confirmDeleteId === c.id ? null : c.id); setMergeId(null) }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
                    >
                      {confirmDeleteId === c.id ? 'Confirm?' : 'Delete'}
                    </button>
                  </div>
                </div>
                {confirmDeleteId === c.id && (
                  <div className="mt-2 flex items-center justify-between rounded-md bg-destructive/10 px-3 py-2 animate-fade-in">
                    <p className="text-xs text-foreground">Delete “{c.name}” and its face data?</p>
                    <Button variant="destructive" size="sm" onClick={() => handleDelete(c.id)}>Delete</Button>
                  </div>
                )}
                {mergeId === c.id && (
                  <div className="mt-2 flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2 animate-fade-in">
                    <select
                      value={mergeTarget}
                      onChange={e => setMergeTarget(e.target.value)}
                      className="h-8 flex-1 rounded-md border border-border bg-surface px-2 text-sm text-foreground focus:border-primary focus:outline-none"
                    >
                      <option value="">Select person to merge into…</option>
                      {clusters.filter(o => o.id !== c.id).map(o => (
                        <option key={o.id} value={o.id}>{o.name}</option>
                      ))}
                    </select>
                    <Button size="sm" disabled={!mergeTarget} onClick={handleMerge}>
                      <GitMerge className="h-3.5 w-3.5 mr-1" />
                      Merge
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        ))}
        {clusters.length === 0 && (
          <div className="rounded-lg border border-dashed border-border px-6 py-6 text-center">
            <ScanFace className="h-8 w-8 text-muted-foreground/30 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">No people detected yet</p>
            <p className="text-xs text-muted-foreground mt-1">They appear automatically as videos are scanned</p>
          </div>
        )}
      </div>
      {renameConflict && (
        <RenameMergeConfirmDialog
          source={renameConflict.source}
          targets={renameConflict.targets}
          newName={renameConflict.name}
          onClose={() => setRenameConflict(null)}
          onRenameOnly={async () => {
            await onRename(renameConflict.source.id, renameConflict.name)
            setRenameConflict(null)
            setEditId(null)
            toast('Person renamed', 'success')
          }}
          onMerge={async target => {
            await onMerge(renameConflict.source.id, target.id)
            setRenameConflict(null)
            setEditId(null)
            toast('People merged', 'success')
          }}
        />
      )}
    </section>
  )
}

function ListManagementSection({
  icon,
  title,
  description,
  items,
  onUpdate,
}: {
  icon: React.ReactNode
  title: string
  description: string
  items: string[]
  onUpdate: (list: string[]) => Promise<void>
}) {
  const [newItem, setNewItem] = useState('')

  const handleAdd = async () => {
    const val = newItem.trim()
    if (!val || items.includes(val)) return
    await onUpdate([...items, val])
    setNewItem('')
    toast(`${title} item added`, 'success')
  }

  const handleRemove = async (item: string) => {
    await onUpdate(items.filter(i => i !== item))
    toast(`${title} item removed`, 'info')
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        {icon}
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">{description}</p>

      {/* Add new */}
      <div className="flex gap-2 mb-4">
        <input
          type="text"
          placeholder={`Add new ${title.toLowerCase()} item`}
          value={newItem}
          onChange={e => setNewItem(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleAdd()}
          className="flex-1 h-9 rounded-lg border border-border bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary transition-smooth"
        />
        <Button onClick={handleAdd} disabled={!newItem.trim()} size="sm">
          <Plus className="h-4 w-4 mr-1" />
          Add
        </Button>
      </div>

      {/* List */}
      <div className="flex flex-wrap gap-2">
        {items.map(item => (
          <div
            key={item}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-sm text-foreground"
          >
            <span>{item}</span>
            <button
              onClick={() => handleRemove(item)}
              className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        {items.length === 0 && (
          <p className="text-xs text-muted-foreground">No items yet. Add some above.</p>
        )}
      </div>
    </section>
  )
}
