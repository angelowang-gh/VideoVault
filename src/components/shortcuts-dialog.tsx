import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

interface ShortcutSection {
  title: string
  items: Array<[string, string]>
}

// Everything the UI can do from the keyboard lives here, because the only
// other place it was written down was the hooks' source comments. Touch users
// reach it through the help button in the top bar; desktop users can press "?".
const SECTIONS: ShortcutSection[] = [
  {
    title: 'Library',
    items: [
      ['Ctrl+K', 'Jump to the search box'],
      ['Shift+click', 'In selection mode: select every card between the last click and this one'],
      ['?', 'Open this list'],
    ],
  },
  {
    title: 'Player',
    items: [
      ['Space', 'Play / pause'],
      ['← / →', 'Seek 5 seconds back / forward'],
      ['↑ / ↓', 'Volume up / down'],
      ['Shift+← / →', 'Previous / next chapter'],
      ['0–9', 'Jump to 0 %–90 % of the video'],
      ['F', 'Toggle fullscreen'],
      ['M', 'Mute / unmute'],
      ['Esc / Enter', 'Up-next screen: cancel / play the next video now'],
    ],
  },
  {
    title: 'Search syntax',
    items: [
      ['words', 'Filename, description, tag and person names (pinyin works)'],
      ['res:4k|2k|1080p|720p|480p', 'Resolution'],
      ['dur:10-30min  dur:>10min', 'Duration bucket'],
      ['rating:4  rating:>=3', 'Rating'],
      ['year:2012', 'Release year'],
      ['country:Japan  scene:Beach  person:smith', 'Partial metadata matches'],
      ['#tagname  @person', 'Tag / person shorthand'],
    ],
  },
]

function Key({ children }: { children: string }) {
  return (
    <kbd className="inline-block whitespace-nowrap rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] text-foreground">
      {children}
    </kbd>
  )
}

export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    if (!dialog) return
    openerRef.current = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => {
      dialog.close()
      const opener = openerRef.current
      if (opener?.isConnected) opener.focus()
    }
  }, [open])

  if (!open) return null
  return createPortal(
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby="shortcuts-title"
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border border-border bg-card p-6 text-foreground shadow-card-hover backdrop:bg-background/80 backdrop:backdrop-blur-sm"
    >
      <div className="mb-5 flex items-start justify-between gap-4">
        <div>
          <h2 id="shortcuts-title" className="text-base font-semibold">Keyboard &amp; search help</h2>
          <p className="mt-1 text-xs text-muted-foreground">Press ? anywhere outside a text field to reopen this.</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close help"
          className="rounded p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="space-y-5">
        {SECTIONS.map(section => (
          <section key={section.title}>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{section.title}</h3>
            <dl className="space-y-1.5">
              {section.items.map(([keys, description]) => (
                <div key={keys} className="flex items-baseline gap-3">
                  <dt className="w-44 shrink-0"><Key>{keys}</Key></dt>
                  <dd className="text-xs leading-relaxed text-muted-foreground">{description}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </dialog>,
    document.body,
  )
}
