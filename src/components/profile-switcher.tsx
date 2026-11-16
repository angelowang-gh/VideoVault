import { useEffect, useRef, useState } from 'react'
import { api, isLocalClient } from '@/lib/api'
import { toast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { ChevronDown, UserRound, Trash2, KeyRound, Plus } from 'lucide-react'

// Household profile switcher: pick the member whose progress, ratings and
// favorites this browser records. Switching reloads the page so every view
// (resume positions, counts, history) re-derives from the new member's slice.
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
  const [state, setState] = useState<ProfilesPayload | null>(null)
  const [open, setOpen] = useState(false)
  const [pendingPin, setPendingPin] = useState<ProfileInfo | null>(null)
  const [pinInput, setPinInput] = useState('')
  const [newName, setNewName] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<ProfileInfo | null>(null)
  const [renameInput, setRenameInput] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)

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

  const doSwitch = async (profile: ProfileInfo, pin?: string) => {
    try {
      await api.switchProfile(profile.id, pin)
      // A full reload is the cheapest way to make every cached view, scroll
      // position and derived count agree with the new member's slice.
      window.location.reload()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Switching profiles failed', 'error')
      setPendingPin(null)
      setPinInput('')
    }
  }

  const startSwitch = (profile: ProfileInfo) => {
    setOpen(false)
    if (profile.hasPin) {
      setPendingPin(profile)
      setPinInput('')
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
      await api.createProfile(name)
      toast(`成员「${name}」已创建`)
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : '创建成员失败', 'error')
    }
  }

  const commitRename = async () => {
    if (!renaming) return
    const name = renameInput.trim()
    setRenaming(null)
    if (!name) return
    try {
      await api.renameProfile(renaming.id, name)
      toast('成员已改名')
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : '改名失败', 'error')
    }
  }

  const removeProfile = async (profile: ProfileInfo) => {
    if (!window.confirm(`删除成员「${profile.name}」?该成员的观看进度、评分与收藏将一并删除。`)) return
    try {
      await api.deleteProfile(profile.id)
      toast(`成员「${profile.name}」已删除`)
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : '删除成员失败', 'error')
    }
  }

  const togglePin = async (profile: ProfileInfo) => {
    if (profile.hasPin) {
      try {
        await api.setProfilePin(profile.id, null)
        toast(`已清除「${profile.name}」的 PIN`)
        load()
      } catch (err) {
        toast(err instanceof Error ? err.message : '清除 PIN 失败', 'error')
      }
      return
    }
    const pin = window.prompt(`为「${profile.name}」设置 4-8 位数字 PIN(切换进入时需要),留空取消:`)
    if (pin === null) return
    if (!/^\d{4,8}$/.test(pin)) {
      toast('PIN 必须是 4-8 位数字', 'error')
      return
    }
    try {
      await api.setProfilePin(profile.id, pin)
      toast(`「${profile.name}」已受 PIN 保护`)
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : '设置 PIN 失败', 'error')
    }
  }

  return (
    <div ref={containerRef} className="relative">
      <Button
        variant="outline"
        size="sm"
        className={cn('gap-1.5', compact && 'px-2')}
        title="当前成员(观看进度、评分与收藏按成员分开)"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
          {current.name.slice(0, 1)}
        </span>
        {!compact && <span className="max-w-[6rem] truncate">{current.name}</span>}
        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
      </Button>

      {pendingPin && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={() => setPendingPin(null)}>
          <div className="w-72 rounded-lg border border-border bg-background p-4 shadow-lg" onMouseDown={event => event.stopPropagation()}>
            <p className="mb-2 text-sm font-medium">输入「{pendingPin.name}」的 PIN</p>
            <input
              autoFocus
              type="password"
              inputMode="numeric"
              value={pinInput}
              onChange={event => setPinInput(event.target.value.replace(/\D/g, ''))}
              onKeyDown={event => { if (event.key === 'Enter') void confirmPin() }}
              className="w-full rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-primary"
              placeholder="4-8 位数字"
              aria-label="Profile PIN"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPendingPin(null)}>取消</Button>
              <Button size="sm" onClick={() => void confirmPin()}>进入</Button>
            </div>
          </div>
        </div>
      )}

      {open && (
        <div className="absolute right-0 top-full z-40 mt-1 w-60 rounded-lg border border-border bg-background p-1 shadow-lg" role="menu">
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
                {profile.id === state.current && <span className="ml-auto text-xs text-muted-foreground">当前</span>}
              </button>
              {isLocalClient && (
                <div className="flex shrink-0 items-center pr-1 opacity-0 transition-opacity group-hover:opacity-100">
                  <button
                    title={profile.hasPin ? '清除 PIN' : '设置 PIN'}
                    aria-label={profile.hasPin ? '清除 PIN' : '设置 PIN'}
                    className="rounded p-1 text-muted-foreground hover:text-foreground"
                    onClick={() => void togglePin(profile)}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                  </button>
                  <button
                    title="改名"
                    aria-label="改名成员"
                    className="rounded p-1 text-muted-foreground hover:text-foreground"
                    onClick={() => { setRenaming(profile); setRenameInput(profile.name) }}
                  >
                    <UserRound className="h-3.5 w-3.5" />
                  </button>
                  {profile.id !== 'default' && (
                    <button
                      title="删除成员"
                      aria-label="删除成员"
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
                  <Plus className="h-3.5 w-3.5" /> 新建成员
                </button>
              ) : (
                <div className="flex items-center gap-1 px-1 py-1">
                  <input
                    autoFocus
                    value={newName}
                    maxLength={40}
                    placeholder="成员昵称"
                    onChange={event => setNewName(event.target.value)}
                    onKeyDown={event => { if (event.key === 'Enter') void createProfile(); if (event.key === 'Escape') setNewName(null) }}
                    className="min-w-0 flex-1 rounded-md border border-border bg-surface px-2 py-1 text-sm outline-none focus:ring-1 focus:ring-primary"
                  />
                  <Button size="sm" variant="ghost" onClick={() => setNewName(null)}>取消</Button>
                  <Button size="sm" onClick={() => void createProfile()}>添加</Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {renaming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={() => setRenaming(null)}>
          <div className="w-72 rounded-lg border border-border bg-background p-4 shadow-lg" onMouseDown={event => event.stopPropagation()}>
            <p className="mb-2 text-sm font-medium">重命名成员</p>
            <input
              autoFocus
              value={renameInput}
              maxLength={40}
              onChange={event => setRenameInput(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') void commitRename() }}
              className="w-full rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-primary"
              aria-label="成员昵称"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setRenaming(null)}>取消</Button>
              <Button size="sm" onClick={() => void commitRename()}>保存</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
