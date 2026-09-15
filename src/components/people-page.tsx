import { useState } from 'react'
import { useApp } from '@/lib/store'
import { Pencil, Check, X, Users, Film } from 'lucide-react'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'
import type { FaceClusterInfo } from '@/lib/types'

// Full-page face cluster gallery: large avatars, click-through to the
// filtered video grid, plus an edit mode to rename clusters.
export function PeoplePage({ onSelectCluster }: { onSelectCluster: (id: string) => void }) {
  const { faceClusters } = useApp()
  const [editMode, setEditMode] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">People</h2>
          <span className="text-xs text-muted-foreground">{faceClusters.length}</span>
        </div>
        {faceClusters.length > 0 && (
          <Button
            variant={editMode ? 'default' : 'outline'}
            size="sm"
            onClick={() => { setEditMode(!editMode); setEditingId(null) }}
          >
            <Pencil className="h-3.5 w-3.5 mr-1" />
            {editMode ? 'Done' : 'Edit'}
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {faceClusters.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <Users className="h-8 w-8" />
            <p className="text-sm">No faces detected yet</p>
          </div>
        ) : (
          <div
            className="grid gap-5"
            style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))' }}
          >
            {faceClusters.map(c => (
              <PersonCard
                key={c.id}
                cluster={c}
                editMode={editMode}
                editing={editingId === c.id}
                onStartEdit={() => setEditingId(c.id)}
                onStopEdit={() => setEditingId(null)}
                onOpen={() => onSelectCluster(c.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function PersonCard({ cluster, editMode, editing, onStartEdit, onStopEdit, onOpen }: {
  cluster: FaceClusterInfo
  editMode: boolean
  editing: boolean
  onStartEdit: () => void
  onStopEdit: () => void
  onOpen: () => void
}) {
  const { renameFaceCluster } = useApp()
  const [draft, setDraft] = useState(cluster.name)

  const startEdit = () => {
    setDraft(cluster.name)
    onStartEdit()
  }

  const commit = async () => {
    const name = draft.trim()
    if (name && name !== cluster.name) {
      await renameFaceCluster(cluster.id, name)
    }
    onStopEdit()
  }

  const avatar = (
    <img
      src={cluster.repFaceUrl}
      alt={cluster.name}
      className="h-24 w-24 rounded-full border-2 border-border bg-surface-hover object-cover transition-smooth group-hover:border-primary"
    />
  )

  const nameBlock = editing ? (
    <div className="flex w-full items-center justify-center gap-1">
      <input
        autoFocus
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') onStopEdit()
        }}
        onClick={e => e.stopPropagation()}
        className="h-7 w-28 rounded-md border border-primary bg-surface px-2 text-center text-sm text-foreground focus:outline-none"
      />
      <button
        onClick={e => { e.stopPropagation(); commit() }}
        className="rounded-md p-1 text-primary hover:bg-surface-hover transition-smooth"
        title="Save"
      >
        <Check className="h-3.5 w-3.5" />
      </button>
      <button
        onClick={e => { e.stopPropagation(); onStopEdit() }}
        className="rounded-md p-1 text-muted-foreground hover:bg-surface-hover transition-smooth"
        title="Cancel"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  ) : (
    <div className="flex w-full items-center justify-center gap-1.5">
      <span className="truncate text-sm font-medium text-foreground">{cluster.name}</span>
      {editMode && (
        <button
          onClick={e => { e.stopPropagation(); startEdit() }}
          className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
          title="Rename"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
    </div>
  )

  return (
    <div
      className={cn(
        "group flex flex-col items-center gap-3 rounded-xl border border-border bg-card p-5 transition-smooth",
        !editMode && "cursor-pointer hover:border-primary/50 hover:shadow-card-hover"
      )}
      onClick={!editMode ? onOpen : undefined}
    >
      {avatar}
      {nameBlock}
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Film className="h-3 w-3" />
        {cluster.videoIds.length} videos
        <span className="mx-1">·</span>
        {cluster.faceCount} faces
      </div>
    </div>
  )
}
