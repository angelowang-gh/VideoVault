import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '@/lib/store'
import { canManage } from '@/lib/api'
import { BookmarkPlus, Check, ChevronDown, Loader2, X } from 'lucide-react'
import { Button } from './ui/button'
import { toast } from './ui/toast'
import { cn } from '@/lib/utils'

const PANEL_WIDTH = 208

// Dropdown for assigning videos to collections. Shows every collection
// with a check mark when all given videos are already in it; clicking toggles
// membership. A create field at the bottom makes a new collection and adds to it.
// The panel renders through a portal with fixed positioning: video cards clip
// their content with overflow-hidden, which would cut an absolutely-positioned
// dropdown at the card edge.
export function AddToCollectionButton({ videoIds, openUp = false }: {
  videoIds: string[]
  openUp?: boolean
}) {
  const { collections, addToCollection, removeFromCollection, createCollection } = useApp()
  const [open, setOpen] = useState(false)
  const [panelPos, setPanelPos] = useState<{ top: number; left: number; up: boolean } | null>(null)
  const [newName, setNewName] = useState('')
  const [busyId, setBusyId] = useState<string | 'create' | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const openPanel = () => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    // Estimated panel height (list cap + create row); prefer opening downward
    // unless it would leave the viewport.
    const estimatedHeight = 240
    const up = openUp || rect.bottom + estimatedHeight > window.innerHeight - 8
    setPanelPos({
      top: up ? rect.top - 4 : rect.bottom + 4,
      left: Math.max(8, Math.min(rect.right - PANEL_WIDTH, window.innerWidth - PANEL_WIDTH - 8)),
      up,
    })
    setOpen(true)
  }

  // Any scroll outside the panel would detach the fixed panel from its anchor;
  // close instead of chasing the position.
  useEffect(() => {
    if (!open) return
    const onScroll = (event: Event) => {
      if (panelRef.current && event.target instanceof Node && panelRef.current.contains(event.target)) return
      setOpen(false)
    }
    const onResize = () => setOpen(false)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  const containedBy = (id: string) => {
    const items = collections.find(c => c.id === id)?.items ?? []
    return videoIds.every(videoId => items.some(item => item.videoId === videoId))
  }

  const toggle = async (id: string) => {
    if (busyId) return
    const collection = collections.find(c => c.id === id)
    if (!collection) return
    setBusyId(id)
    const adding = !containedBy(id)
    try {
      if (adding) await addToCollection(id, videoIds)
      else await removeFromCollection(id, videoIds)
      toast(adding
        ? `Added to collection "${collection.name}"`
        : `Removed from collection "${collection.name}"`, 'success')
    } catch (err) {
      toast(`Failed to update collection: ${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const handleCreate = async () => {
    const name = newName.trim()
    if (!name || busyId) return
    setBusyId('create')
    try {
      const collection = await createCollection(name)
      if (videoIds.length > 0) await addToCollection(collection.id, videoIds)
      toast(`Created collection "${collection.name}" with ${videoIds.length} video(s)`, 'success')
      setNewName('')
      setOpen(false)
    } catch (err) {
      toast(`Failed to create collection: ${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  // Collection membership is a shared write: the affordance is manager-only.
  // The check sits after every hook so the hook order stays unconditional.
  if (!canManage()) return null

  return (
    <div className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={`Add ${videoIds.length === 1 ? 'this video' : `${videoIds.length} videos`} to a collection`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Add to collection"
        onClick={() => (open ? setOpen(false) : openPanel())}
        className={cn(
          'flex items-center gap-1 rounded-md p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground',
          open && 'bg-surface-hover text-foreground',
        )}
      >
        <BookmarkPlus className="h-3.5 w-3.5" />
        <ChevronDown className="h-2.5 w-2.5" />
      </button>
      {open && panelPos && createPortal(
        <>
          <div className="fixed inset-0 z-[60]" aria-hidden="true" onClick={() => setOpen(false)} />
          <div
            ref={panelRef}
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }}
            style={{
              position: 'fixed',
              top: panelPos.top,
              left: panelPos.left,
              ...(panelPos.up ? { transform: 'translateY(-100%)' } : {}),
            }}
            className="z-[70] w-52 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in"
          >
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Add to collection</p>
            <div className="max-h-48 overflow-y-auto scrollbar-thin">
              {collections.map(collection => {
                const contained = containedBy(collection.id)
                return (
                  <button
                    key={collection.id}
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void toggle(collection.id)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-smooth hover:bg-surface-hover disabled:opacity-50"
                  >
                    <span className="min-w-0 flex-1 truncate" title={collection.name}>{collection.name}</span>
                    {busyId === collection.id ? (
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
                    ) : contained ? (
                      <Check className="h-3 w-3 shrink-0 text-primary" />
                    ) : null}
                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{collection.items.length}</span>
                  </button>
                )
              })}
              {collections.length === 0 && (
                <p className="px-2 py-2 text-center text-[11px] text-muted-foreground">No collections yet — create one below</p>
              )}
            </div>
            <div className="sticky bottom-0 -mx-1.5 -mb-1.5 mt-1 border-t border-border bg-popover p-1.5">
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') void handleCreate()
                    if (e.key === 'Escape') setOpen(false)
                  }}
                  placeholder="New collection name"
                  className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                />
                <Button
                  size="sm"
                  className="h-8 shrink-0 px-2 text-xs"
                  disabled={busyId !== null || !newName.trim()}
                  onClick={() => void handleCreate()}
                >
                  {busyId === 'create' ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Create'}
                </Button>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="mt-1 flex w-full items-center justify-center gap-1 rounded-md px-2 py-1 text-[10px] text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
            >
              <X className="h-3 w-3" />Close
            </button>
          </div>
        </>,
        document.body,
      )}
    </div>
  )
}
