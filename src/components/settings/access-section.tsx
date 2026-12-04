import { useEffect, useState } from 'react'
import {
  getAuthStatus, getAllowedHosts, setAccessPassword, setManagerPassword, trustLan, untrustLan,
  applyClientContext, clientCapability, clientSecurity, isLocalClient, type ClientSecurity,
} from '@/lib/api'
import { Lock, Loader2, ShieldCheck, Tv, Wifi, WifiOff } from 'lucide-react'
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
  const [lanTrusted, setLanTrusted] = useState(false)
  const [lanTrustedByEnv, setLanTrustedByEnv] = useState(false)
  const [loopback, setLoopback] = useState(true)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const { confirm: confirmDialog, dialog } = useConfirm()

  useEffect(() => {
    getAuthStatus().then(data => {
      setEnabled(data.enabled)
      setManagerEnabled(data.managerPasswordEnabled)
      setLanTrusted(data.lanTrusted)
      setLanTrustedByEnv(data.lanTrustedByEnv === true)
      setLoopback(data.bindLoopback)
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

  // The settings panel is a tab of its own, so the first-run banner (which
  // lives on the Videos tab) is not mounted while any of the three handlers
  // below run: an event alone cannot reach it. Each handler therefore also
  // writes the answer into the shared client posture, which is what the banner
  // reads when it mounts again; the event is for whatever is on the page.
  const syncPosture = (security: Partial<ClientSecurity>) =>
    applyClientContext(isLocalClient, clientCapability, security)

  const save = async (next: string) => {
    setBusy(true)
    try {
      const result = await setAccessPassword(next)
      setEnabled(result.enabled)
      setLoopback(result.bindLoopback)
      setPassword('')
      setConfirm('')
      syncPosture({ hasPassword: result.enabled, bindLoopback: result.bindLoopback })
      toast(result.message, 'success')
      // A password is the other way to settle the first-run question.
      window.dispatchEvent(new Event('vv:security-changed'))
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
      'Remove the access password?\nThe server returns to this machine only unless this network is trusted, and DLNA sharing becomes available.',
    )
    if (ok) void save('')
  }

  // The second legal way to open the LAN: no password, every device trusted.
  // Persisted by the server and applied to the running listener immediately.
  const trust = async () => {
    if (busy) return
    setBusy(true)
    try {
      const result = await trustLan()
      setLanTrusted(result.lanTrusted)
      setLoopback(result.bindLoopback)
      syncPosture({ lanTrusted: result.lanTrusted, bindLoopback: result.bindLoopback })
      // A pinned server only stores the decision: nothing changed for the
      // other devices, so that answer is a warning, not a success.
      toast(result.message, result.bindLoopback ? 'error' : 'success')
      window.dispatchEvent(new Event('vv:security-changed'))
    } catch (err) {
      toast(`Could not enable LAN access: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  // The reverse decision, so trusting the network is not a one-way door. With
  // no password the server returns to 127.0.0.1 the moment the answer has left
  // — and that cuts off a host browser that opened the app through its own
  // LAN address, so the confirmation names the address to reopen.
  const untrust = async () => {
    if (busy) return
    const viaLan = !['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname)
    const ok = await confirmDialog([
      enabled
        ? 'Stop trusting this network? LAN devices still sign in while a password is set; removing the password later will keep the server on this machine only.'
        : 'Stop trusting this network? Other devices lose access immediately.',
      viaLan ? `This page was opened through ${window.location.host} and will stop responding — reopen it at http://localhost:${window.location.port || '80'}.` : '',
    ].filter(Boolean).join('\n'))
    if (!ok) return
    setBusy(true)
    try {
      const result = await untrustLan()
      setLanTrusted(result.lanTrusted)
      setLanTrustedByEnv(false)
      setLoopback(result.bindLoopback)
      syncPosture({ lanTrusted: result.lanTrusted, bindLoopback: result.bindLoopback })
      toast(result.message, 'success')
      // The other way round from vv:security-changed: the first-run question
      // (password or trust?) is open again.
      window.dispatchEvent(new Event('vv:security-closed'))
    } catch (err) {
      toast(`Could not revoke LAN trust: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Lock className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Access Password</h3>
      </div>
      <SecurityStatusCard passwordEnabled={enabled} lanTrusted={lanTrusted} loopback={loopback} />
      <p className="mb-3 text-xs text-muted-foreground">
        With a password set, every browser on the LAN must sign in once at <code className="rounded bg-surface-hover px-1">/auth</code> before it can browse, stream, or write metadata. The host machine stays trusted without signing in. Sessions last 30 days; changing the password signs all devices out. While protection is on, DLNA sharing is disabled. Without a password the server listens on this machine only unless the network is explicitly trusted (or started with <code className="rounded bg-surface-hover px-1">VIDEOVAULT_TRUST_LAN=1</code>).
      </p>
      {enabled === null ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking status…</div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-xs">
            <span className={cn('inline-block h-2 w-2 rounded-full', enabled || lanTrusted ? 'bg-primary' : 'bg-muted-foreground/40')} />
            <span className={enabled || lanTrusted ? 'text-foreground' : 'text-muted-foreground'}>
              {enabled ? 'Protection is on — LAN devices must sign in'
                : lanTrusted ? (loopback
                  ? 'No password — this network is trusted, but the server stays on this machine'
                  : 'No password — this network is trusted; every device can browse and edit')
                : 'No password — this machine only; other devices cannot connect'}
            </span>
          </div>
          {enabled === false && !lanTrusted && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs">
              <span className="min-w-0 flex-1 text-amber-200/90">
                To reach this library from a phone or TV without a password, trust this network explicitly.
              </span>
              <button
                onClick={() => void trust()}
                disabled={busy}
                className="rounded-md border border-amber-500/50 px-2 py-1 text-xs font-medium text-amber-300 transition-smooth hover:bg-amber-500/15 disabled:opacity-40"
              >
                Trust this network
              </button>
            </div>
          )}
          {lanTrusted && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-2 text-xs">
              <span className="min-w-0 flex-1 text-muted-foreground">
                {enabled
                  ? 'This network is trusted as well: without a password, every device on it could browse and edit the library.'
                  : loopback
                    ? 'This network is trusted, but the server is pinned to this machine (VIDEOVAULT_BIND=loopback), so no other device can connect.'
                    : 'Any device on this network can browse and edit the library without signing in.'}
              </span>
              {lanTrustedByEnv ? (
                <span className="text-muted-foreground">
                  Forced on by <code className="rounded bg-surface-hover px-1">VIDEOVAULT_TRUST_LAN</code> — remove the variable and restart to close it.
                </span>
              ) : (
                <button
                  onClick={() => void untrust()}
                  disabled={busy}
                  className="rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-smooth hover:border-destructive hover:text-destructive disabled:opacity-40"
                >
                  Stop trusting this network
                </button>
              )}
            </div>
          )}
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

// Cross-dimension posture summary: password, DLNA and binding are three
// different settings that together decide who can reach this server, but they
// used to live on separate pages. One card answers "am I exposed?" at a
// glance; the loud case is an open (password-less) instance listening on
// every interface.
function SecurityStatusCard({ passwordEnabled, lanTrusted, loopback }: { passwordEnabled: boolean | null; lanTrusted: boolean; loopback: boolean }) {
  const dlnaOn = clientSecurity.dlnaEnabled
  const exposed = passwordEnabled === false && !loopback
  return (
    <div className={cn(
      'mb-3 rounded-lg border p-3',
      exposed ? 'border-amber-500/40 bg-amber-500/10' : 'border-border bg-surface',
    )}>
      <div className="flex items-center gap-2">
        <ShieldCheck className={cn('h-4 w-4', exposed ? 'text-amber-400' : 'text-primary')} />
        <h4 className="text-xs font-semibold text-foreground">Security status</h4>
        {exposed && (
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-medium text-amber-400">open instance</span>
        )}
      </div>
      <ul className="mt-2 space-y-1 text-xs">
        <li className="flex items-center gap-2 text-muted-foreground">
          <Lock className="h-3 w-3 shrink-0" />
          <span>
            Access password:{' '}
            <span className={passwordEnabled ? 'text-foreground' : 'text-amber-400'}>
              {passwordEnabled === null ? 'checking…' : passwordEnabled ? 'on'
                : lanTrusted ? 'off — this network is explicitly trusted' : 'off — this machine only'}
            </span>
          </span>
        </li>
        <li className="flex items-center gap-2 text-muted-foreground">
          <Tv className="h-3 w-3 shrink-0" />
          <span>
            DLNA sharing:{' '}
            <span className="text-foreground">{dlnaOn ? 'on — announced to the whole network (no password possible)' : 'off (default)'}</span>
          </span>
        </li>
        <li className="flex items-center gap-2 text-muted-foreground">
          {loopback ? <WifiOff className="h-3 w-3 shrink-0" /> : <Wifi className="h-3 w-3 shrink-0" />}
          <span>
            Listening:{' '}
            <span className="text-foreground">{loopback ? 'loopback only — this machine only' : 'every network interface — the LAN can connect'}</span>
          </span>
        </li>
      </ul>
      {exposed && (
        <p className="mt-2 text-[11px] text-amber-400">
          This network is explicitly trusted without a password. Set an access password above to require sign-in.
        </p>
      )}
    </div>
  )
}
