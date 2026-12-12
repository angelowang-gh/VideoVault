import { useEffect, useRef, useState } from 'react'
import { api, isLocalClient } from '@/lib/api'
import { useApp } from '@/lib/store'
import { toast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { ChevronDown, UserRound, Trash2, KeyRound, Plus } from 'lucide-react'

// Household profile switcher: pick the member whose progress, ratings and
// favorites this browser records. Switching happens in place (the store
// re-reads the rows it holds as the new member), so the tab, the filters, the
// scroll position and anything open on the page survive it.
// Member management (create/rename/delete/PIN) is a host-machine affordance
// and only renders there.

interface ProfileInfo {
  id: string
  name: string
  hasPin: boolean
  position: number
}

interface ProfilesPayload {
  profiles: ProfileInfo[]
  current: string
}

export function ProfileSwitcher({ compact = false }: { compact?: boolean }) {
  const { switchMember } = useApp()
  const [state, setState] = useState<ProfilesPayload | null>(null)
  const [open, setOpen] = useState(false)
  const [pendingPin, setPendingPin] = useState<ProfileInfo | null>(null)
  const [pinInput, setPinInput] = useState('')
  // A wrong PIN keeps the prompt open and says so next to the box. Closing it
  // on every refusal used to swallow the only feedback the user got.
  const [pinError, setPinError] = useState('')
  const pinInputRef = useRef<HTMLInputElement>(null)
  // Setting a PIN reuses the same modal shape as entering one — window.prompt
  // cannot validate the 4-8 digit rule or block on it.
  const [pinSetup, setPinSetup] = useState<ProfileInfo | null>(null)
  const [pinSetupInput, setPinSetupInput] = useState('')
  const [newName, setNewName] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<ProfileInfo | null>(null)
  const [renameInput, setRenameInput] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const { confirm, dialog } = useConfirm()

  const load = (signal?: AbortSignal) => {
    api.getProfiles(signal)
      .then(payload => setState(payload))
      .catch(() => { /* the switcher is cosmetic; a failed load leaves it hidden */ })
  }

  useEffect(() => {
    const controller = new AbortController()
    load(controller.signal)
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!open) return
    const onOutside = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [open])

  if (!state || state.profiles.length === 0) return null

  const current = state.profiles.find(profile => profile.id === state.current) ?? state.profiles[0]

  // A successful write rewrites the local list in place — every mutation
  // endpoint answers with the member's current shape — so the menu never
  // shows a stale member: set/remove PIN flips hasPin at once, create
  // appends, rename renames, delete removes. The reload that follows still
  // runs and reconciles anything this local edit got wrong (position,
  // current), but the window where a click would meet the old state is
  // closed, not shortened. Real bug this closes: the toast announcing a
  // fresh PIN beat the list refresh, a click on the member went through the
  // no-PIN branch and came back 403 instead of the PIN prompt.
  const applyMember = (member: ProfileInfo) => {
    setState(prev => {
      if (!prev) return prev
      const exists = prev.profiles.some(profile => profile.id === member.id)
      const profiles = exists
        ? prev.profiles.map(profile => (profile.id === member.id ? member : profile))
        : [...prev.profiles, member]
      return { ...prev, profiles }
    })
  }
  const removeMember = (id: string) => {
    setState(prev => (prev ? { ...prev, profiles: prev.profiles.filter(profile => profile.id !== id) } : prev))
  }

  const doSwitch = async (profile: ProfileInfo, pin?: string) => {
    try {
      await switchMember(profile.id, pin)
      setPendingPin(null)
      setPinInput('')
      setPinError('')
      // The store already holds the new member's rows; the trigger says so at
      // once instead of a round trip later.
      setState(prev => (prev ? { ...prev, current: profile.id } : prev))
      load()
      // The page no longer reloads, so the change needs a word of its own.
      toast(`Switched to "${profile.name}" — progress, ratings and favorites are now kept for ${profile.name}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : ''
      // A stale hasPin must not lock a member's door: when the server refuses
      // the switch because the profile is PIN-protected, open the prompt for
      // the member the user actually clicked instead of showing a dead end.
      // The in-place update above closes the known race; this catches any
      // staleness that finds its way back.
      if (/protected by a PIN/i.test(message)) {
        setPendingPin(profile)
        setPinInput('')
        setPinError('')
        return
      }
      if (/incorrect pin/i.test(message)) {
        // Keep the exact prompt the user typed into: no reopen, no focus loss,
        // no toast that disappears before it is read. The field is ready for a
        // second attempt and the limiter still counts the failed one.
        setPinError('Incorrect PIN')
        setPinInput('')
        pinInputRef.current?.focus()
        return
      }
      // Any other refusal (429 from the shared limiter, server unreachable):
      // nothing changed and the page stays on this member.
      toast(message || 'Switching profiles failed', 'error')
      setPendingPin(null)
      setPinInput('')
      setPinError('')
    }
  }

  const startSwitch = (profile: ProfileInfo) => {
    setOpen(false)
    if (profile.hasPin) {
      setPendingPin(profile)
      setPinInput('')
      setPinError('')
      return
    }
    void doSwitch(profile)
  }

  const confirmPin = async () => {
    if (!pendingPin) return
    await doSwitch(pendingPin, pinInput)
  }

  const createProfile = async () => {
    const name = newName?.trim()
    setNewName(null)
    if (!name) return
    try {
      applyMember(await api.createProfile(name))
      toast(`Member "${name}" created`)
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to create the member', 'error')
    }
  }

  const commitRename = async () => {
    if (!renaming) return
    const name = renameInput.trim()
    setRenaming(null)
    if (!name) return
    try {
      applyMember(await api.renameProfile(renaming.id, name))
      toast('Member renamed')
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Rename failed', 'error')
    }
  }

  const removeProfile = async (profile: ProfileInfo) => {
    const ok = await confirm(`Delete member "${profile.name}"?\nThe member's watch progress, ratings and favorites are deleted with it.`)
    if (!ok) return
    try {
      await api.deleteProfile(profile.id)
      removeMember(profile.id)
      toast(`Member "${profile.name}" deleted`)
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to delete the member', 'error')
    }
  }

  const togglePin = async (profile: ProfileInfo) => {
    if (profile.hasPin) {
      try {
        applyMember(await api.setProfilePin(profile.id, null))
        toast(`PIN removed from "${profile.name}"`)
        load()
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Failed to remove the PIN', 'error')
      }
      return
    }
    setPinSetup(profile)
    setPinSetupInput('')
  }

  const commitPinSetup = async () => {
    const profile = pinSetup
    if (!profile) return
    const pin = pinSetupInput
    if (!/^\d{4,8}$/.test(pin)) {
      toast('The PIN must be 4-8 digits', 'error')
      return
    }
    setPinSetup(null)
    try {
      applyMember(await api.setProfilePin(profile.id, pin))
      toast(`"${profile.name}" is now PIN-protected`)
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to set the PIN', 'error')
    }
  }

  return (
    <div ref={containerRef} className="relative">
      <Button
        variant="outline"
        size="sm"
        className={cn('gap-1.5', compact && 'px-2')}
        title="Current member (watch progress, ratings and favorites are kept per member)"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
          {current.name.slice(0, 1)}
        </span>
        {/* The name is the first thing to go on a phone; the avatar and the
            switcher itself stay, so the member is still reachable there. */}
        {!compact && <span className="hidden max-w-[6rem] truncate sm:inline">{current.name}</span>}
        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
      </Button>

      {(pendingPin || pinSetup) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={() => { setPendingPin(null); setPinSetup(null); setPinError('') }}>
          <div className="w-72 rounded-lg border border-border bg-background p-4 shadow-lg" onMouseDown={event => event.stopPropagation()}>
            {pendingPin ? (
              <>
                <p className="mb-2 text-sm font-medium">Enter the PIN for &ldquo;{pendingPin.name}&rdquo;</p>
                <input
                  ref={pinInputRef}
                  autoFocus
                  type="password"
                  inputMode="numeric"
                  value={pinInput}
                  onChange={event => { setPinInput(event.target.value.replace(/\D/g, '')); setPinError('') }}
                  onKeyDown={event => { if (event.key === 'Enter') void confirmPin() }}
                  className="w-full rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-primary"
                  placeholder="4-8 digits"
                  aria-label="Profile PIN"
                />
                {pinError && <p role="alert" className="mt-1.5 text-xs text-destructive">{pinError}</p>}
                <div className="mt-3 flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => { setPendingPin(null); setPinError('') }}>Cancel</Button>
                  <Button size="sm" onClick={() => void confirmPin()}>Enter</Button>
                </div>
              </>
            ) : pinSetup ? (
              <>
                <p className="mb-2 text-sm font-medium">Set a PIN for &ldquo;{pinSetup.name}&rdquo;</p>
                <input
                  autoFocus
                  type="password"
                  inputMode="numeric"
                  value={pinSetupInput}
                  onChange={event => setPinSetupInput(event.target.value.replace(/\D/g, ''))}
                  onKeyDown={event => { if (event.key === 'Enter') void commitPinSetup() }}
                  className="w-full rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-primary"
                  placeholder="4-8 digits"
                  aria-label="New profile PIN"
                />
                <p className="mt-1.5 text-xs text-muted-foreground">Required when switching into this member. 4-8 digits.</p>
                <div className="mt-3 flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setPinSetup(null)}>Cancel</Button>
                  <Button size="sm" onClick={() => void commitPinSetup()}>Save</Button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}

      {open && (
        <div className="absolute right-0 top-full z-40 mt-1 w-60">
          <div className="rounded-lg border border-border bg-background p-1 shadow-lg" role="menu">
              {state.profiles.map(profile => (
                <div key={profile.id} className="group flex items-center">
                  <button
                    role="menuitem"
                    onClick={() => startSwitch(profile)}
                    className={cn(
                      'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-smooth hover:bg-surface-hover',
                      profile.id === state.current && 'text-primary',
                    )}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                      {profile.name.slice(0, 1)}
                    </span>
                    <span className="truncate">{profile.name}</span>
                    {profile.hasPin && <KeyRound className="h-3 w-3 shrink-0 text-muted-foreground" />}
                    {profile.id === state.current && <span className="ml-auto text-xs text-muted-foreground">current</span>}
                  </button>
                  {isLocalClient && (
                    <div className="flex shrink-0 items-center pr-1 opacity-0 transition-opacity group-hover:opacity-100">
                      <button
                        title={profile.hasPin ? 'Remove PIN' : 'Set PIN'}
                        aria-label={profile.hasPin ? 'Remove PIN' : 'Set PIN'}
                        className="rounded p-1 text-muted-foreground hover:text-foreground"
                        onClick={() => void togglePin(profile)}
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                      </button>
                      <button
                        title="Rename"
                        aria-label="Rename member"
                        className="rounded p-1 text-muted-foreground hover:text-foreground"
                        onClick={() => { setRenaming(profile); setRenameInput(profile.name) }}
                      >
                        <UserRound className="h-3.5 w-3.5" />
                      </button>
                      {profile.id !== 'default' && (
                        <button
                          title="Delete member"
                          aria-label="Delete member"
                          className="rounded p-1 text-muted-foreground hover:text-destructive"
                          onClick={() => void removeProfile(profile)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
    
              {isLocalClient && (
                <div className="mt-1 border-t border-border pt-1">
                  {newName === null ? (
                    <button
                      role="menuitem"
                      onClick={() => setNewName('')}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
                    >
                      <Plus className="h-3.5 w-3.5" /> New member
                    </button>
                  ) : (
                    <div className="flex items-center gap-1 px-1 py-1">
                      <input
                        autoFocus
                        value={newName}
                        maxLength={40}
                        placeholder="Member name"
                        onChange={event => setNewName(event.target.value)}
                        onKeyDown={event => { if (event.key === 'Enter') void createProfile(); if (event.key === 'Escape') setNewName(null) }}
                        className="min-w-0 flex-1 rounded-md border border-border bg-surface px-2 py-1 text-sm outline-none focus:ring-1 focus:ring-primary"
                      />
                      <Button size="sm" variant="ghost" onClick={() => setNewName(null)}>Cancel</Button>
                      <Button size="sm" onClick={() => void createProfile()}>Add</Button>
                    </div>
                  )}
                </div>
              )}
          </div>

          {/* Outside the menu role on purpose: a paragraph is not a menu item,
              and inside one, assistive technology would skip the one sentence
              that says a member is a slice of one shared library, not an
              account. */}
          <p className="mt-1 rounded-lg border border-border bg-background p-2 text-[11px] leading-snug text-muted-foreground shadow-lg">
            Members share this library&apos;s password — a member is not a separate sign-in. Switching only
            changes whose progress, ratings and favorites this browser records.
          </p>
        </div>
      )}

      {renaming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={() => setRenaming(null)}>
          <div className="w-72 rounded-lg border border-border bg-background p-4 shadow-lg" onMouseDown={event => event.stopPropagation()}>
            <p className="mb-2 text-sm font-medium">Rename member</p>
            <input
              autoFocus
              value={renameInput}
              maxLength={40}
              onChange={event => setRenameInput(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') void commitRename() }}
              className="w-full rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-primary"
              aria-label="Member name"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setRenaming(null)}>Cancel</Button>
              <Button size="sm" onClick={() => void commitRename()}>Save</Button>
            </div>
          </div>
        </div>
      )}
      {dialog}
    </div>
  )
}
