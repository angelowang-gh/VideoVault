import { useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useApp } from '@/lib/store'
import { api, isLocalClient } from '@/lib/api'
import { formatFileSize } from '@/lib/utils'
import { Loader2, RotateCcw, Trash2, Video, XCircle } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'

// In-app trash: videos deleted to the Windows recycle bin, listed here with
// one-click restore (the file returns to its original path and its tags,
// rating, watch progress and collection membership come back with it).
export function TrashPage() {
  const { trashItems, restoreFromTrash, restoreAllFromTrash, discardTrashRecord, purgeTrashItem } = useApp()
  const { confirm, dialog } = useConfirm()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [restoringAll, setRestoringAll] = useState(false)
  // Trash accumulates every deleted video until it is cleared, so the list is
  // windowed like the library grid instead of mounting all rows at once.
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowVirtualizer = useVirtualizer({
    count: trashItems.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 76,
    overscan: 8,
    getItemKey: index => trashItems[index].videoId,
  })

  const restore = async (videoId: string, name: string) => {
    if (busyId) return
    setBusyId(videoId)
    try {
      await restoreFromTrash(videoId)
      toast(`Restored "${name}" to its original location`, 'success')
    } catch (err) {
      toast(`Restore failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const discard = async (videoId: string, name: string) => {
    if (busyId) return
    const ok = await confirm(`Remove the restore record for "${name}"?\nThe file stays in the recycle bin, but its tags, rating and watch progress can no longer be restored by this app.`)
    if (!ok) return
    setBusyId(videoId)
    try {
      await discardTrashRecord(videoId)
      toast('Restore record removed', 'info')
    } catch (err) {
      toast(`Operation failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const purge = async (videoId: string) => {
    if (busyId) return
    setBusyId(videoId)
    try {
      // The purge destroys the recycled file and scrubs it out of the daily
      // backups, so the server states the scope first and only accepts the
      // write that matches it.
      const impact = await api.getTrashPurgeImpact(videoId)
      const ok = await confirm(
        `Permanently delete "${impact.name}" from disk?\n${impact.path}\n`
        + 'The recycle-bin entry is destroyed, its metadata is removed and the daily backups are scrubbed, so nothing can bring this file back. This cannot be undone.',
      )
      if (!ok) return
      const { purged, backupsScrubbed } = await purgeTrashItem(videoId, impact.previewToken)
      if (purged > 0) {
        toast(`"${impact.name}" was permanently deleted from disk`
          + (backupsScrubbed > 0 ? ` and scrubbed from ${backupsScrubbed} daily backup(s)` : ''), 'success')
      } else {
        toast(`"${impact.name}" was not found in the recycle bin (it may have been emptied already); the restore record was removed`, 'info')
      }
    } catch (err) {
      toast(`Purge failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const revealFolder = async (videoId: string, name: string) => {
    try {
      await api.revealTrashFolder(videoId)
    } catch (err) {
      toast(`Could not open the folder of "${name}": ${(err as Error).message}`, 'error')
    }
  }

  const restoreAll = async () => {
    if (restoringAll || trashItems.length === 0) return
    const ids = trashItems.map(item => item.videoId)
    const ok = await confirm(`Restore all ${ids.length} video(s) to their original locations?`)
    if (!ok) return
    setRestoringAll(true)
    // One library reload at the end instead of one per item: the old loop made
    // "restore all" progressively slower and hammered the server with N full
    // video-list fetches.
    const { restored, failed } = await restoreAllFromTrash(ids)
    setRestoringAll(false)
    if (failed > 0) toast(`Restored ${restored}, ${failed} failed (retry later or restore manually from the recycle bin)`, 'error')
    else toast(`Restored all ${restored} video(s)`, 'success')
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <Trash2 className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">Trash</h2>
          <span className="text-xs text-muted-foreground">{trashItems.length}</span>
        </div>
        {isLocalClient && trashItems.length > 0 && (
          <Button variant="outline" size="sm" disabled={restoringAll} onClick={restoreAll}>
            {restoringAll ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1" />}
            Restore all
          </Button>
        )}
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {trashItems.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <Video className="h-8 w-8" />
            <p className="text-sm">Trash is empty</p>
            <p className="text-xs">Deleted videos first go to the system recycle bin; a restorable record (with tags, rating and watch progress) is kept here</p>
          </div>
        ) : (
          <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
            {rowVirtualizer.getVirtualItems().map(virtualRow => {
              const item = trashItems[virtualRow.index]
              return (
                <div
                  key={item.videoId}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  className="pb-2"
                  style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${virtualRow.start}px)` }}
                >
                  <div className="flex items-center gap-3 rounded-lg border border-border bg-surface p-3 transition-smooth hover:border-primary/40">
                <Trash2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground" title={item.name}>{item.name}</p>
                  {isLocalClient ? (
                    <button
                      type="button"
                      title={`Open the folder in Explorer: ${item.path}`}
                      onClick={() => void revealFolder(item.videoId, item.name)}
                      className="mt-0.5 block max-w-full truncate text-left text-[11px] text-muted-foreground hover:text-primary hover:underline underline-offset-2 transition-smooth cursor-pointer"
                    >
                      {item.path}
                    </button>
                  ) : (
                    <p className="mt-0.5 block max-w-full truncate text-[11px] text-muted-foreground">{item.path}</p>
                  )}
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {formatFileSize(item.size)}
                    <span className="mx-1">·</span>
                    Deleted {new Date(item.deletedAt).toLocaleString()}
                  </p>
                </div>
                {isLocalClient && (
                  <span className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyId !== null || restoringAll}
                      onClick={() => restore(item.videoId, item.name)}
                    >
                      {busyId === item.videoId ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1" />}
                      Restore
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      disabled={busyId !== null || restoringAll}
                      title="Permanently delete the file from disk (purges its recycle bin entry; cannot be undone)"
                      onClick={() => purge(item.videoId)}
                    >
                      {busyId === item.videoId ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <XCircle className="h-3.5 w-3.5 mr-1" />}
                      Delete permanently
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      disabled={busyId !== null || restoringAll}
                      title="Remove the restore record only; the file stays in the recycle bin"
                      onClick={() => discard(item.videoId, item.name)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </span>
                )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
      {dialog}
    </div>
  )
}
