import { useState } from 'react'
import { api, canManage } from '@/lib/api'
import { useApp } from '@/lib/store'
import { useIsTouchDevice } from '@/lib/use-touch'
import { ChevronDown, ChevronRight, Pencil, Plus, Sparkles, Tags, Trash2 } from 'lucide-react'
import { ColorPicker, getTagColorStyle } from './tag-badge'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { TagSuggestionsDialog } from './tag-suggestions-dialog'
import { cn } from '@/lib/utils'
import type { Tag } from '@/lib/types'

interface TagWithCount {
  tag: Tag
  count: number
}

interface TagGroup {
  key: string
  tags: TagWithCount[]
}

// Group tags by first letter (A-Z, non-letters fall into '#'). Groups sort
// alphabetically with '#' last; tags within a group sort by name.
function groupTagsAlphabetically(tags: TagWithCount[]): TagGroup[] {
  const map = new Map<string, TagWithCount[]>()
  for (const t of tags) {
    const ch = t.tag.name.trim().charAt(0).toUpperCase()
    const key = ch >= 'A' && ch <= 'Z' ? ch : '#'
    const existing = map.get(key)
    if (existing) existing.push(t)
    else map.set(key, [t])
  }
  return [...map.entries()]
    .map(([key, list]) => ({
      key,
      tags: list.sort((a, b) => a.tag.name.localeCompare(b.tag.name)),
    }))
    .sort((a, b) => {
      if (a.key === '#') return 1
      if (b.key === '#') return -1
      return a.key.localeCompare(b.key)
    })
}

