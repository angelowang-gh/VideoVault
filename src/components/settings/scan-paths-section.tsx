import { useEffect, useState } from 'react'
import { FolderPlus, FolderOpen, Trash2 } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '../ui/button'
import { FolderPicker } from '../folder-picker'
import { toast } from '../ui/toast'
import type { ScanPathHealth, ScanPathStatus } from '@/lib/types'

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

export function ScanPathsSection({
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
  const [picking, setPicking] = useState(false)
  const [health, setHealth] = useState<ScanPathHealth[]>([])

  // Reachability per folder, refetched whenever the folder list changes — an
  // unplugged external drive must be visible here, not just silently missing
  // from the library.
  useEffect(() => {
    let cancelled = false
    api.getScanHealth()
      .then(({ paths }) => { if (!cancelled) setHealth(paths) })
      .catch(() => { /* badges are informational */ })
    return () => { cancelled = true }
  }, [scanPaths])

  const healthByPath = new Map(health.map(entry => [entry.path, entry.status]))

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

      {/* Path list */}
      <div className="space-y-2">
        {scanPaths.map(p => {
          const status = healthByPath.get(p)
          return (
            <div key={p} className="flex items-center justify-between rounded-lg border border-border bg-surface px-4 py-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="text-sm text-foreground truncate">{p}</span>
                {status && (
                  <span className="ml-1 flex items-center gap-1.5 shrink-0" title={status === 'online' ? 'Folder is readable' : 'Videos in this folder are temporarily missing from the library'}>
                    <span className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]}`} />
                    <span className="text-[11px] text-muted-foreground">{STATUS_LABEL[status]}</span>
                  </span>
                )}
              </div>
              <button
                onClick={() => { onRemove(p); toast('Folder removed', 'info') }}
                className="ml-2 rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
              >
                <Trash2 className="h-4 w-4" />
              </button>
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
    </section>
  )
}
