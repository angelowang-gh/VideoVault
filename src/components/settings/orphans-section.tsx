import { useState } from 'react'
import { api, isLocalClient } from '@/lib/api'
import { FileWarning, ScanSearch, Trash2, Loader2, Unplug } from 'lucide-react'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { formatFileSize } from '@/lib/utils'
import { toast } from '../ui/toast'
import type { OrphanEntry, ScanPathHealth } from '@/lib/types'

export function OrphanDataSection() {
  const { confirm, dialog } = useConfirm()
  const [scanning, setScanning] = useState(false)
  const [entries, setEntries] = useState<OrphanEntry[] | null>(null)
  const [unreachable, setUnreachable] = useState<ScanPathHealth[]>([])
  const [cleaning, setCleaning] = useState<string | null>(null)

  const scan = async () => {
    setScanning(true)
    try {
      const { entries, scanHealth } = await api.getOrphans()
      setEntries(entries)
      setUnreachable(scanHealth.complete
        ? []
        : scanHealth.paths.filter(entry => entry.status !== 'online' || entry.unreadableDirs > 0))
      if (entries.length === 0) toast('No orphaned data found — the library is clean', 'success')
    } catch (err) {
      toast(`Scan failed: ${(err as Error).message}`, 'error')
    } finally {
      setScanning(false)
    }
  }

  // The write is irreversible and also scrubs these ids from the daily
  // backups, so the server demands a preview token: ask for the current
  // impact first, name it in the confirmation, then clean exactly those ids.
  const clean = async (ids: string[]) => {
    setCleaning(ids.join(','))
    try {
      const preview = await api.previewOrphanCleanup(ids)
      if (preview.targets === 0) {
        toast('Nothing to clean — those records belong to live videos now', 'info')
        return
      }
      const targets = preview.entries.map(entry => entry.id)
      const count = preview.targets
      const ok = await confirm(
        `Permanently clean ${count} orphaned entr${count === 1 ? 'y' : 'ies'}?\n`
        + 'Their metadata (tags, ratings, watch progress, faces) and cached images will be removed, and those records are also scrubbed from the daily backups. This cannot be undone.',
      )
      if (!ok) return
      const { cleaned } = await api.cleanupOrphans(targets, preview.previewToken)
      setEntries(e => (e ? e.filter(entry => !targets.includes(entry.id)) : e))
      toast(`Cleaned ${cleaned} orphaned entr${cleaned === 1 ? 'y' : 'ies'}`, 'success')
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
        {isLocalClient && entries && entries.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={cleaning !== null || unreachable.length > 0}
            title={unreachable.length > 0 ? 'Cleanup is blocked while some folders are unreachable' : undefined}
            onClick={() => clean(entries.map(entry => entry.id))}
          >
            {cleaning === entries.map(entry => entry.id).join(',') ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
            Clean all {entries.length}
          </Button>
        )}
        {entries && entries.length === 0 && <span className="text-xs text-muted-foreground">Nothing to clean.</span>}
      </div>
      {unreachable.length > 0 && (
        <div className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5">
          <div className="flex items-center gap-2">
            <Unplug className="h-4 w-4 shrink-0 text-amber-500" />
            <p className="text-xs font-medium text-foreground">
              Cleanup is disabled — {unreachable.length === 1 ? 'this folder is' : 'these folders are'} not readable right now:
            </p>
          </div>
          <ul className="mt-1.5 ml-6 space-y-0.5">
            {unreachable.map(entry => (
              <li key={entry.path} className="truncate text-[11px] text-muted-foreground" title={entry.path}>
                {entry.path} · {entry.status === 'offline' ? 'offline'
                  : entry.status === 'failed' ? 'unreadable'
                  : `${entry.unreadableDirs} unreadable subfolder${entry.unreadableDirs === 1 ? '' : 's'}`}
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
            Their videos would wrongly appear as orphans below. Reconnect the folders and scan again; removing a folder from Video Folders also re-enables cleanup.
          </p>
        </div>
      )}
      {entries && entries.length > 0 && (
        <div className="mt-3 space-y-1.5 max-h-64 overflow-y-auto scrollbar-thin">
          {entries.map(entry => (
            <div key={entry.id} className="flex items-center gap-3 rounded-lg border border-border bg-surface px-2.5 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-foreground" title={entry.name}>{entry.name}</p>
                <p className="truncate text-[11px] text-muted-foreground" title={entry.id}>
                  {entry.id}
                  {entry.size !== null && entry.size > 0 ? ` · ${formatFileSize(entry.size)}` : ''}
                  <span className="ml-2 rounded bg-surface-hover px-1 text-[10px] uppercase">{entry.kinds.join('/')}</span>
                </p>
              </div>
              {isLocalClient && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive shrink-0"
                  disabled={cleaning !== null || unreachable.length > 0}
                  title={unreachable.length > 0 ? 'Cleanup is blocked while some folders are unreachable' : 'Clean this orphaned entry'}
                  onClick={() => clean([entry.id])}
                >
                  {cleaning === entry.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {dialog}
    </section>
  )
}
