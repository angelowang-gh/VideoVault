import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { X, CheckCircle, AlertCircle, Info, Undo2 } from 'lucide-react'
import { t, useI18n } from '@/lib/i18n'

export type ToastType = 'success' | 'error' | 'info'

export interface ToastAction {
  // Button text shown in the toast.
  label: string
  // What the button does. A rejected promise is reported as an error toast;
  // it never leaves the user believing the undo worked.
  run: () => void | Promise<void>
}

export interface ToastOptions {
  action?: ToastAction
  // How long the toast stays. Defaults to 3.5s, or 7s when there is an action
  // (the user needs time to read and decide).
  durationMs?: number
}

interface Toast {
  id: number
  message: string
  type: ToastType
  action?: ToastAction
}

const DEFAULT_DURATION = 3500
const ACTION_DURATION = 7000

let toastId = 0
let addToastFn: ((message: string, type: ToastType, options?: ToastOptions) => number) | null = null
let removeToastFn: ((id: number) => void) | null = null

// Returns the toast's id for a caller that may have to take it back; 0 when
// no container is mounted.
export function toast(message: string, type: ToastType = 'info', options?: ToastOptions): number {
  return addToastFn?.(message, type, options) ?? 0
}

export function dismissToast(id: number): void {
  if (id !== 0) removeToastFn?.(id)
}

// Runs `work` and, only if it is still running after `delayMs`, says so —
// then takes the notice back the moment the work settles. A recycle-bin
// operation normally answers within a couple of seconds; on a machine whose
// bin holds tens of thousands of entries it can take far longer, and a
// silent wait reads as a hang. Fast calls never show anything.
export async function withSlowHint<T>(work: () => Promise<T>, message: string, delayMs = 3000): Promise<T> {
  let hintId = 0
  const timer = setTimeout(() => { hintId = toast(message, 'info', { durationMs: 120_000 }) }, delayMs)
  try {
    return await work()
  } finally {
    clearTimeout(timer)
    dismissToast(hintId)
  }
}

// The L0 pattern from the risk-tier review: a reversible action takes effect
// at once and reports itself with an Undo button. `undo` restores the previous
// state; `message` says what was done ("Removed tag “Drama”"). The undo is
// offered for the action duration only — after that the state stands.
export function toastUndo(message: string, undo: () => void | Promise<void>) {
  toast(message, 'info', {
    action: {
      label: t('toast.undo'),
      run: async () => {
        try {
          await undo()
          toast(t('toast.undoDone'), 'success')
        } catch (err) {
          toast(err instanceof Error
            ? t('toast.undoFailedDetail', { detail: err.message })
            : t('toast.undoFailed'), 'error')
        }
      },
    },
  })
}

export function ToastContainer() {
  // Subscribing keeps the notification's own chrome in the chosen language
  // even if no other component on screen rerenders when the preference moves.
  const { t } = useI18n()
  const [toasts, setToasts] = useState<Toast[]>([])

  useEffect(() => {
    addToastFn = (message: string, type: ToastType, options?: ToastOptions) => {
      const id = ++toastId
      const duration = options?.durationMs ?? (options?.action ? ACTION_DURATION : DEFAULT_DURATION)
      setToasts(prev => [...prev, { id, message, type, action: options?.action }])
      setTimeout(() => {
        setToasts(prev => prev.filter(t => t.id !== id))
      }, duration)
      return id
    }
    removeToastFn = id => { setToasts(prev => prev.filter(t => t.id !== id)) }
    return () => {
      addToastFn = null
      removeToastFn = null
    }
  }, [])

  const icons = {
    success: CheckCircle,
    error: AlertCircle,
    info: Info,
  }

  return (
    <div className="fixed bottom-6 right-6 z-50 flex flex-col gap-3">
      {toasts.map(toastItem => {
        const Icon = icons[toastItem.type]
        return (
          <div
            key={toastItem.id}
            // Errors interrupt (role=alert); everything else is announced when
            // the screen reader is free. Without this a failed save was
            // completely silent for assistive-tech users.
            role={toastItem.type === 'error' ? 'alert' : 'status'}
            aria-live={toastItem.type === 'error' ? 'assertive' : 'polite'}
            className={cn(
              "flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 shadow-card-hover animate-slide-in-right",
              toastItem.type === 'success' && "border-l-4 border-l-[hsl(var(--tag-green))]",
              toastItem.type === 'error' && "border-l-4 border-l-destructive",
              toastItem.type === 'info' && "border-l-4 border-l-primary",
            )}
          >
            <Icon className={cn(
              "h-4 w-4 shrink-0",
              toastItem.type === 'success' && "text-[hsl(var(--tag-green))]",
              toastItem.type === 'error' && "text-destructive",
              toastItem.type === 'info' && "text-primary",
            )} />
            <span className="text-sm text-foreground">{toastItem.message}</span>
            {toastItem.action && (
              <button
                onClick={() => {
                  void toastItem.action!.run()
                  setToasts(prev => prev.filter(x => x.id !== toastItem.id))
                }}
                className="ml-2 flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs font-medium text-primary transition-smooth hover:bg-primary/10"
              >
                <Undo2 className="h-3 w-3" />
                {toastItem.action.label}
              </button>
            )}
            <button
              onClick={() => setToasts(prev => prev.filter(x => x.id !== toastItem.id))}
              aria-label={t('toast.dismiss')}
              className="ml-2 text-muted-foreground hover:text-foreground transition-smooth"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