// Full-page tag browser with inline editing: alphabetical collapsible groups,
// create/edit/delete in place, click-through to the filtered video grid.
// Counts come from the store's whole-library census (server aggregates while
// the grid is still streaming pages), so deleting a tag reports how many videos
// it really touches rather than how many happened to be loaded.
export function TagsPage({ onSelectTag }: { onSelectTag: (id: string) => void }) {
  const { tags, tagCounts, addTag, updateTag, deleteTag } = useApp()
  const { confirm, dialog } = useConfirm()
  const [collapsedLetters, setCollapsedLetters] = useState<Set<string>>(new Set())
  const [showCreate, setShowCreate] = useState(false)
  const [newName, setNewName] = useState('')
  const [newColor, setNewColor] = useState('blue')
  const [editId, setEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editColor, setEditColor] = useState('')
  const [showSuggestions, setShowSuggestions] = useState(false)
  // Touch devices have no hover: pill actions must stay visible.
  const isTouch = useIsTouchDevice()

  const groups = groupTagsAlphabetically(
    tags.map(tag => ({ tag, count: tagCounts[tag.id] || 0 }))
  )

  const toggleLetter = (key: string) => {
    setCollapsedLetters(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handleCreate = async () => {
    if (!newName.trim()) return
    await addTag(newName.trim(), newColor)
    setNewName('')
    setNewColor('blue')
    setShowCreate(false)
    toast('Tag created', 'success')
  }

  const handleUpdate = async (id: string) => {
    if (!editName.trim()) return
    await updateTag(id, editName.trim(), editColor)
    setEditId(null)
    toast('Tag updated', 'success')
  }

  // Deleting a tag cascades through every video_tags row. The impact endpoint
  // reports the library-wide count up front (and hands out the token the write
  // requires), so the confirmation names the real blast radius instead of a
  // number derived from whatever page the grid had loaded.
  const handleDelete = async (tag: Tag) => {
    try {
      const impact = await api.getTagImpact(tag.id)
      const videos = impact.affectedVideos === 1 ? '1 video' : `${impact.affectedVideos} videos`
      const ok = await confirm(
        `Delete the tag "${tag.name}"?\nIt is on ${videos} in the library. Removing it untags all of them and cannot be undone — only a backup from before this change can bring it back.`
      )
      if (!ok) return
      await deleteTag(tag.id, impact.previewToken)
      toast(`Tag "${tag.name}" removed from ${videos}`, 'info')
    } catch (err) {
      toast(`Delete failed: ${(err as Error).message}`, 'error')
    }
  }

  const startEdit = (tag: Tag) => {
    setEditId(tag.id)
    setEditName(tag.name)
    setEditColor(tag.color)
  }

  const renderTagCard = ({ tag, count }: TagWithCount) => {
    if (editId === tag.id) {
      return (
        <div
          key={tag.id}
          onClick={e => e.stopPropagation()}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/50 bg-surface px-3 py-2 animate-fade-in"
        >
          <input
            type="text"
            value={editName}
            onChange={e => setEditName(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleUpdate(tag.id)}
            autoFocus
            className="h-8 min-w-40 flex-1 rounded-md border border-border bg-background px-3 text-sm text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
          />
          <ColorPicker value={editColor} onChange={setEditColor} />
          <Button size="sm" onClick={() => handleUpdate(tag.id)}>Save</Button>
          <Button variant="ghost" size="sm" onClick={() => setEditId(null)}>Cancel</Button>
        </div>
      )
    }
    return (
      <div
        key={tag.id}
        role="button"
        tabIndex={0}
        aria-label={`Filter videos by tag ${tag.name}`}
        onClick={() => onSelectTag(tag.id)}
        onKeyDown={e => {
          // The nested edit/delete buttons have their own handlers: let Enter
          // and Space on them act there instead of also applying the filter.
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelectTag(tag.id)
          }
        }}
        style={getTagColorStyle(tag.color)}
        className={cn(
          "group inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-sm font-medium transition-smooth hover:shadow-card-hover",
          count === 0 && "opacity-50"
        )}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
        <span className="max-w-48 truncate">{tag.name}</span>
        <span className="text-xs tabular-nums opacity-60">{count}</span>
        {/* Actions surface on hover on desktop, stay visible on touch — there
            is no pointer there to reveal them. */}
        <button
          type="button"
          title="Edit tag"
          onClick={e => { e.stopPropagation(); startEdit(tag) }}
          className={cn(
            'rounded p-0.5 hover:bg-surface-hover hover:opacity-100 transition-smooth focus-visible:opacity-100',
            isTouch ? 'opacity-100' : 'opacity-0 group-hover:opacity-60',
          )}
        >
          <Pencil className="h-3 w-3" />
        </button>
        {/* Deleting is host-only (it cascades through every video_tags row), so
            a LAN device does not get a button that can only answer 403. */}
        {canManage() && (
          <button
            type="button"
            title="Delete tag"
            onClick={e => { e.stopPropagation(); void handleDelete(tag) }}
            className={cn(
              'rounded p-0.5 hover:bg-destructive/10 hover:text-destructive hover:opacity-100 transition-smooth focus-visible:opacity-100',
              isTouch ? 'opacity-100' : 'opacity-0 group-hover:opacity-60',
            )}
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <Tags className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">Tags</h2>
          <span className="text-xs text-muted-foreground">{tags.length}</span>
        </div>
        <div className="flex items-center gap-2">
          {/* Suggestions create tags and attach them library-wide: manager only,
              matching the server guard. */}
          {canManage() && (
            <Button variant="outline" size="sm" onClick={() => setShowSuggestions(true)}>
              <Sparkles className="h-3.5 w-3.5 mr-1" />
              Suggest
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => setShowCreate(!showCreate)}>
            <Plus className="h-3.5 w-3.5 mr-1" />
            New Tag
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {showCreate && (
          <div className="mb-4 rounded-lg border border-border bg-surface p-4 space-y-3 animate-fade-in">
            <input
              type="text"
              placeholder="Tag name"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleCreate()}
              autoFocus
              className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
            />
            <ColorPicker value={newColor} onChange={setNewColor} />
            <div className="flex gap-2">
              <Button size="sm" onClick={handleCreate} disabled={!newName.trim()}>Create</Button>
              <Button variant="ghost" size="sm" onClick={() => setShowCreate(false)}>Cancel</Button>
            </div>
          </div>
        )}
        {tags.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <Tags className="h-8 w-8" />
            <p className="text-sm">No tags yet</p>
            <p className="text-xs">Create tags with the New Tag button or from a video card</p>
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map(group => {
              const collapsed = collapsedLetters.has(group.key)
              const totalVideos = group.tags.reduce((sum, t) => sum + t.count, 0)
              return (
                <section key={group.key} className="overflow-hidden rounded-xl border border-border bg-card">
                  <button
                    type="button"
                    onClick={() => toggleLetter(group.key)}
                    className="sticky top-0 z-10 flex w-full items-center gap-2.5 border-b border-border bg-card/95 px-4 py-2.5 backdrop-blur-sm transition-smooth hover:bg-surface-hover"
                  >
                    {collapsed
                      ? <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                      : <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />}
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-sm font-bold text-primary">
                      {group.key}
                    </span>
                    <span className="text-sm font-semibold text-foreground">
                      {group.key === '#' ? 'Other' : group.key}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {group.tags.length} tag{group.tags.length !== 1 ? 's' : ''}
                      <span className="mx-1">·</span>
                      {totalVideos} video{totalVideos !== 1 ? 's' : ''}
                    </span>
                  </button>
                  {!collapsed && (
                    <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                      {group.tags.map(renderTagCard)}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>
      {dialog}
      {showSuggestions && <TagSuggestionsDialog onClose={() => setShowSuggestions(false)} />}
    </div>
  )
}
