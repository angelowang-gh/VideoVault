import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from '../ui/toast'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { api } from '@/lib/api'
import type { CreatedShareLink, ShareLink } from '@/lib/types'
import { Copy, Link2, Loader2, Trash2 } from 'lucide-react'

// Read-only share link for one video. The raw token is shown once (only its
// hash is stored server-side), so the dialog nudges the user to copy it before
// closing; previously minted links can be revoked here by managers.
export function ShareButton({ video }: { video: { id: string; name: string } }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        title="Create a read-only share link (plays without an account; revocable)"
        aria-label="Create a share link"
        className="rounded-md bg-background/70 p-1.5 text-muted-foreground transition-smooth hover:text-foreground"
      >
        <Link2 className="h-4 w-4" />
      </button>
      {open && <ShareDialog video={video} onClose={() => setOpen(false)} />}
    </>
  )
}

const EXPIRY_OPTIONS = [1, 7, 30] as const

function ShareDialog({ video, onClose }: {
  video: { id: string; name: string }
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [days, setDays] = useState<number>(7)
  const [allowDownload, setAllowDownload] = useState(true)
  const [password, setPassword] = useState('')
  const [links, setLinks] = useState<ShareLink[] | null>(null)
  const [created, setCreated] = useState<CreatedShareLink | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirm()

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [])

  useEffect(() => {
    let cancelled = false
    api.listShareLinks()
      .then(rows => { if (!cancelled) setLinks(rows.filter(row => row.videoId === video.id)) })
      .catch(() => { if (!cancelled) setLinks([]) })
    return () => { cancelled = true }
  }, [video.id, reloadKey])

  const create = async () => {
    if (password.length > 0 && (password.length < 4 || password.length > 64)) {
      toast('The password must be 4–64 characters', 'error')
      return
    }
    setBusy(true)
    try {
      const link = await api.createShareLink(video.id, days, {
        allowDownload,
        password: password.trim() === '' ? undefined : password,
      })
      setCreated(link)
      setPassword('')
      setReloadKey(key => key + 1)
      toast('Share link created', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Creating the share link failed', 'error')
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!created) return
    const absolute = `${window.location.origin}${created.url}`
    try {
      await navigator.clipboard.writeText(absolute)
      toast('Link copied', 'success')
    } catch {
      toast('Copy failed — select the link and copy it manually', 'error')
    }
  }

  const revoke = async (link: ShareLink) => {
    if (!(await confirm('Revoke this share link? Anyone holding it loses access immediately.'))) return
    setBusy(true)
    try {
      await api.revokeShareLink(link.id)
      if (created?.id === link.id) setCreated(null)
      setReloadKey(key => key + 1)
      toast('Share link revoked', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Revoking the share link failed', 'error')
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-label={`Share ${video.name}`}
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border border-border bg-card p-6 text-foreground shadow-card-hover backdrop:bg-background/80 backdrop:backdrop-blur-sm"
    >
      {dialog}
      <h3 className="mb-1 text-sm font-semibold">Share this video</h3>
      <p className="mb-4 text-xs text-muted-foreground">
        The link is read-only: it opens this one video in a simple player, cannot browse the library,
        and stops working when it expires or is revoked.
      </p>

      <div className="mb-3 space-y-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={allowDownload}
            onChange={event => setAllowDownload(event.currentTarget.checked)}
            className="h-3.5 w-3.5 rounded border-border"
          />
          Allow downloading a copy
        </label>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Password (optional)
          <input
            type="password"
            value={password}
            onChange={event => setPassword(event.currentTarget.value)}
            placeholder="4–64 characters"
            autoComplete="new-password"
            className="w-40 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
          />
        </label>
      </div>

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="text-xs text-muted-foreground">
          Expires in
          <select
            value={days}
            onChange={event => setDays(Number(event.target.value))}
            className="ml-2 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
          >
            {EXPIRY_OPTIONS.map(option => (
              <option key={option} value={option}>{option === 1 ? '1 day' : `${option} days`}</option>
            ))}
          </select>
        </label>
        <Button size="sm" disabled={busy} onClick={() => void create()}>
          {busy ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : <Link2 className="mr-2 h-3.5 w-3.5" />}
          Create link
        </Button>
      </div>

      {created && (
        <div className="mb-4 rounded-lg border border-primary/40 bg-primary/5 p-3">
          <p className="mb-2 text-xs text-muted-foreground">
            Copy this link now — it is not shown again after you close this dialog.
          </p>
          <div className="flex gap-2">
            <input
              readOnly
              value={`${window.location.origin}${created.url}`}
              onFocus={event => event.currentTarget.select()}
              className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
              aria-label="Share link"
            />
            <Button size="sm" variant="ghost" onClick={() => void copy()}>
              <Copy className="mr-1.5 h-3.5 w-3.5" /> Copy
            </Button>
          </div>
        </div>
      )}

      <h4 className="mb-2 text-xs font-semibold text-foreground">Active links for this video</h4>
      {links === null ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
        </div>
      ) : links.length === 0 ? (
        <p className="text-xs text-muted-foreground">No active share links.</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {links.map(link => (
            <li key={link.id} className="flex items-center gap-3 px-3 py-2 text-xs">
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                Expires {new Date(link.expiresAt).toLocaleString()}
              </span>
              {!link.allowDownload && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">no download</span>
              )}
              {link.hasPassword && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">password</span>
              )}
              <button
                onClick={() => void revoke(link)}
                disabled={busy}
                title="Revoke this link"
                aria-label="Revoke this link"
                className="rounded-md p-1.5 text-muted-foreground transition-smooth hover:text-red-400 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-5 flex justify-end">
        <Button variant="ghost" size="sm" onClick={onClose}>Close</Button>
      </div>
    </dialog>,
    document.body,
  )
}
