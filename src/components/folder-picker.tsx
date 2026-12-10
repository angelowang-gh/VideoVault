import { useCallback, useEffect, useState } from 'react'
import { Archive, ArrowUp, Folder, HardDrive, Loader2 } from 'lucide-react'
import { api } from '@/lib/api'
import { useModalA11y } from '@/lib/use-modal-a11y'
import { Button } from './ui/button'
import type { FolderListing } from '@/lib/types'

// Modal picker over the server's directory-listing endpoint, so adding a scan
// path never requires typing a Windows path by hand. Renders drives at the
// root and descends level by level; "Select" picks the current folder.
//
// `select="model-zip"` lists .zip files beside the folders instead: clicking
// one hands its full path to onPick (the model import needs a file, not a
// directory), and the footer explains that instead of offering a folder.
export function FolderPicker({ open, title, onClose, onPick, select = 'folder' }: {
  open: boolean
  title: string
  onClose: () => void
  onPick: (path: string) => void
  select?: 'folder' | 'model-zip'
}) {
  const [listing, setListing] = useState<FolderListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const listZips = select === 'model-zip'

  const load = useCallback(async (path?: string) => {
    setLoading(true)
    setError(null)
    try {
      setListing(await api.getBrowseDir(path, listZips ? 'zip' : undefined))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }, [listZips])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const shellRef = useModalA11y<HTMLDivElement>(onClose, open)

  if (!open) return null
  const current = listing?.current ?? null

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 animate-fade-in" onClick={onClose}>
      <div
        ref={shellRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="flex max-h-[80dvh] w-[calc(100%-2rem)] max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card-hover outline-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        </div>

        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={!listing?.parent || loading}
            onClick={() => void load(listing?.parent ?? undefined)}
            title="Up one level"
          >
            <ArrowUp className="h-4 w-4" />
          </Button>
          <span className="min-w-0 flex-1 truncate text-xs tabular-nums text-muted-foreground" title={current ?? ''}>
            {current ?? 'This PC'}
          </span>
        </div>

        <div className="min-h-48 flex-1 overflow-y-auto scrollbar-thin p-2">
          {loading && (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading folders…
            </div>
          )}
          {!loading && error && (
            <div className="px-3 py-8 text-center text-xs text-destructive">{error}</div>
          )}
          {!loading && !error && listing && (
            <div className="space-y-0.5">
              {listing.entries.map(entry => (
                entry.kind === 'zip' ? (
                  <button
                    key={entry.path}
                    onClick={() => onPick(entry.path)}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-foreground transition-smooth hover:bg-surface-hover"
                  >
                    <Archive className="h-4 w-4 shrink-0 text-primary" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                ) : (
                  <button
                    key={entry.path}
                    onClick={() => void load(entry.path)}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-foreground transition-smooth hover:bg-surface-hover"
                  >
                    {listing.parent === null
                      ? <HardDrive className="h-4 w-4 shrink-0 text-muted-foreground" />
                      : <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />}
                    <span className="truncate">{entry.name}</span>
                  </button>
                )
              ))}
              {listing.entries.length === 0 && (
                <p className="px-3 py-8 text-center text-xs text-muted-foreground">No subfolders here</p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          {listZips && (
            <p className="mr-auto text-xs text-muted-foreground">Choose a .zip file above to import it</p>
          )}
          <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
          {!listZips && (
            <Button
              size="sm"
              disabled={!current || loading}
              onClick={() => current && onPick(current)}
            >
              Select this folder
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
