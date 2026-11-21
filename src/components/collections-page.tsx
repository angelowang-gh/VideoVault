import { useEffect, useMemo, useState } from 'react'
import { api, canManage } from '@/lib/api'
import { useApp } from '@/lib/store'
import {
  BookmarkPlus, ChevronDown, ChevronRight, ChevronUp, ListVideo,
  Pencil, Play, Plus, Trash2, X,
} from 'lucide-react'
import { Thumbnail } from './video-card'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { useIsTouchDevice } from '@/lib/use-touch'
import { cn } from '@/lib/utils'
import type { Collection, VideoFile } from '@/lib/types'

// Full-page collection browser: create/rename/delete collections, expand one
// to reorder or remove its items, click a card to browse the collection in the
// video grid (which follows the stored item order). "Play all" opens the first
// item in the player with the collection context so playback chains onward.
export function CollectionsPage({ onSelectCollection }: { onSelectCollection: (id: string) => void }) {
  const {
    collections, videos, collectionCounts,
    createCollection, renameCollection, deleteCollection,
    removeFromCollection, setCollectionOrder,
  } = useApp()
  const { confirm, dialog } = useConfirm()
  const [showCreate, setShowCreate] = useState(false)
  const [newName, setNewName] = useState('')
  const [editId, setEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  // Touch devices have no hover: row actions must stay visible.
  const isTouch = useIsTouchDevice()
  const [busyId, setBusyId] = useState<string | null>(null)

  const byId = useMemo(() => new Map(videos.map(v => [v.id, v])), [videos])
  // The grid window only holds a paginated slice, so an expanded collection
  // must fetch its real contents: one server query per expand returns the
  // whole collection in stored order (paged until exhausted). Entries still
  // missing after that genuinely have left the library. The cache invalidates
  // on edits made from this page; changes made elsewhere show up on the next
  // expand.
  const [expandedVideos, setExpandedVideos] = useState<Record<string, VideoFile[] | null>>({})
  // Very large collections window their expanded list: the first 200 render,
  // an explicit button reveals the rest (thousands of thumbnail rows mounting
  // at once was the one remaining unvirtualized list).
  const [renderLimits, setRenderLimits] = useState<Record<string, number>>({})
  // A failed fetch must NOT be cached as an empty list: [] is truthy, so the
  // expand effect would never retry and every item would read as "removed".
  const [expandedErrors, setExpandedErrors] = useState<Record<string, string>>({})
  useEffect(() => {
    const id = expandedId
    if (!id || expandedVideos[id] || expandedErrors[id]) return
    let cancelled = false
    void (async () => {
      const list: VideoFile[] = []
      let cursor: string | undefined
      try {
        do {
          const page = await api.getVideos({ cursor, query: { collectionId: id } })
          list.push(...page.videos)
          cursor = page.nextCursor ?? undefined
        } while (cursor)
        if (!cancelled) {
          setExpandedVideos(prev => ({ ...prev, [id]: list }))
          setExpandedErrors(prev => { const next = { ...prev }; delete next[id]; return next })
        }
      } catch (err) {
        if (!cancelled) setExpandedErrors(prev => ({
          ...prev,
          [id]: err instanceof Error ? err.message : 'Failed to load collection',
        }))
      }
    })()
    return () => { cancelled = true }
  }, [expandedId, expandedVideos, expandedErrors])
  const retryExpanded = (id: string) => {
    setExpandedErrors(prev => { const next = { ...prev }; delete next[id]; return next })
  }
  const invalidateExpanded = (id: string) => {
    setExpandedErrors(prev => { const next = { ...prev }; delete next[id]; return next })
    setExpandedVideos(prev => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }
  const resolvedById = useMemo(() => {
    const map = new Map(byId)
    for (const list of Object.values(expandedVideos)) {
      for (const video of list ?? []) if (!map.has(video.id)) map.set(video.id, video)
    }
    return map
  }, [byId, expandedVideos])
  const sorted = useMemo(() =>
    [...collections].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
  [collections])

  const handleCreate = async () => {
    if (!newName.trim()) return
    try {
      const collection = await createCollection(newName.trim())
      setNewName('')
      setShowCreate(false)
      setExpandedId(collection.id)
      toast(`Created collection "${collection.name}"`, 'success')
    } catch (err) {
      toast(`Failed to create collection: ${(err as Error).message}`, 'error')
    }
  }

  const handleRename = async (id: string) => {
    if (!editName.trim()) return
    try {
      await renameCollection(id, editName.trim())
      setEditId(null)
      toast('Collection renamed', 'success')
    } catch (err) {
      toast(`Rename failed: ${(err as Error).message}`, 'error')
    }
  }

  // Deleting a collection drops every item row with it (the table cascades),
  // so the confirmation names the entry count from the server — the loaded
  // window cannot be trusted to know how big the list really is.
  const handleDelete = async (collection: Collection) => {
    try {
      const impact = await api.getCollectionImpact(collection.id)
      const items = impact.itemCount === 1 ? '1 entry' : `${impact.itemCount} entries`
      const ok = await confirm(
        `Delete the collection "${impact.name}"?\n${items} will be removed with it and cannot be restored (video files are untouched).`
      )
      if (!ok) return
      await deleteCollection(collection.id, impact.previewToken)
      toast(`Collection "${impact.name}" deleted with ${items} (video files are untouched)`, 'info')
    } catch (err) {
      toast(`Delete failed: ${(err as Error).message}`, 'error')
    }
  }

  const moveItem = async (collection: Collection, index: number, delta: number) => {
    if (busyId) return
    const videoIds = collection.items.map(item => item.videoId)
    const target = index + delta
    if (target < 0 || target >= videoIds.length) return
    ;[videoIds[index], videoIds[target]] = [videoIds[target], videoIds[index]]
    setBusyId(collection.id)
    try {
      await setCollectionOrder(collection.id, videoIds)
      invalidateExpanded(collection.id)
    } catch (err) {
      toast(`Reorder failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const removeItem = async (collection: Collection, videoId: string, name: string) => {
    if (busyId) return
    setBusyId(collection.id)
    try {
      await removeFromCollection(collection.id, [videoId])
      invalidateExpanded(collection.id)
      toast(`Removed "${name}" from "${collection.name}"`, 'success')
    } catch (err) {
      toast(`Remove failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const playAll = (collection: Collection) => {
    // Open the tab synchronously: a window.open() after an await is no longer
    // tied to a user gesture, so most browsers block it outright.
    const tab = window.open('', '_blank')
    const startPlayback = (videoId: string) => {
      const url = `/video/${videoId}?collection=${collection.id}`
      if (tab) {
        tab.opener = null
        tab.location.href = url
      } else {
        window.open(url, '_blank', 'noopener')
      }
    }
    void (async () => {
      // The first LOADED item is not necessarily the head of the collection:
      // the grid window may have already scrolled past it. Prefer the expanded
      // full fetch, then ask the server for one row in collection order —
      // "Play all" must start at the actual first entry.
      const headId = collection.items[0]?.videoId
      let first = headId ? resolvedById.get(headId) : undefined
      if (!first && headId) {
        try {
          const page = await api.getVideos({ limit: 1, query: { collectionId: collection.id } })
          first = page.videos[0]
        } catch (err) {
          tab?.close()
          toast(`Could not load the collection: ${(err as Error).message}`, 'error')
          return
        }
      }
      if (!first) {
        tab?.close()
        toast('This collection has no playable videos', 'info')
        return
      }
      startPlayback(first.id)
    })()
  }

  const renderCollectionCard = (collection: Collection) => {
    const count = collectionCounts[collection.id] ?? 0
    const expanded = expandedId === collection.id
    if (editId === collection.id) {
      return (
        <div key={collection.id} className="space-y-2.5 rounded-lg border border-primary/50 bg-surface p-3 animate-fade-in">
          <input
            type="text"
            value={editName}
            onChange={e => setEditName(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleRename(collection.id)}
            onClick={e => e.stopPropagation()}
            autoFocus
            className="h-8 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
          />
          <div className="flex gap-2">
            <Button size="sm" onClick={() => handleRename(collection.id)}>Save</Button>
            <Button variant="ghost" size="sm" onClick={() => setEditId(null)}>Cancel</Button>
          </div>
        </div>
      )
    }

    return (
      <div
        key={collection.id}
        className={cn(
          'overflow-hidden rounded-lg border border-border bg-surface transition-smooth',
          expanded ? 'border-primary/50' : 'hover:border-primary/50 hover:shadow-card-hover',
        )}
      >
        <div
          onClick={() => onSelectCollection(collection.id)}
          className={cn('flex cursor-pointer items-center gap-3 p-3', !expanded && 'group')}
        >
          <button
            type="button"
            title={expanded ? 'Collapse' : 'Expand collection'}
            onClick={e => { e.stopPropagation(); setExpandedId(expanded ? null : collection.id) }}
            className="shrink-0 rounded-md p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
          >
            {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
            <ListVideo className="h-5 w-5 text-primary" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground" title={collection.name}>{collection.name}</p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {count} video(s)
              <span className="mx-1">·</span>
              {new Date(collection.createdAt).toLocaleDateString()}
            </p>
          </div>
          <span className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-[11px]"
              onClick={e => { e.stopPropagation(); playAll(collection) }}
            >
              <Play className="h-3 w-3" />
              Play all
            </Button>
            <button
              type="button"
              title="Rename collection"
              onClick={e => { e.stopPropagation(); setEditId(collection.id); setEditName(collection.name) }}
              className={cn(
                'rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth focus-visible:opacity-100',
                isTouch ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
              )}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            {/* Deleting a list is host-only; hide the affordance on LAN devices
                instead of letting it fail with a 403. */}
            {canManage() && (
              <button
                type="button"
                title="Delete collection"
                onClick={e => { e.stopPropagation(); void handleDelete(collection) }}
                className={cn(
                  'rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth focus-visible:opacity-100',
                  isTouch ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                )}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </span>
        </div>

        {expanded && (
          <div className="border-t border-border p-3 animate-fade-in" onClick={e => e.stopPropagation()}>
            {collection.items.length === 0 ? (
              <p className="py-3 text-center text-xs text-muted-foreground">
                No videos yet. Use "Add to collection" on a video card or in batch selection.
              </p>
            ) : expandedErrors[collection.id] ? (
              <div className="flex flex-wrap items-center justify-center gap-2 py-3 text-center text-xs text-destructive">
                <span>Could not load this collection: {expandedErrors[collection.id]}</span>
                <button
                  type="button"
                  onClick={() => retryExpanded(collection.id)}
                  className="rounded-md border border-border px-2 py-1 text-foreground hover:bg-surface-hover"
                >
                  Retry
                </button>
              </div>
            ) : (
              <ol className="space-y-1.5">
                {(() => {
                  const renderLimit = renderLimits[collection.id]
                  const itemsToRender = renderLimit !== undefined
                    ? collection.items
                    : collection.items.slice(0, 200)
                  return itemsToRender.map((item, index) => {
                  const video = resolvedById.get(item.videoId)
                  if (!video) {
                    const fetching = expandedVideos[collection.id] === undefined
                    return (
                      <li key={`${item.videoId}-${index}`} className="flex items-center gap-2 rounded-md border border-dashed border-border px-2 py-1.5 text-[11px] text-muted-foreground/60">
                        #{index + 1} — {fetching ? 'loading…' : 'video no longer in the library'}
                      </li>
                    )
                  }
                  return (
                    <li key={item.videoId} className="group flex items-center gap-2 rounded-md border border-border bg-background p-1.5">
                      <span className="w-6 shrink-0 text-center text-[11px] tabular-nums text-muted-foreground">{index + 1}</span>
                      <a
                        href={`/video/${video.id}?collection=${collection.id}`}
                        className="relative block h-9 w-16 shrink-0 overflow-hidden rounded bg-surface"
                        title={`Play ${video.name}`}
                      >
                        <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} />
                      </a>
                      <span className="min-w-0 flex-1 truncate text-xs text-foreground" title={video.name}>{video.name}</span>
                      <span className="flex shrink-0 items-center">
                        <button
                          type="button"
                          title="Move up"
                          disabled={busyId === collection.id || index === 0}
                          onClick={() => void moveItem(collection, index, -1)}
                          className="rounded p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground disabled:opacity-25"
                        >
                          <ChevronUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Move down"
                          disabled={busyId === collection.id || index === collection.items.length - 1}
                          onClick={() => void moveItem(collection, index, 1)}
                          className="rounded p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground disabled:opacity-25"
                        >
                          <ChevronDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Remove from collection"
                          disabled={busyId === collection.id}
                          onClick={() => void removeItem(collection, item.videoId, video.name)}
                          className="rounded p-1 text-muted-foreground transition-smooth hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    </li>
                  )
                  })
                })()}
                {renderLimits[collection.id] === undefined && collection.items.length > 200 && (
                  <li key="show-all" className="rounded-md border border-dashed border-border px-2 py-1.5 text-center">
                    <button
                      type="button"
                      onClick={() => setRenderLimits(current => ({ ...current, [collection.id]: collection.items.length }))}
                      className="text-xs text-primary hover:underline"
                    >
                      Show all {collection.items.length} entries (the first 200 render first to keep scrolling smooth)
                    </button>
                  </li>
                )}
              </ol>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <ListVideo className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">Collections</h2>
          <span className="text-xs text-muted-foreground">{collections.length}</span>
        </div>
        <Button variant="outline" size="sm" onClick={() => setShowCreate(!showCreate)}>
          <Plus className="h-3.5 w-3.5 mr-1" />
          New Collection
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {showCreate && (
          <div className="mb-4 rounded-lg border border-border bg-surface p-4 space-y-3 animate-fade-in">
            <input
              type="text"
              placeholder="Collection name"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleCreate()}
              autoFocus
              className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
            />
            <div className="flex gap-2">
              <Button size="sm" onClick={handleCreate} disabled={!newName.trim()}>
                <BookmarkPlus className="h-3.5 w-3.5 mr-1" />
                Create
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setShowCreate(false)}>Cancel</Button>
            </div>
          </div>
        )}
        {collections.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <ListVideo className="h-8 w-8" />
            <p className="text-sm">No collections yet</p>
            <p className="text-xs">Create one with "New Collection", or add videos from a card / batch selection</p>
          </div>
        ) : (
          <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))' }}>
            {sorted.map(renderCollectionCard)}
          </div>
        )}
      </div>
      {dialog}
    </div>
  )
}
