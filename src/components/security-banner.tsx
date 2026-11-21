import { useState } from 'react'
import { ShieldAlert, X } from 'lucide-react'
import { clientSecurity } from '@/lib/api'
import { useApp } from '@/lib/store'

// One-time first-run banner for the one configuration the UI must surface
// loudly: no access password while the server listens on every interface —
// any device on the LAN can browse, play and edit metadata. Dismissible; the
// choice is remembered for this browser. A loopback-only deployment or a
// password-protected one never sees it.
const DISMISSED_KEY = 'videovault-security-banner-dismissed'

export function SecurityBanner() {
  const { setShowSettings } = useApp()
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(DISMISSED_KEY) === '1' } catch { return true }
  })
  const open = !clientSecurity.hasPassword && !clientSecurity.bindLoopback && !dismissed
  if (!open) return null

  const dismiss = () => {
    try { localStorage.setItem(DISMISSED_KEY, '1') } catch { /* private mode */ }
    setDismissed(true)
  }

  return (
    <div role="status" className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
      <p className="min-w-0 flex-1 text-foreground">
        No access password is set and the server listens on every network interface — any device on this
        network can browse, play and edit metadata.{' '}
        <button
          onClick={() => { dismiss(); setShowSettings(true) }}
          className="font-medium text-amber-400 underline underline-offset-2 hover:text-amber-300"
        >
          Set an access password
        </button>{' '}
        or bind the server to loopback if this is a shared network.
      </p>
      <button
        onClick={dismiss}
        aria-label="Dismiss"
        className="shrink-0 rounded-md p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
