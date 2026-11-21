import { useEffect, useState } from 'react'
import { api, clientSecurity, isLocalClient } from '@/lib/api'
import { Tv } from 'lucide-react'
import { cn } from '@/lib/utils'
import { toast } from '../ui/toast'
import { useConfirm } from '../ui/confirm'

// LAN DLNA sharing: one switch that gates the SSDP heartbeat and the whole
// DLNA HTTP surface, taking effect immediately. The watch-state caveat is
// stated here because the DLNA protocol gives no playback feedback.
export function DlnaSection() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirm()

  useEffect(() => {
    api.getDlnaSettings().then(data => setEnabled(data.enabled)).catch(() => {})
  }, [])

  const toggle = async () => {
    if (enabled === null || busy) return
    // DLNA cannot authenticate: without the access password the announcement
    // is open to the whole network, so enabling it in open mode is an explicit
    // choice, not a side effect of flipping a switch.
    if (!enabled && !clientSecurity.hasPassword) {
      const ok = await confirm('No access password is set — DLNA will announce this library to every device on the network, and the DLNA protocol cannot require a password.\nEnable sharing anyway?')
      if (!ok) return
    }
    setBusy(true)
    const next = !enabled
    try {
      await api.setDlnaEnabled(next)
      setEnabled(next)
      toast(next
        ? 'DLNA sharing on — TVs on this network can discover VideoVault'
        : 'DLNA sharing off — discovery stopped, DLNA endpoints answer 404', 'success')
    } catch (err) {
      toast(`Failed to update DLNA sharing: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Tv className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">LAN Sharing (DLNA)</h3>
      </div>
      <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
        <div className="min-w-0">
          <p className="text-sm text-foreground">Announce the library on the local network</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Smart TVs and media boxes can browse and play without installing anything. Playback from a TV does not write watch progress or history — the DLNA protocol carries no feedback. Takes effect immediately.
          </p>
        </div>
        {isLocalClient ? (
          <button
            role="switch"
            aria-checked={!!enabled}
            disabled={busy || enabled === null}
            onClick={() => void toggle()}
            className={cn(
              'relative h-6 w-11 shrink-0 rounded-full transition-smooth disabled:opacity-50',
              enabled ? 'bg-primary' : 'bg-surface-hover border border-border',
            )}
          >
            <span
              className={cn(
                'absolute top-1 h-4 w-4 rounded-full bg-white shadow transition-smooth',
                enabled ? 'left-6' : 'left-1',
              )}
            />
          </button>
        ) : (
          // The switch is host-only on the server; a LAN client sees the state
          // read-only instead of a control that answers 403.
          <span className="shrink-0 text-xs text-muted-foreground">
            {enabled === null ? '…' : enabled ? 'On' : 'Off'} · change on the host
          </span>
        )}
      </div>
      {dialog}
    </section>
  )
}
