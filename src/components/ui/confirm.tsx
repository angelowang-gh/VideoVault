import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from './button'
import { useI18n } from '@/lib/i18n'

// Confirmation modal shared by every destructive action in the app. It uses a
// native <dialog> + showModal() — the same pattern as the tag and face-merge
// dialogs — so focus is trapped inside, Esc is handled by the browser, the
// backdrop blocks the page underneath, and focus returns to the opener on close.
export function ConfirmDialog({
  open,
  message,
  onConfirm,
  onCancel,
}: {
  open: boolean
  message: string
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useI18n()
  const descriptionId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    if (!dialog) return
    openerRef.current = document.activeElement as HTMLElement | null
    dialog.showModal()
    // Destructive default: the safe action gets the initial focus.
    cancelRef.current?.focus()
    return () => {
      dialog.close()
      const opener = openerRef.current
      if (!opener?.isConnected) return
      opener.focus()
      // The opener's selector may still be disabled until it rerenders.
      requestAnimationFrame(() => {
        if (opener.isConnected && (document.activeElement === document.body || document.activeElement?.tagName === 'DIALOG')) opener.focus()
      })
    }
  }, [open])

  if (!open) return null
  // Portal to the body: callers inside video cards sit in the virtualized
  // grid's transformed rows, which would otherwise position and clip this
  // overlay inside the card.
  return createPortal(
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-label={t('confirm.action')}
      aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); onCancel() }}
      onKeyDown={event => {
        event.stopPropagation()
        // Belt and braces: resolve through the key handler as well, so Esc
        // still cancels even if the dialog's cancel event is not delivered.
        if (event.key === 'Escape') {
          event.preventDefault()
          onCancel()
        }
      }}
      onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onCancel() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-xl border border-border bg-card p-6 text-foreground shadow-card-hover backdrop:bg-background/80 backdrop:backdrop-blur-sm"
    >
      <p id={descriptionId} className="mb-6 whitespace-pre-line text-sm">{message}</p>
      <div className="flex justify-end gap-3">
        <Button ref={cancelRef} variant="ghost" size="sm" onClick={onCancel}>{t('confirm.cancel')}</Button>
        <Button size="sm" onClick={onConfirm}>{t('confirm.confirm')}</Button>
      </div>
    </dialog>,
    document.body,
  )
}

export function useConfirm() {
  const [state, setState] = useState<{ message: string; resolve: (v: boolean) => void } | null>(null)

  const confirm = useCallback((message: string) => {
    return new Promise<boolean>(resolve => {
      setState({ message, resolve })
    })
  }, [])

  const handleConfirm = useCallback(() => {
    state?.resolve(true)
    setState(null)
  }, [state])

  const handleCancel = useCallback(() => {
    state?.resolve(false)
    setState(null)
  }, [state])

  const dialog = (
    <ConfirmDialog
      open={!!state}
      message={state?.message || ''}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
    />
  )

  return { confirm, dialog }
}
