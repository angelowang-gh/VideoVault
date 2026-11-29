import { useEffect, useState } from 'react'
import { api, clientSecurity, isLocalClient } from '@/lib/api'
import type { ProfileInfo } from '@/lib/types'
import { Tv } from 'lucide-react'
import { cn } from '@/lib/utils'
import { toast } from '../ui/toast'
import { useConfirm } from '../ui/confirm'

// LAN DLNA sharing: one switch that gates the SSDP heartbeat and the whole
// DLNA HTTP surface, taking effect immediately. The watch-state caveat is
// stated here because the DLNA protocol gives no playback feedback.
export function DlnaSection() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [profileId, setProfileId] = useState('')
  const [profiles, setProfiles] = useState<ProfileInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [castProgress, setCastProgress] = useState<boolean | null>(null)
  const [castBusy, setCastBusy] = useState(false)
  const { confirm, dialog } = useConfirm()

  useEffect(() => {
    api.getDlnaSettings()
      .then(data => { setEnabled(data.enabled); setProfileId(data.profileId) })
      .catch(() => {})
    api.getProfiles()
      .then(data => setProfiles(data.profiles))
      .catch(() => {})
    // A failed read leaves the switch disabled rather than guessing a state
    // the player may not be using.
    api.getCastProgress()
      .then(data => setCastProgress(data.enabled !== false))
      .catch(() => {})
  }, [])

  const toggleCastProgress = async () => {
    if (castProgress === null || castBusy) return
    setCastBusy(true)
    const next = !castProgress
    try {
      await api.setCastProgress(next)
      setCastProgress(next)
      toast(next
        ? 'Cast progress on — Chromecast playback now counts toward history and Continue watching'
        : 'Cast progress off — Chromecast playback is no longer recorded', 'success')
    } catch (err) {
      toast(`Failed to update cast progress: ${(err as Error).message}`, 'error')
    } finally {
      setCastBusy(false)
    }
  }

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

  const pickProfile = async (next: string) => {
    if (enabled === null || busy || next === profileId) return
    setBusy(true)
    try {
      const saved = await api.setDlnaEnabled(enabled, next)
      setProfileId(saved.profileId)
      toast('DLNA now browses that household profile', 'success')
    } catch (err) {
      toast(`Failed to change the DLNA profile: ${(err as Error).message}`, 'error')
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
            Smart TVs and media boxes can browse and play without installing anything. Playback from a TV does not write watch progress or history — the DLNA protocol carries no feedback (Chromecast does; see the switch below). Takes effect immediately.
          </p>
        </div>
        {isLocalClient ? (
          <button
            role="switch"
            aria-label="Announce the library on the local network"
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
          <span data-setting="dlna" className="shrink-0 text-xs text-muted-foreground">
            {enabled === null ? '…' : enabled ? 'On' : 'Off'} · change on the host
          </span>
        )}
      </div>
      {/* The one place the DLNA / Chromecast watch-state boundary is written
          down: DLNA cannot report anything back, Chromecast can and does. */}
      <div className="mt-3 flex items-center justify-between gap-4 rounded-lg border border-border p-3">
        <div className="min-w-0">
          <p className="text-sm text-foreground">Count Chromecast playback in the library</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            While casting, the position on the TV is written to history, Continue watching and the watched mark, just like playback in this browser. DLNA playback from a TV is never recorded — that protocol carries no feedback.
          </p>
        </div>
        {isLocalClient ? (
          <button
            role="switch"
            aria-label="Count Chromecast playback in the library"
            aria-checked={castProgress === true}
            disabled={castBusy || castProgress === null}
            onClick={() => void toggleCastProgress()}
            className={cn(
              'relative h-6 w-11 shrink-0 rounded-full transition-smooth disabled:opacity-50',
              castProgress ? 'bg-primary' : 'bg-surface-hover border border-border',
            )}
          >
            <span
              className={cn(
                'absolute top-1 h-4 w-4 rounded-full bg-white shadow transition-smooth',
                castProgress ? 'left-6' : 'left-1',
              )}
            />
          </button>
        ) : (
          <span data-setting="castProgress" className="shrink-0 text-xs text-muted-foreground">
            {castProgress === null ? '…' : castProgress ? 'On' : 'Off'} · change on the host
          </span>
        )}
      </div>
      {profiles.length > 0 && (
        <label className="mt-3 flex items-center justify-between gap-4 rounded-lg border border-border p-3">
          <span className="min-w-0">
            <span className="block text-sm text-foreground">TV browses as</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              Which household member&apos;s watch state and favorites the Unwatched and Favorites views use.
            </span>
          </span>
          <select
            value={profileId}
            disabled={busy || !isLocalClient || enabled === null}
            onChange={event => void pickProfile(event.target.value)}
            className="shrink-0 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
          >
            {profiles.map(profile => (
              <option key={profile.id} value={profile.id}>{profile.name}</option>
            ))}
          </select>
        </label>
      )}
      {dialog}
    </section>
  )
}
