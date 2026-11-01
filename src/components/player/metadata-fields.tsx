import { useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import type { VideoFile, FaceClusterInfo } from '@/lib/types'
import { cn } from '@/lib/utils'
import { TagBadge } from '../tag-badge'
import { PersonNameSuggestionsDialog } from '../person-name-suggestions'

export function MetaSelect({
  value,
  options,
  placeholder,
  onChange,
  onAddOption,
}: {
  value: string
  options: string[]
  placeholder: string
  onChange: (v: string) => void
  onAddOption?: (nextOptions: string[]) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [newOption, setNewOption] = useState('')
  const [adding, setAdding] = useState(false)

  const handleAddOption = async () => {
    const option = newOption.trim()
    if (!option || !onAddOption || adding) return
    if (options.includes(option)) {
      onChange(option)
      setNewOption('')
      setOpen(false)
      return
    }
    setAdding(true)
    try {
      await onAddOption([...options, option])
      onChange(option)
      setNewOption('')
      setOpen(false)
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className={cn(
          "flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs transition-smooth hover:border-primary",
          value ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {value || placeholder}
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 z-50 mb-1 max-h-48 w-44 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1 shadow-card-hover animate-scale-in">
            <button
              onClick={() => { onChange(''); setOpen(false) }}
              className="flex w-full items-center rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover transition-smooth"
            >
              -- Clear --
            </button>
            {options.map(opt => (
              <button
                key={opt}
                onClick={() => { onChange(opt); setOpen(false) }}
                className={cn(
                  "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
                  opt === value ? "text-primary font-medium" : "text-foreground"
                )}
              >
                {opt}
              </button>
            ))}
            {options.length === 0 && (
              <p className="px-2 py-3 text-xs text-muted-foreground text-center">
                No options yet
              </p>
            )}
            {onAddOption && (
              <div className="sticky bottom-0 -mx-1 -mb-1 border-t border-border bg-popover p-1">
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={newOption}
                    onChange={e => setNewOption(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void handleAddOption()
                      if (e.key === 'Escape') setOpen(false)
                    }}
                    placeholder={`New ${placeholder.toLowerCase()}`}
                    className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddOption()}
                    disabled={adding || !newOption.trim()}
                    className="h-8 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground transition-smooth hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Add
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function PersonSelect({
  video,
  clusters,
  customPersons,
  onChange,
  onAddPersons,
}: {
  video: VideoFile
  clusters: FaceClusterInfo[]
  customPersons: string[]
  onChange: (v: string) => void
  onAddPersons?: (nextPersons: string[]) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [showNameSuggestions, setShowNameSuggestions] = useState(false)
  const [newPerson, setNewPerson] = useState('')
  const [adding, setAdding] = useState(false)
  const detected = clusters.filter(c => c.videoIds.includes(video.id))
  const manual = video.meta.person
  const displayValue = manual || detected.map(c => c.name).join(', ')
  const displayCluster = manual
    ? clusters.find(c => c.name === manual)
    : detected[0]
  const unmatchedCustom = customPersons.filter(p => !clusters.some(c => c.name === p))

  const handleAddPerson = async () => {
    const person = newPerson.trim()
    if (!person || !onAddPersons || adding) return
    const matchingCluster = clusters.find(c => c.name === person)
    if (matchingCluster || customPersons.includes(person)) {
      onChange(person)
      setNewPerson('')
      setOpen(false)
      return
    }
    setAdding(true)
    try {
      await onAddPersons([...customPersons, person])
      onChange(person)
      setNewPerson('')
      setOpen(false)
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="relative flex items-center gap-1">
      <button
        onClick={() => setOpen(!open)}
        className={cn(
          "flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs transition-smooth hover:border-primary max-w-44",
          displayValue ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {displayCluster && (
          <img
            src={displayCluster.repFaceUrl}
            alt=""
            className="h-4 w-4 shrink-0 rounded-full border border-border object-cover"
          />
        )}
        <span className="truncate">{displayValue || 'Person'}</span>
        <ChevronDown className="h-3 w-3 shrink-0" />
      </button>
      <button type="button" onClick={() => { setOpen(false); setShowNameSuggestions(true) }} className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-primary">
        Name suggestions
      </button>
      {showNameSuggestions && <PersonNameSuggestionsDialog key={video.id} video={video} onClose={() => setShowNameSuggestions(false)} />}
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 z-50 mb-1 max-h-56 w-60 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1 shadow-card-hover animate-scale-in">
            <button
              onClick={() => { onChange(''); setOpen(false) }}
              className="flex w-full items-center rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover transition-smooth"
            >
              -- Clear --
            </button>
            {clusters.map(c => {
              const isDetected = c.videoIds.includes(video.id)
              return (
                <button
                  key={c.id}
                  onClick={() => { onChange(c.name); setOpen(false) }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
                    c.name === manual ? "text-primary font-medium" : "text-foreground"
                  )}
                >
                  <img
                    src={c.repFaceUrl}
                    alt=""
                    className="h-6 w-6 shrink-0 rounded-full border border-border object-cover"
                  />
                  <span className="flex-1 truncate text-left">{c.name}</span>
                  {isDetected && (
                    <span
                      title="This person was detected in this video"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                    />
                  )}
                  <span className="shrink-0 text-[10px] text-muted-foreground">{c.videoIds.length}</span>
                </button>
              )
            })}
            {unmatchedCustom.length > 0 && clusters.length > 0 && (
              <div className="mx-2 my-1 border-t border-border" />
            )}
            {unmatchedCustom.map(p => (
              <button
                key={p}
                onClick={() => { onChange(p); setOpen(false) }}
                className={cn(
                  "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
                  p === manual ? "text-primary font-medium" : "text-foreground"
                )}
              >
                {p}
              </button>
            ))}
            {clusters.length === 0 && unmatchedCustom.length === 0 && (
              <p className="px-2 py-3 text-xs text-muted-foreground text-center">
                No people yet
              </p>
            )}
            {onAddPersons && (
              <div className="sticky bottom-0 -mx-1 -mb-1 border-t border-border bg-popover p-1">
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={newPerson}
                    onChange={e => setNewPerson(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void handleAddPerson()
                      if (e.key === 'Escape') setOpen(false)
                    }}
                    placeholder="New person"
                    className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddPerson()}
                    disabled={adding || !newPerson.trim()}
                    className="h-8 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground transition-smooth hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Add
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function AddTagDropdown({ availableTags, onAdd }: { availableTags: Array<{ id: string; name: string; color: string }>; onAdd: (id: string) => void }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="inline-flex items-center gap-1 rounded-full border border-dashed border-muted-foreground/30 px-2.5 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary transition-smooth"
      >
        + Add Tag
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full right-0 z-50 mb-2 w-44 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            {availableTags.map(tag => (
              <button
                key={tag.id}
                onClick={() => { onAdd(tag.id); setOpen(false) }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface-hover transition-smooth"
              >
                <TagBadge name={tag.name} color={tag.color} size="sm" />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
// Cast list: plain name chips with remove, plus an inline add input. Unlike
// tags there is no global registry — names are free-form per video.
export function CastField({ cast, onChange }: { cast: string[]; onChange: (cast: string[]) => void }) {
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')

  const commit = () => {
    const name = draft.trim()
    if (name && !cast.includes(name)) onChange([...cast, name])
    setDraft('')
    setAdding(false)
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {cast.map(name => (
        <span key={name} className="flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs text-foreground">
          <span className="max-w-[140px] truncate" title={name}>{name}</span>
          <button onClick={() => onChange(cast.filter(entry => entry !== name))} title={`Remove ${name}`} className="text-muted-foreground hover:text-destructive">
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      {adding ? (
        <input
          autoFocus
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={e => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') { setDraft(''); setAdding(false) }
          }}
          placeholder="Name"
          className="h-6 w-28 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none"
        />
      ) : (
        <button onClick={() => setAdding(true)} className="rounded-full border border-dashed border-muted-foreground/30 px-2 py-0.5 text-xs text-muted-foreground transition-smooth hover:border-primary hover:text-primary">
          + Add cast
        </button>
      )}
      {cast.length === 0 && !adding && <span className="text-xs text-muted-foreground">No cast</span>}
    </div>
  )
}

// Synopsis: a collapsed preview that expands into an editable textarea on
// click; saves trimmed text on blur, Escape reverts.
export function SynopsisField({ synopsis, onSave }: { synopsis?: string; onSave: (text: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(synopsis ?? '')

  if (editing) {
    return (
      <textarea
        autoFocus
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => { setEditing(false); const text = draft.trim(); if (text !== (synopsis ?? '')) onSave(text) }}
        onKeyDown={e => {
          if (e.key === 'Escape') { setDraft(synopsis ?? ''); setEditing(false) }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.currentTarget.blur() }
        }}
        rows={4}
        placeholder="Synopsis"
        className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none"
      />
    )
  }

  return synopsis ? (
    <button onClick={() => { setDraft(synopsis); setEditing(true) }} className="w-full text-left" title="Click to edit the synopsis">
      <p className="line-clamp-2 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">{synopsis}</p>
    </button>
  ) : (
    <button onClick={() => { setDraft(''); setEditing(true) }} className="text-xs text-muted-foreground/60 transition-smooth hover:text-primary">
      + Add synopsis
    </button>
  )
}
