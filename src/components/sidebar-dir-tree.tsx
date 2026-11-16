import { useCallback, useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { ChevronDown, ChevronRight, FolderClosed, FolderOpen } from 'lucide-react'
import { cn } from '@/lib/utils'

// Virtual directory tree over the library snapshot: the scan roots expand
// into the subfolder hierarchy that actually holds videos, loaded lazily per
// node. Selecting a node narrows the grid to that path prefix (the same
// `selectedPath` filter the flat root list used).

interface DirEntry {
  name: string
  path: string
  count: number
}

export function SidebarDirTree({ selectedPath, onSelect }: {
  selectedPath: string | null
  onSelect: (path: string | null) => void
}) {
  const [roots, setRoots] = useState<DirEntry[] | null>(null)
  // Loaded children per node path; a node absent from the map still shows its
  // expand arrow (it may hold subfolders we have not asked for yet).
  const [childrenByPath, setChildrenByPath] = useState<Record<string, DirEntry[]>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  useEffect(() => {
    const controller = new AbortController()
    api.getLibraryDirs('', controller.signal)
      .then(data => setRoots(data.children))
      .catch(() => setRoots([]))
    return () => controller.abort()
  }, [])

  const loadChildren = useCallback((nodePath: string) => {
    if (childrenByPath[nodePath]) return
    api.getLibraryDirs(nodePath)
      .then(data => setChildrenByPath(current => ({ ...current, [nodePath]: data.children })))
      .catch(() => setChildrenByPath(current => ({ ...current, [nodePath]: [] })))
  }, [childrenByPath])

  const toggle = (nodePath: string) => {
    setExpanded(current => ({ ...current, [nodePath]: !current[nodePath] }))
    loadChildren(nodePath)
  }

  const renderNode = (entry: DirEntry, depth: number) => {
    const hasChildren = (childrenByPath[entry.path]?.length ?? 0) > 0
    const isExpanded = expanded[entry.path] === true
    const kids = childrenByPath[entry.path]
    const active = selectedPath === entry.path
    return (
      <div key={entry.path}>
        <div className="group flex items-center pr-2" style={{ paddingLeft: `${8 + depth * 12}px` }}>
          <button
            type="button"
            aria-label={isExpanded ? 'Collapse folder' : 'Expand folder'}
            aria-expanded={isExpanded}
            onClick={() => toggle(entry.path)}
            className={cn(
              'rounded p-0.5 text-muted-foreground transition-smooth hover:text-foreground',
              !isExpanded && !hasChildren && kids !== undefined && 'invisible',
            )}
          >
            {isExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
          <button
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(active ? null : entry.path)}
            onDoubleClick={() => { if (!isExpanded) toggle(entry.path) }}
            className={cn(
              'flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1.5 pl-1 pr-2 text-left text-sm transition-smooth',
              active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
            title={entry.path}
          >
            {isExpanded
              ? <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              : <FolderClosed className="h-3.5 w-3.5 shrink-0" />}
            <span className="truncate">{entry.name}</span>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">{entry.count}</span>
          </button>
        </div>
        {isExpanded && kids?.map(child => renderNode(child, depth + 1))}
      </div>
    )
  }

  if (roots === null) return null
  if (roots.length === 0) return null

  return (
    <div className="pb-1">
      {roots.map(rootEntry => renderNode(rootEntry, 0))}
    </div>
  )
}
