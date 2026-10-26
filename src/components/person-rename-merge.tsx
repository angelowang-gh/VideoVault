import { useEffect, useRef, useState } from 'react'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'
import type { FaceClusterInfo } from '@/lib/types'

export function findSameNameClusters(clusters: FaceClusterInfo[], excludeId: string, name: string) {
  const normalized = name.trim().toLocaleLowerCase()
  if (!normalized) return []
  return clusters.filter(c => c.id !== excludeId && c.name.trim().toLocaleLowerCase() === normalized)
}

export function RenameMergeConfirmDialog({ source, targets, newName, onClose, onRenameOnly, onMerge }: {
  source: FaceClusterInfo
  targets: FaceClusterInfo[]
  newName: string
  onClose: () => void
  onRenameOnly: () => Promise<void>
  onMerge: (target: FaceClusterInfo) => Promise<void>
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '')
  const [busy, setBusy] = useState<'rename' | 'merge' | null>(null)
  const [error, setError] = useState('')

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

  const run = (kind: 'rename' | 'merge', action: () => Promise<void>) => async () => {
    if (submitting.current) return
    submitting.current = true
    setBusy(kind)
    setError('')
    try {
      await action()
    } catch (err) {
      setError(`Operation failed: ${(err as Error).message}`)
    } finally {
      submitting.current = false
      setBusy(null)
    }
  }

  const target = targets.find(c => c.id === targetId) ?? targets[0]

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="rename-merge-title"
      aria-describedby="rename-merge-description"
      onCancel={e => { e.preventDefault(); if (!submitting.current) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !submitting.current) onClose() }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="rename-merge-title" className="text-base font-semibold">Duplicate person name detected</h3>
        <p id="rename-merge-description" className="mt-2 text-sm text-muted-foreground">
          While renaming "{source.name}" to "{newName}", an existing person with that name was found. Choose how to proceed.
        </p>
        <fieldset disabled={busy !== null} className="mt-4 grid grid-cols-2 gap-3">
          <legend className="sr-only">Pick which same-named person to keep</legend>
          <PersonSummary person={source} highlight />
          {targets.length === 1 ? (
            <PersonSummary person={targets[0]} />
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">Merge into which same-named person:</p>
              {targets.map(candidate => (
                <label key={candidate.id} className={cn(
                  'flex cursor-pointer items-center gap-2 rounded-lg border p-2',
                  targetId === candidate.id ? 'border-primary bg-primary/5' : 'border-border',
                )}>
                  <input
                    type="radio"
                    name="rename-merge-target"
                    checked={targetId === candidate.id}
                    onChange={() => setTargetId(candidate.id)}
                    className="accent-primary"
                  />
                  <img src={candidate.repFaceUrl} alt={candidate.name} className="h-10 w-10 shrink-0 rounded-full border border-border bg-surface object-cover" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-foreground">{candidate.name}</span>
                    <span className="block text-xs text-muted-foreground">{candidate.videoIds.length} video(s) · {candidate.faceCount} faces</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
        {target && (
          <p className="mt-4 break-words text-sm">
            After merging, all videos and faces of "{source.name}" move to "{target.name}", keeping that name.
          </p>
        )}
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          Next, review the server's historical counts, including unloaded folders. No videos or face images are deleted. Undo is available in Merge history while relevant people and face ownership remain unchanged, including background analysis.
        </p>
        {error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <Button ref={cancelRef} variant="outline" disabled={busy !== null} onClick={onClose}>Cancel</Button>
          <Button variant="outline" disabled={busy !== null} onClick={run('rename', onRenameOnly)}>
            {busy === 'rename' ? 'Saving…' : 'Rename only, keep both'}
          </Button>
          <Button disabled={busy !== null || !target} onClick={run('merge', () => onMerge(target))}>
            {busy === 'merge' ? 'Reviewing…' : 'Review merge'}
          </Button>
        </div>
      </div>
    </dialog>
  )
}

function PersonSummary({ person, highlight }: { person: FaceClusterInfo; highlight?: boolean }) {
  return (
    <div className={cn('min-w-0 rounded-lg border p-3', highlight ? 'border-primary bg-primary/5' : 'border-border')}>
      <img src={person.repFaceUrl} alt={person.name} className="mx-auto h-20 w-20 rounded-full border border-border bg-surface object-cover" />
      <p className="mt-2 truncate text-center text-sm font-medium text-foreground" title={person.name}>{person.name}</p>
      <p className="mt-1 text-center text-xs text-muted-foreground">
        {person.videoIds.length} video(s) · {person.faceCount} faces
      </p>
      {highlight && <p className="mt-1 text-center text-xs text-primary">Renaming…</p>}
    </div>
  )
}
