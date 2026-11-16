import { useEffect, useState } from 'react'
import { getAuthStatus, getAllowedHosts, setAccessPassword, setManagerPassword } from '@/lib/api'
import { Lock, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { toast } from '../ui/toast'

// Access password: one shared secret gating every LAN browser behind a
// sign-in page. The host machine is always trusted, and changing the password
// is a local-control route — LAN devices only get the server's 403. A set
// password also pins DLNA sharing off: the protocol cannot authenticate.
export function AccessSection() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [managerEnabled, setManagerEnabled] = useState<boolean | null>(null)
  const [allowedHosts, setAllowedHosts] = useState<string[] | null>(null)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const { confirm: confirmDialog, dialog } = useConfirm()

  useEffect(() => {
    getAuthStatus().then(data => {
      setEnabled(data.enabled)
      setManagerEnabled(data.managerPasswordEnabled)
    }).catch(() => setEnabled(null))
    getAllowedHosts().then(data => setAllowedHosts(data.hosts)).catch(() => setAllowedHosts(null))
  }, [])

  const saveManagerPassword = async (next: string | null) => {
    setBusy(true)
    try {
      const result = await setManagerPassword(next)
      setManagerEnabled(result.managerPasswordEnabled)
      toast(result.message, 'success')
    } catch (err) {
      toast(`Failed to update manager password: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const submitManager = () => {
    if (busy) return
    if (password.length < 4) {
      toast('Manager password must be at least 4 characters', 'error')
      return
    }
    if (password !== confirm) {
      toast('The two passwords do not match', 'error')
      return
    }
    void saveManagerPassword(password)
    setPassword('')
    setConfirm('')
  }

  const save = async (next: string) => {
    setBusy(true)
    try {
      const result = await setAccessPassword(next)
      setEnabled(result.enabled)
      setPassword('')
      setConfirm('')
      toast(result.message, 'success')
    } catch (err) {
      toast(`Failed to update access password: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const submit = () => {
    if (busy || enabled === null) return
    if (password.length === 0) {
      toast('Enter a password first — use Remove to turn protection off', 'error')
      return
    }
    if (password.length < 4) {
      toast('Password must be at least 4 characters', 'error')
      return
    }
    if (password !== confirm) {
      toast('The two passwords do not match', 'error')
      return
    }
    void save(password)
  }

  const remove = async () => {
    if (busy || enabled !== true) return
    const ok = await confirmDialog(
      'Remove the access password?\nLAN devices will browse and play without signing in again, and DLNA sharing becomes available.',
    )
    if (ok) void save('')
  }

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Lock className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Access Password</h3>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        With a password set, every browser on the LAN must sign in once at <code className="rounded bg-surface-hover px-1">/auth</code> before it can browse, stream, or write metadata. The host machine stays trusted without signing in. Sessions last 30 days; changing the password signs all devices out. While protection is on, DLNA sharing is disabled.
      </p>
      {enabled === null ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking status…</div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-xs">
            <span className={cn('inline-block h-2 w-2 rounded-full', enabled ? 'bg-primary' : 'bg-muted-foreground/40')} />
            <span className={enabled ? 'text-foreground' : 'text-muted-foreground'}>
              {enabled ? 'Protection is on — LAN devices must sign in' : 'No password — LAN access is open (trusted-LAN mode)'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder={enabled ? 'New password' : 'Password (min 4 characters)'}
              autoComplete="new-password"
              className="h-8 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
            />
            <input
              type="password"
              value={confirm}
              onChange={e => setConfirm(e.target.value)}
              placeholder="Repeat password"
              autoComplete="new-password"
              className="h-8 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
            />
            <Button size="sm" disabled={busy || password.length === 0} onClick={submit}>
              {enabled ? 'Change password' : 'Enable protection'}
            </Button>
            {enabled ? (
              <button
                onClick={() => void remove()}
                disabled={busy}
                className="rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground transition-smooth hover:border-destructive hover:text-destructive disabled:opacity-40"
              >
                Remove password
              </button>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            Changes take effect on the host machine only — LAN clients cannot read or change this setting. The server may also boot with a fixed password via the <code className="rounded bg-surface-hover px-1">VIDEOVAULT_PASSWORD</code> environment variable.
          </p>
        </div>
      )}
      {/* Manager password: decides which LAN sign-ins may organize the
          library. Everyone who signs in with the plain access password gets a
          read-only (viewer) session while this is on. */}
      <div className="mt-4 border-t border-border pt-3">
        <h3 className="mb-2 text-sm font-semibold text-foreground">Manager Password</h3>
        <p className="mb-3 text-xs text-muted-foreground">
          Optional second password. Signing in with it grants full library editing (tags, metadata, collections, faces); the plain access password then only allows watching, searching and personal progress/ratings. While it is unset, every sign-in may edit the library.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <span className={cn('inline-block h-2 w-2 rounded-full', managerEnabled ? 'bg-primary' : 'bg-muted-foreground/40')} />
          <span className={managerEnabled ? 'text-xs text-foreground' : 'text-xs text-muted-foreground'}>
            {managerEnabled ? 'Manager password is on — access-password sign-ins are read-only' : 'No manager password — every sign-in can edit the library'}
          </span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input
            type="password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            placeholder="Manager password (min 4 characters)"
            autoComplete="new-password"
            className="h-8 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
          />
          <input
            type="password"
            value={confirm}
            onChange={e => setConfirm(e.target.value)}
            placeholder="Repeat password"
            autoComplete="new-password"
            className="h-8 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
          />
          <Button size="sm" disabled={busy || password.length === 0} onClick={submitManager}>
            {managerEnabled ? 'Change manager password' : 'Enable manager password'}
          </Button>
          {managerEnabled ? (
            <button
              onClick={() => { setPassword(''); setConfirm(''); void saveManagerPassword(null) }}
              disabled={busy}
              className="rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground transition-smooth hover:border-destructive hover:text-destructive disabled:opacity-40"
            >
              Remove manager password
            </button>
          ) : null}
        </div>
      </div>
      {allowedHosts && allowedHosts.length > 0 && (
        <div className="mt-4 border-t border-border pt-3">
          <p className="mb-1 text-xs font-medium text-foreground">Addresses this server answers as</p>
          <p className="mb-2 text-[11px] text-muted-foreground">
            A browser using a different name (or one resolved from outside) is refused before the sign-in page — that is the DNS-rebinding guard. Extra names can be allowed permanently via <code className="rounded bg-surface-hover px-1">VIDEOVAULT_ALLOWED_HOSTS</code>.
          </p>
          <ul className="flex flex-wrap gap-1.5">
            {allowedHosts.map(host => (
              <li key={host} className="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{host}</li>
            ))}
          </ul>
        </div>
      )}
      {dialog}
    </section>
  )
}
