import { useEffect, useRef } from 'react'

// Focus containment for the hand-rolled `<div class="fixed inset-0">` modals.
// Native <dialog>.showModal() provides this for free, but the two overlays that
// predate the dialog primitives (shots, folder picker) still rendered a plain
// div: keyboard users could Tab into the library behind the backdrop, and focus
// was dropped on <body> when the overlay closed.

const FOCUSABLE = 'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

// For dialogs rendered only while open. The `open` attribute shows a NON-modal
// dialog: focus escapes to the page, Escape is not owned by the browser, and
// the backdrop does not block interaction. showModal() gives all three back.
// These dialogs are mounted on open and unmounted on close, so there is no
// external `open` flag to sync.
export function useNativeModal<T extends HTMLDialogElement = HTMLDialogElement>() {
  const ref = useRef<T>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!dialog.open) dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [])
  return ref
}

export function useModalA11y<T extends HTMLElement = HTMLDivElement>(onClose: () => void, open = true) {
  const ref = useRef<T>(null)
  const onCloseRef = useRef(onClose)
  useEffect(() => { onCloseRef.current = onClose }, [onClose])

  useEffect(() => {
    if (!open) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = ref.current
    const focusables = (): HTMLElement[] => root
      ? Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => el.offsetParent !== null)
      : []
    // Give the overlay keyboard focus before the first Tab.
    const first = focusables()[0] ?? root
    first?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      // A native <dialog> opened on top owns Escape: the enlarged shot preview,
      // a confirm prompt. Such a dialog is often a SIBLING of this overlay
      // rather than a descendant (the shots preview is portalled next to the
      // shell), so the check must look at the document. Closing the shell
      // underneath it would orphan the pending decision.
      if (document.querySelector('dialog[open]')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusables()
      if (items.length === 0) {
        event.preventDefault()
        root?.focus()
        return
      }
      const firstItem = items[0]
      const lastItem = items[items.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === firstItem || !root?.contains(active))) {
        event.preventDefault()
        lastItem.focus()
      } else if (!event.shiftKey && (active === lastItem || !root?.contains(active))) {
        event.preventDefault()
        firstItem.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (opener?.isConnected) opener.focus()
    }
  }, [open])

  return ref
}
