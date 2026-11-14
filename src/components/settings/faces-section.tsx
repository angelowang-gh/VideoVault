import { useState } from 'react'
import { GitMerge, ScanFace } from 'lucide-react'
import { api, isLocalClient } from '@/lib/api'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { RenameMergeConfirmDialog, findSameNameClusters } from '../person-rename-merge'
import { FaceEnginePanel } from '../face-engine-panel'
import { toast } from '../ui/toast'
import { useReviewedFaceMerge } from '../face-merge-review'
import type { FaceClusterInfo } from '@/lib/types'

export function FaceManagementSection({
  clusters,
  onRename,
  onDelete,
  onMerge,
}: {
  clusters: FaceClusterInfo[]
  onRename: (id: string, name: string) => Promise<void>
  onDelete: (id: string, previewToken: string) => Promise<void>
  onMerge: (sourceId: string, targetId: string, previewToken: string) => Promise<void>
}) {
  const { mergeFaceClusters, dialog: mergeDialog } = useReviewedFaceMerge(onMerge)
  const { confirm, dialog } = useConfirm()
  const [mergeBusy, setMergeBusy] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [deleteBusy, setDeleteBusy] = useState<string | null>(null)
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

  // Deleting a group drops every member face, so the confirmation names what
  // the server says it will destroy instead of only the group name.
  const handleDelete = async (id: string) => {
    if (deleteBusy) return
    setDeleteBusy(id)
    try {
      const impact = await api.getFaceClusterDeleteImpact(id)
      const faces = impact.faces === 1 ? '1 face' : `${impact.faces} faces`
      const videos = impact.videos === 1 ? '1 video' : `${impact.videos} videos`
      const ok = await confirm(
        `Delete the person "${impact.name}"?\n${faces} from ${videos} will be removed permanently and those videos become unanalyzed for faces (the pipeline re-detects them later, minus faces you marked as false positives). This cannot be undone.`,
      )
      if (!ok) return
      await onDelete(id, impact.previewToken)
      toast(`Person "${impact.name}" removed (${faces} discarded)`, 'info')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to delete', 'error')
    } finally {
      setDeleteBusy(null)
    }
  }

  const handleMerge = async () => {
    if (!mergeId || !mergeTarget || mergeBusy) return
    setMergeBusy(true)
    try {
      if (!await mergeFaceClusters(mergeId, mergeTarget)) return
      setMergeId(null)
      setMergeTarget('')
      toast('People merged', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to merge', 'error')
    } finally {
      setMergeBusy(false)
    }
  }

  return (
    <section>
      <FaceEnginePanel className="mb-6" />
      <div className="flex items-center gap-2 mb-4">
        <ScanFace className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">People (Face Recognition)</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        People are detected automatically by the server, even with the browser closed. Rename, merge or remove groups here — deleting a group re-queues its videos for detection (faces you marked as false positives stay removed).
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
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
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
                      onClick={() => { setEditId(c.id); setEditName(c.name); setMergeId(null) }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => { setMergeId(mergeId === c.id ? null : c.id); setMergeTarget('') }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
                    >
                      Merge
                    </button>
                    {/* Deleting a person is host-only; hide the affordance on
                        LAN devices rather than answering 403. */}
                    {isLocalClient && (
                      <button
                        onClick={() => { setMergeId(null); void handleDelete(c.id) }}
                        disabled={deleteBusy === c.id}
                        className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth disabled:opacity-50"
                      >
                        {deleteBusy === c.id ? 'Checking…' : 'Delete'}
                      </button>
                    )}
                  </div>
                </div>
                {mergeId === c.id && (
                  <div className="mt-2 flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2 animate-fade-in">
                    <select
                      aria-label="Person to keep after merging"
                      value={mergeTarget}
                      disabled={mergeBusy}
                      onChange={e => setMergeTarget(e.target.value)}
                      className="h-8 flex-1 rounded-md border border-border bg-surface px-2 text-sm text-foreground focus-visible:border-primary focus-visible:outline-none"
                    >
                      <option value="">Select person to merge into…</option>
                      {clusters.filter(o => o.id !== c.id).map(o => (
                        <option key={o.id} value={o.id}>{o.name}</option>
                      ))}
                    </select>
                    <Button size="sm" disabled={!mergeTarget || mergeBusy} onClick={handleMerge}>
                      <GitMerge className="h-3.5 w-3.5 mr-1" />
                      {mergeBusy ? 'Reviewing…' : 'Review merge'}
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
            if (!await mergeFaceClusters(renameConflict.source.id, target.id)) return
            setRenameConflict(null)
            setEditId(null)
            toast('People merged', 'success')
          }}
        />
      )}
      {mergeDialog}
      {dialog}
    </section>
  )
}
