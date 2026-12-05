import { useEffect, useState } from 'react'
import { ShieldAlert, Loader2, X } from 'lucide-react'
import { clientSecurity, trustLan } from '@/lib/api'
import { useOpenSettings } from '@/lib/use-open-settings'
import { toast } from '@/components/ui/toast'

// First-run exposure decision. A fresh install has no access password, so the
// server deliberately listens on loopback only: other devices cannot reach it
// until the host picks one of the two ways to open the LAN — set a password, or
// explicitly trust this network. The banner disappears once either choice is
// made — except when the listener is pinned by VIDEOVAULT_BIND=loopback: the
// trust is saved but the LAN still cannot be reached, so the banner stays up
// (with the server's own explanation) instead of claiming the network is open.
const DISMISSED_KEY = 'videovault-security-banner-dismissed'

export function SecurityBanner() {
  // "Set a password" has to land on Access Password. Opening the panel alone
  // would drop the reader on its default section (Video Folders), so the entry
  // point names the section through its deep link.
  const openSettings = useOpenSettings()
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(DISMISSED_KEY) === '1' } catch { return true }
  })
  // What this session learned about the posture beyond the boot snapshot:
  // whether the LAN was opened from here, and a change counter. The counter is
  // never read — it only makes every announcement a new state object, because
  // clientSecurity is read at render time and a "trust revoked" event has to
  // repaint even when `trusted` was already false.
  const [posture, setPosture] = useState({ trusted: false, changes: 0 })
  const [busy, setBusy] = useState(false)
  // The settings panel can resolve the question too; it announces the change
  // so the banner does not keep claiming the LAN is closed. Revoking the trust
  // is the opposite turn — the server is back to loopback only, so the
  // question is open again.
  useEffect(() => {
    const settle = () => setPosture(p => ({ ...p, trusted: true }))
    const reopen = () => setPosture(p => ({ trusted: false, changes: p.changes + 1 }))
    window.addEventListener('vv:security-changed', settle)
    window.addEventListener('vv:security-closed', reopen)
    return () => {
      window.removeEventListener('vv:security-changed', settle)
      window.removeEventListener('vv:security-closed', reopen)
    }
  }, [])
  const open = !clientSecurity.hasPassword && !clientSecurity.lanTrusted && !posture.trusted && !dismissed
  if (!open) return null

  const dismiss = () => {
    try { localStorage.setItem(DISMISSED_KEY, '1') } catch { /* private mode */ }
    setDismissed(true)
  }

  const trust = async () => {
    if (busy) return
    setBusy(true)
    try {
      const result = await trustLan()
      // The endpoint reports whether the listener actually moved; a pinned
      // server only stores the decision. Keep the warning and flag it as a
      // failure, because nothing changed for the other devices on the LAN.
      if (!result.bindLoopback) setPosture(p => ({ ...p, trusted: true }))
      toast(result.message, result.bindLoopback ? 'error' : 'success')
    } catch (err) {
      toast(`Could not enable LAN access: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    // The actions wrap under the sentence on a narrow screen. Kept on one
    // line they squeezed the sentence to a word or two per line, and the
    // banner grew to two thirds of a phone screen — with the library pushed
    // below it.
    <div role="status" className="mx-4 mt-3 flex flex-wrap items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
      <p className="min-w-0 flex-1 text-foreground">
        This server is listening on <span className="font-medium">127.0.0.1 only</span> — other devices on the
        network cannot open the library yet. Set an access password, or explicitly trust this network if every
        device on it should be able to browse and edit.
      </p>
      <div className="flex w-full shrink-0 items-center gap-4 sm:w-auto sm:gap-2">
        <button
          onClick={() => { dismiss(); openSettings('access') }}
          className="font-medium text-amber-400 underline underline-offset-2 hover:text-amber-300"
        >
          Set a password
        </button>
        <button
          onClick={() => void trust()}
          disabled={busy}
          className="inline-flex items-center gap-1 rounded-md border border-amber-500/50 px-2 py-1 text-xs font-medium text-amber-300 transition-smooth hover:bg-amber-500/15 disabled:opacity-50"
        >
          {busy && <Loader2 className="h-3 w-3 animate-spin" />}
          Trust this network
        </button>
        <button
          onClick={dismiss}
          aria-label="Dismiss"
          className="shrink-0 rounded-md p-1 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}
