import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '@/lib/store'
import { api } from '@/lib/api'
import { X, FolderPlus, Trash2, Plus, FolderOpen, Globe, Clapperboard, Users, ScanFace, GitMerge, BarChart3, DatabaseBackup, Download, Upload, Loader2, FileWarning, ScanSearch, Cpu, Image, RefreshCw, Tv, Lock } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { FolderPicker } from './folder-picker'
import { RenameMergeConfirmDialog, findSameNameClusters } from './person-rename-merge'
import { useConfirm } from './ui/confirm'
import { formatFileSize } from '@/lib/utils'
import { toast } from './ui/toast'
import { getAuthStatus, setAccessPassword } from '@/lib/api'
import type { FaceClusterInfo, OrphanEntry, ConvertSettings, CacheRebuildProgress } from '@/lib/types'

// Encoder choice + quality for the background convert queue. Encoder probing
// runs server-side on first load; a refresh re-runs it (new hardware, driver
// update). Saving is host-only — LAN clients get the server's error on save.
function ConvertSection() {
  const [settings, setSettings] = useState<ConvertSettings | null>(null)
  const [encoder, setEncoder] = useState('auto')
  const [quality, setQuality] = useState(19)
  const [busy, setBusy] = useState<'loading' | 'probing' | 'saving' | null>('loading')

  const load = async (refresh = false) => {
    setBusy(refresh ? 'probing' : 'loading')
    try {
      const next = await api.getConvertSettings(refresh)
      setSettings(next)
      setEncoder(next.encoder)
      setQuality(next.quality)
    } catch (err) {
      toast(`Could not load convert settings: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => { void load() }, [])

  const save = async () => {
    setBusy('saving')
    try {
      const result = await api.updateConvertSettings({ encoder, quality })
      toast(`Convert settings saved — new jobs use ${result.encoder === 'libx264' ? 'software encoding' : result.encoder}`, 'success')
      await load()
    } catch (err) {
      toast(`Save failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const dirty = !!settings && (settings.encoder !== encoder || settings.quality !== quality)

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Cpu className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Transcoding</h3>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        Encoder and quality for the convert-to-web-copy queue. Auto probes the host for NVENC / QSV / AMF / Media Foundation and uses the first that works; explicit picks fall back to software when the hardware is unavailable.
      </p>
      {busy === 'loading' ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Probing encoders…</div>
      ) : settings ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={encoder}
              onChange={e => setEncoder(e.target.value)}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              {settings.encoders.map(option => (
                <option key={option.id} value={option.id} disabled={option.available === false}>
                  {option.label}{option.available === false ? ' — unavailable' : ''}
                </option>
              ))}
            </select>
            <button
              onClick={() => void load(true)}
              disabled={busy !== null}
              title="Re-probe available hardware encoders"
              className="flex items-center gap-1 rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground transition-smooth hover:border-primary hover:text-primary disabled:opacity-40"
            >
              <RefreshCw className={busy === 'probing' ? 'h-3 w-3 animate-spin' : 'h-3 w-3'} />
              Re-probe
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Quality
              <input
                type="range" min={14} max={32} step={1} value={quality}
                onChange={e => setQuality(Number(e.target.value))}
                className="w-40 accent-[var(--primary)]"
              />
              <span className="w-16 tabular-nums text-foreground">{quality} ({quality <= 18 ? 'high' : quality <= 23 ? 'balanced' : 'fast files'})</span>
            </label>
          </div>
          <div>
            <Button size="sm" disabled={!dirty || busy !== null} onClick={() => void save()}>Save</Button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Convert settings unavailable.</p>
      )}
    </section>
  )
}

// Derived-cache census + capacity limit for the transcode caches (LRU
// eviction) + one-click rebuild of missing thumbnails and shots.
const CACHE_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 5 * 1024 ** 3, label: '5 GB' },
  { value: 10 * 1024 ** 3, label: '10 GB' },
  { value: 20 * 1024 ** 3, label: '20 GB' },
  { value: 50 * 1024 ** 3, label: '50 GB' },
  { value: 100 * 1024 ** 3, label: '100 GB' },
  { value: 0, label: 'Unlimited' },
]

function CacheSection() {
  const [stats, setStats] = useState<Awaited<ReturnType<typeof api.getCacheStats>> | null>(null)
  const [progress, setProgress] = useState<CacheRebuildProgress | null>(null)
  const [starting, setStarting] = useState(false)
  const [evicting, setEvicting] = useState(false)

  useEffect(() => {
    let stopped = false
    const loadStats = () => api.getCacheStats().then(data => { if (!stopped) setStats(data) }).catch(() => {})
    void loadStats()
    const timer = setInterval(() => {
      api.getCacheRebuildProgress().then(data => {
        if (stopped) return
        setProgress(data)
        if (!data.running) loadStats()
      }).catch(() => {})
    }, 1500)
    return () => { stopped = true; clearInterval(timer) }
  }, [])

  const start = async () => {
    setStarting(true)
    try {
      await api.startCacheRebuild()
      toast('Cache rebuild started — missing thumbnails and shots regenerate in the background', 'success')
    } catch (err) {
      toast(`Rebuild failed to start: ${(err as Error).message}`, 'error')
    } finally {
      setStarting(false)
    }
  }

  const setLimit = async (limitBytes: number) => {
    try {
      await api.updateCacheLimit(limitBytes)
      setStats(prev => prev ? { ...prev, cacheLimitBytes: limitBytes } : prev)
      toast(limitBytes === 0
        ? 'Cache limit removed — nothing is evicted automatically'
        : 'Cache limit updated — the oldest transcode caches evict automatically beyond it', 'success')
    } catch (err) {
      toast(`Failed to update the limit: ${(err as Error).message}`, 'error')
    }
  }

  const evictNow = async () => {
    setEvicting(true)
    try {
      const result = await api.evictCaches()
      toast(result.freedBytes > 0
        ? `Freed ${formatFileSize(result.freedBytes)} from ${result.evicted.length} cache ${result.evicted.length === 1 ? 'entry' : 'entries'}`
        : 'Caches are already within the limit — nothing to clean', 'success')
      api.getCacheStats().then(setStats).catch(() => {})
    } catch (err) {
      toast(`Cache cleanup failed: ${(err as Error).message}`, 'error')
    } finally {
      setEvicting(false)
    }
  }

  const entries = stats ? Object.entries(stats.caches) : []
  const pct = progress && progress.total > 0 ? Math.round(progress.done / progress.total * 100) : 0
  const transcodeBytes = stats ? (stats.caches.hls?.bytes ?? 0) + (stats.caches.remuxed?.bytes ?? 0) : 0
  const overLimit = !!stats && stats.cacheLimitBytes > 0 && transcodeBytes > stats.cacheLimitBytes

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Image className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Derived caches</h3>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        Thumbnails, screenshots, remux twins, HLS streams and face crops regenerate automatically when missing. The database backup carries a manifest of what existed when it was taken.
      </p>
      {stats && (
        <div className="mb-3 grid grid-cols-2 gap-2 lg:grid-cols-5">
          {entries.map(([name, entry]) => (
            <div key={name} className="rounded-lg border border-border px-2.5 py-2">
              <p className="text-[11px] capitalize text-muted-foreground">{name}</p>
              <p className="text-xs font-medium tabular-nums text-foreground">{entry.files} · {formatFileSize(entry.bytes)}</p>
            </div>
          ))}
        </div>
      )}
      {stats && (
        <div className="mb-3 rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Transcode cache limit (HLS + remuxed, least-recently-used goes first)</span>
            <select
              value={String(stats.cacheLimitBytes)}
              onChange={e => void setLimit(Number(e.target.value))}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              {CACHE_LIMIT_OPTIONS.map(option => (
                <option key={option.value} value={String(option.value)}>{option.label}</option>
              ))}
            </select>
            <Button variant="outline" size="sm" disabled={evicting} onClick={() => void evictNow()}>
              {evicting ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
              Clean now
            </Button>
          </div>
          <p className={`mt-1.5 text-[11px] tabular-nums ${overLimit ? 'text-destructive' : 'text-muted-foreground'}`}>
            Transcode caches currently use {formatFileSize(transcodeBytes)}
            {stats.cacheLimitBytes > 0
              ? ` of ${formatFileSize(stats.cacheLimitBytes)}`
              : ' (no limit)'}
            {overLimit ? ' — over the limit, the oldest entries go on the next playback or cleanup pass' : ''}
          </p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" disabled={!!progress?.running || starting} onClick={() => void start()}>
          <RefreshCw className="mr-1 h-3.5 w-3.5" />
          Rebuild missing thumbnails &amp; shots
        </Button>
        {progress?.running && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {progress.done}/{progress.total} videos ({pct}%){progress.failed > 0 ? ` · ${progress.failed} failed` : ''}
          </span>
        )}
        {progress && !progress.running && progress.finishedAt ? (
          <span className="text-xs text-muted-foreground">Last rebuild finished</span>
        ) : null}
      </div>
    </section>
  )
}

// LAN DLNA sharing: one switch that gates the SSDP heartbeat and the whole
// DLNA HTTP surface, taking effect immediately. The watch-state caveat is
// stated here because the DLNA protocol gives no playback feedback.
function DlnaSection() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.getDlnaSettings().then(data => setEnabled(data.enabled)).catch(() => {})
  }, [])

  const toggle = async () => {
    if (enabled === null || busy) return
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
      </div>
    </section>
  )
}

// Access password: one shared secret gating every LAN browser behind a
// sign-in page. The host machine is always trusted, and changing the password
// is a local-control route — LAN devices only get the server's 403. A set
// password also pins DLNA sharing off: the protocol cannot authenticate.
function AccessSection() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const { confirm: confirmDialog, dialog } = useConfirm()

  useEffect(() => {
    getAuthStatus().then(data => setEnabled(data.enabled)).catch(() => setEnabled(null))
  }, [])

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
              className="h-8 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
            />
            <input
              type="password"
              value={confirm}
              onChange={e => setConfirm(e.target.value)}
              placeholder="Repeat password"
              autoComplete="new-password"
              className="h-8 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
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
      {dialog}
    </section>
  )
}

function OrphanDataSection() {
  const { confirm, dialog } = useConfirm()
  const [scanning, setScanning] = useState(false)
  const [entries, setEntries] = useState<OrphanEntry[] | null>(null)
  const [cleaning, setCleaning] = useState<string | null>(null)

  const scan = async () => {
    setScanning(true)
    try {
      const { entries } = await api.getOrphans()
      setEntries(entries)
      if (entries.length === 0) toast('No orphaned data found — the library is clean', 'success')
    } catch (err) {
      toast(`Scan failed: ${(err as Error).message}`, 'error')
    } finally {
      setScanning(false)
    }
  }

  const clean = async (ids: string[], label: string) => {
    const ok = await confirm(`Permanently clean ${label} from the library?\nTheir metadata (tags, ratings, watch progress, faces) and cached images will be removed. This cannot be undone.`)
    if (!ok) return
    setCleaning(ids.join(','))
    try {
      await api.cleanupOrphans(ids)
      setEntries(e => (e ? e.filter(entry => !ids.includes(entry.id)) : e))
      toast(`Cleaned ${ids.length} orphaned entr${ids.length === 1 ? 'y' : 'ies'}`, 'success')
    } catch (err) {
      toast(`Cleanup failed: ${(err as Error).message}`, 'error')
    } finally {
      setCleaning(null)
    }
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-2">
        <FileWarning className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Orphaned Data</h3>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground mb-3">
        Lists records (tags, ratings, watch progress, face data) and cached images whose video file no longer exists on disk — leftovers from files deleted or moved outside the app. Cleaning them is permanent; live videos and recycle-bin records are never touched.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={scanning || cleaning !== null} onClick={() => void scan()}>
          {scanning ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="mr-1 h-3.5 w-3.5" />}
          Scan for orphaned data
        </Button>
        {entries && entries.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={cleaning !== null}
            onClick={() => clean(entries.map(entry => entry.id), `all ${entries.length} orphaned entries`)}
          >
            {cleaning === entries.map(entry => entry.id).join(',') ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
            Clean all {entries.length}
          </Button>
        )}
        {entries && entries.length === 0 && <span className="text-xs text-muted-foreground">Nothing to clean.</span>}
      </div>
      {entries && entries.length > 0 && (
        <div className="mt-3 space-y-1.5 max-h-64 overflow-y-auto scrollbar-thin">
          {entries.map(entry => (
            <div key={entry.id} className="flex items-center gap-3 rounded-lg border border-border bg-surface px-2.5 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-foreground" title={entry.name}>{entry.name}</p>
                <p className="truncate text-[11px] text-muted-foreground" title={entry.path ?? entry.id}>
                  {entry.path ?? entry.id}
                  {entry.size !== null && entry.size > 0 ? ` · ${formatFileSize(entry.size)}` : ''}
                  <span className="ml-2 rounded bg-surface-hover px-1 text-[10px] uppercase">{entry.kinds.join('/')}</span>
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive shrink-0"
                disabled={cleaning !== null}
                title="Clean this orphaned entry"
                onClick={() => clean([entry.id], `"${entry.name}"`)}
              >
                {cleaning === entry.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              </Button>
            </div>
          ))}
        </div>
      )}
      {dialog}
    </section>
  )
}

// Grouped navigation for the settings panel: the left rail (hidden on small
// screens) tracks the scrolled section and click-scrolls to one. Groups are
// purely presentational — ids stay flat for the observer.
const SETTINGS_NAV: Array<{ group: string; items: Array<{ id: string; label: string }> }> = [
  {
    group: 'Overview',
    items: [{ id: 'stats', label: 'Library Stats' }],
  },
  {
    group: 'Data & Storage',
    items: [
      { id: 'backup', label: 'Backup & Restore' },
      { id: 'caches', label: 'Derived Caches' },
      { id: 'dlna', label: 'LAN Sharing (DLNA)' },
      { id: 'access', label: 'Access Password' },
      { id: 'transcoding', label: 'Transcoding' },
      { id: 'orphans', label: 'Orphaned Data' },
    ],
  },
  {
    group: 'Library',
    items: [
      { id: 'folders', label: 'Video Folders' },
      { id: 'faces', label: 'Face People' },
      { id: 'countries', label: 'Countries' },
      { id: 'scenes', label: 'Scenes' },
      { id: 'persons', label: 'Persons' },
    ],
  },
]

const SETTINGS_SECTION_IDS = SETTINGS_NAV.flatMap(group => group.items.map(item => `settings-${item.id}`))

function SettingsNav({ active, onJump }: { active: string; onJump: (id: string) => void }) {
  return (
    <nav className="hidden w-48 shrink-0 overflow-y-auto scrollbar-thin border-r border-border p-3 md:block">
      {SETTINGS_NAV.map(group => (
        <div key={group.group} className="mb-3">
          <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/70">{group.group}</p>
          {group.items.map(item => (
            <button
              key={item.id}
              onClick={() => onJump(item.id)}
              className={cn(
                'block w-full truncate rounded-md px-2 py-1.5 text-left text-xs transition-smooth',
                active === item.id ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      ))}
    </nav>
  )
}

export function SettingsPanel() {
  const {
    scanPaths, addScanPath, removeScanPath,
    countries, updateCountries,
    scenes, updateScenes,
    persons, updatePersons,
    faceClusters, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
  } = useApp()
  const contentRef = useRef<HTMLDivElement>(null)
  const [activeSection, setActiveSection] = useState('stats')

  // Track which section is near the top of the scroll container so the rail
  // follows manual scrolling too, not just clicks.
  useEffect(() => {
    const rootEl = contentRef.current
    if (!rootEl) return
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) setActiveSection(entry.target.id.replace('settings-', ''))
      }
    }, { root: rootEl, rootMargin: '-8% 0px -85% 0px' })
    for (const id of SETTINGS_SECTION_IDS) {
      const el = document.getElementById(id)
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
  }, [])

  const jumpToSection = (id: string) => {
    setActiveSection(id)
    document.getElementById(`settings-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <div className="flex min-h-0 flex-1">
      <SettingsNav active={activeSection} onJump={jumpToSection} />
      <div ref={contentRef} className="min-w-0 flex-1 overflow-y-auto scrollbar-thin p-6 space-y-8">
          <NavSection id="stats"><StatsSection /></NavSection>
          <NavSection id="backup"><BackupSection /></NavSection>
          <NavSection id="caches"><CacheSection /></NavSection>
          <NavSection id="dlna"><DlnaSection /></NavSection>
          <NavSection id="access"><AccessSection /></NavSection>
          <NavSection id="transcoding"><ConvertSection /></NavSection>
          <NavSection id="orphans"><OrphanDataSection /></NavSection>
          <NavSection id="folders">
            <ScanPathsSection
              scanPaths={scanPaths}
              onAdd={addScanPath}
              onRemove={removeScanPath}
            />
          </NavSection>
          <NavSection id="faces">
            <FaceManagementSection
              clusters={faceClusters}
              onRename={renameFaceCluster}
              onDelete={deleteFaceCluster}
              onMerge={mergeFaceClusters}
            />
          </NavSection>
          <NavSection id="countries">
            <ListManagementSection
              icon={<Globe className="h-5 w-5 text-primary" />}
              title="Countries"
              description="Manage country classification options for videos."
              items={countries}
              onUpdate={updateCountries}
            />
          </NavSection>
          <NavSection id="scenes">
            <ListManagementSection
              icon={<Clapperboard className="h-5 w-5 text-primary" />}
              title="Scenes"
              description="Manage scene/category classification options for videos."
              items={scenes}
              onUpdate={updateScenes}
            />
          </NavSection>
          <NavSection id="persons">
            <ListManagementSection
              icon={<Users className="h-5 w-5 text-primary" />}
              title="Persons"
              description="Manage person/character classification options for videos."
              items={persons}
              onUpdate={updatePersons}
            />
          </NavSection>
      </div>
    </div>
  )
}

// Anchor wrapper for one settings section: carries the id the nav scrolls to.
function NavSection({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <div id={`settings-${id}`} className="scroll-mt-4">
      {children}
    </div>
  )
}

function StatsSection() {
  const { videos } = useApp()
  const stats = useMemo(() => {
    let totalDuration = 0
    let unknownDuration = 0
    let totalSize = 0
    let watched = 0
    let inProgress = 0
    const ratings: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
    for (const video of videos) {
      totalSize += video.size
      if (video.meta.duration && video.meta.duration > 0) totalDuration += video.meta.duration
      else unknownDuration++
      const watch = video.watch
      if (watch?.watched) watched++
      else if (watch && watch.position > 0) inProgress++
      ratings[video.meta.rating] = (ratings[video.meta.rating] || 0) + 1
    }
    const hours = Math.floor(totalDuration / 3600)
    const minutes = Math.round((totalDuration % 3600) / 60)
    return {
      total: videos.length,
      durationText: `${hours} h ${minutes} min`,
      unknownDuration,
      totalSize,
      watched,
      watchedPct: videos.length ? Math.round((watched / videos.length) * 100) : 0,
      inProgress,
      ratings,
    }
  }, [videos])

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <BarChart3 className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Library Overview</h3>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Total videos" value={String(stats.total)} />
        <StatTile
          label="Total duration"
          value={stats.durationText}
          sub={stats.unknownDuration > 0 ? `${stats.unknownDuration} video(s) without a probed duration` : undefined}
        />
        <StatTile label="Total size" value={formatFileSize(stats.totalSize)} />
        <StatTile
          label="Watched"
          value={String(stats.watched)}
          sub={`${stats.watchedPct}% · ${stats.inProgress} in progress`}
        />
      </div>
      <div className="mt-3 rounded-lg border border-border p-3">
        <p className="mb-2 text-xs text-muted-foreground">Rating distribution</p>
        <div className="space-y-1.5">
          {[5, 4, 3, 2, 1, 0].map(rating => {
            const count = stats.ratings[rating] || 0
            const pct = stats.total ? Math.round((count / stats.total) * 100) : 0
            return (
              <div key={rating} className="flex items-center gap-2 text-xs">
                <span className="w-14 shrink-0 text-muted-foreground">
                  {rating === 0 ? 'Unrated' : '★'.repeat(rating)}
                </span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface">
                  <div
                    className="h-full rounded-full bg-primary/70 transition-smooth"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="w-14 shrink-0 text-right text-muted-foreground">
                  {count} · {pct}%
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}

function StatTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold text-foreground">{value}</p>
      {sub && <p className="mt-0.5 text-[10px] text-muted-foreground">{sub}</p>}
    </div>
  )
}

function BackupSection() {
  const { refreshVideos, refreshTags, refreshCountries, refreshScenes, refreshPersons, refreshFaces } = useApp()
  const { confirm, dialog } = useConfirm()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'export' | 'import' | null>(null)

  const handleExport = async () => {
    setBusy('export')
    try {
      const result = await api.exportAppData()
      toast(`Exported ${result.filename} (${formatFileSize(result.size)}) with tags, ratings, face clusters, watch history and scan paths`, 'success')
    } catch (err) {
      toast(`Export failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleImportFile = async (file: File) => {
    const ok = await confirm(`Replace all current data with "${file.name}"?\nThe import replaces tags, ratings, face clusters, watch history and scan paths; the current data is backed up into data/ first.`)
    if (!ok) return
    setBusy('import')
    try {
      const result = await api.importAppData(file)
      await Promise.all([refreshVideos(), refreshTags(), refreshCountries(), refreshScenes(), refreshPersons(), refreshFaces()])
      const counts = result.counts
      toast(`Imported ${counts.tags} tags · ${counts.videos} video metadata entries · ${counts.faces} faces · ${counts.watchRecords} watch records${result.backup ? ` (previous data backed up as ${result.backup})` : ''}`, 'success')
    } catch (err) {
      toast(`Import failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-2">
        <DatabaseBackup className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Backup & Restore</h3>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground mb-3">
        Exports a JSON file with all data (tags, ratings, face clusters, watch history, scan paths). Importing replaces the current data with the chosen file; a backup is written into data/ first and the last 5 are kept. Thumbnail, screenshot and face image caches are unaffected.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={handleExport}>
          {busy === 'export' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1 h-3.5 w-3.5" />}
          Export app-data.json
        </Button>
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => fileInputRef.current?.click()}>
          {busy === 'import' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Upload className="mr-1 h-3.5 w-3.5" />}
          Import backup
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void handleImportFile(file)
          }}
        />
      </div>
      {dialog}
    </section>
  )
}

function ScanPathsSection({
  scanPaths,
  onAdd,
  onRemove,
}: {
  scanPaths: string[]
  onAdd: (path: string) => Promise<void>
  onRemove: (path: string) => Promise<void>
}) {
  const [newPath, setNewPath] = useState('')
  const [isAdding, setIsAdding] = useState(false)
  const [picking, setPicking] = useState(false)

  const handleAdd = async () => {
    if (!newPath.trim()) return
    setIsAdding(true)
    try {
      await onAdd(newPath.trim())
      setNewPath('')
      toast('Folder added and scanned', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to add folder', 'error')
    }
    setIsAdding(false)
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <FolderOpen className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Video Folders</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        Add folders containing video files. All subdirectories will be scanned.
      </p>

      {/* Add new path */}
      <div className="flex gap-2 mb-4">
        <input
          type="text"
          placeholder="Enter folder path, e.g. D:\Videos"
          value={newPath}
          onChange={e => setNewPath(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleAdd()}
          className="flex-1 h-9 rounded-lg border border-border bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary transition-smooth"
        />
        <Button onClick={() => setPicking(true)} disabled={isAdding} variant="outline" size="sm" title="Browse for a folder">
          <FolderOpen className="h-4 w-4 mr-1" />
          Browse…
        </Button>
        <Button onClick={handleAdd} disabled={isAdding || !newPath.trim()} size="sm">
          <FolderPlus className="h-4 w-4 mr-1" />
          Add
        </Button>
      </div>
      <FolderPicker
        open={picking}
        title="Choose a video folder"
        onClose={() => setPicking(false)}
        onPick={folder => { setNewPath(folder); setPicking(false) }}
      />

      {/* Path list */}
      <div className="space-y-2">
        {scanPaths.map(p => (
          <div key={p} className="flex items-center justify-between rounded-lg border border-border bg-surface px-4 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" />
              <span className="text-sm text-foreground truncate">{p}</span>
            </div>
            <button
              onClick={() => { onRemove(p); toast('Folder removed', 'info') }}
              className="ml-2 rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        {scanPaths.length === 0 && (
          <div className="rounded-lg border border-dashed border-border px-6 py-8 text-center">
            <FolderOpen className="h-8 w-8 text-muted-foreground/30 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">No folders added yet</p>
            <p className="text-xs text-muted-foreground mt-1">Add a folder to start scanning for videos</p>
          </div>
        )}
      </div>
    </section>
  )
}


function FaceManagementSection({
  clusters,
  onRename,
  onDelete,
  onMerge,
}: {
  clusters: FaceClusterInfo[]
  onRename: (id: string, name: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onMerge: (sourceId: string, targetId: string) => Promise<void>
}) {
  const [editId, setEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [mergeId, setMergeId] = useState<string | null>(null)
  const [mergeTarget, setMergeTarget] = useState('')
  const [renameConflict, setRenameConflict] = useState<{ source: FaceClusterInfo; name: string; targets: FaceClusterInfo[] } | null>(null)

  const handleRename = async (id: string) => {
    const name = editName.trim()
    if (!name) return
    const duplicates = findSameNameClusters(clusters, id, name)
    if (duplicates.length > 0) {
      const source = clusters.find(c => c.id === id)
      if (!source) return
      setRenameConflict({ source, name, targets: duplicates })
      return
    }
    try {
      await onRename(id, name)
      setEditId(null)
      toast('Person renamed', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to rename', 'error')
    }
  }

  const handleDelete = async (id: string) => {
    try {
      await onDelete(id)
      setConfirmDeleteId(null)
      toast('Person removed', 'info')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to delete', 'error')
    }
  }

  const handleMerge = async () => {
    if (!mergeId || !mergeTarget) return
    try {
      await onMerge(mergeId, mergeTarget)
      setMergeId(null)
      setMergeTarget('')
      toast('People merged', 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to merge', 'error')
    }
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <ScanFace className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">People (Face Recognition)</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        People are detected automatically from video frames. Rename, merge or remove groups here.
      </p>

      <div className="space-y-2">
        {clusters.map(c => (
          <div key={c.id} className="rounded-lg border border-border bg-surface p-3">
            {editId === c.id ? (
              <div className="space-y-3 animate-fade-in">
                <input
                  type="text"
                  value={editName}
                  onChange={e => setEditName(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && handleRename(c.id)}
                  autoFocus
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary transition-smooth"
                />
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => handleRename(c.id)}>Save</Button>
                  <Button variant="ghost" size="sm" onClick={() => setEditId(null)}>Cancel</Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <img src={c.repFaceUrl} alt={c.name} className="h-9 w-9 rounded-full border border-border object-cover" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{c.name}</p>
                      <p className="text-xs text-muted-foreground">{c.videoIds.length} video{c.videoIds.length !== 1 ? 's' : ''} · {c.faceCount} face{c.faceCount !== 1 ? 's' : ''}</p>
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button
                      onClick={() => { setEditId(c.id); setEditName(c.name); setConfirmDeleteId(null); setMergeId(null) }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => { setMergeId(mergeId === c.id ? null : c.id); setMergeTarget(''); setConfirmDeleteId(null) }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
                    >
                      Merge
                    </button>
                    <button
                      onClick={() => { setConfirmDeleteId(confirmDeleteId === c.id ? null : c.id); setMergeId(null) }}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
                    >
                      {confirmDeleteId === c.id ? 'Confirm?' : 'Delete'}
                    </button>
                  </div>
                </div>
                {confirmDeleteId === c.id && (
                  <div className="mt-2 flex items-center justify-between rounded-md bg-destructive/10 px-3 py-2 animate-fade-in">
                    <p className="text-xs text-foreground">Delete “{c.name}” and its face data?</p>
                    <Button variant="destructive" size="sm" onClick={() => handleDelete(c.id)}>Delete</Button>
                  </div>
                )}
                {mergeId === c.id && (
                  <div className="mt-2 flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2 animate-fade-in">
                    <select
                      value={mergeTarget}
                      onChange={e => setMergeTarget(e.target.value)}
                      className="h-8 flex-1 rounded-md border border-border bg-surface px-2 text-sm text-foreground focus:border-primary focus:outline-none"
                    >
                      <option value="">Select person to merge into…</option>
                      {clusters.filter(o => o.id !== c.id).map(o => (
                        <option key={o.id} value={o.id}>{o.name}</option>
                      ))}
                    </select>
                    <Button size="sm" disabled={!mergeTarget} onClick={handleMerge}>
                      <GitMerge className="h-3.5 w-3.5 mr-1" />
                      Merge
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        ))}
        {clusters.length === 0 && (
          <div className="rounded-lg border border-dashed border-border px-6 py-6 text-center">
            <ScanFace className="h-8 w-8 text-muted-foreground/30 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">No people detected yet</p>
            <p className="text-xs text-muted-foreground mt-1">They appear automatically as videos are scanned</p>
          </div>
        )}
      </div>
      {renameConflict && (
        <RenameMergeConfirmDialog
          source={renameConflict.source}
          targets={renameConflict.targets}
          newName={renameConflict.name}
          onClose={() => setRenameConflict(null)}
          onRenameOnly={async () => {
            await onRename(renameConflict.source.id, renameConflict.name)
            setRenameConflict(null)
            setEditId(null)
            toast('Person renamed', 'success')
          }}
          onMerge={async target => {
            await onMerge(renameConflict.source.id, target.id)
            setRenameConflict(null)
            setEditId(null)
            toast('People merged', 'success')
          }}
        />
      )}
    </section>
  )
}

function ListManagementSection({
  icon,
  title,
  description,
  items,
  onUpdate,
}: {
  icon: React.ReactNode
  title: string
  description: string
  items: string[]
  onUpdate: (list: string[]) => Promise<void>
}) {
  const [newItem, setNewItem] = useState('')

  const handleAdd = async () => {
    const val = newItem.trim()
    if (!val || items.includes(val)) return
    await onUpdate([...items, val])
    setNewItem('')
    toast(`${title} item added`, 'success')
  }

  const handleRemove = async (item: string) => {
    await onUpdate(items.filter(i => i !== item))
    toast(`${title} item removed`, 'info')
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        {icon}
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">{description}</p>

      {/* Add new */}
      <div className="flex gap-2 mb-4">
        <input
          type="text"
          placeholder={`Add new ${title.toLowerCase()} item`}
          value={newItem}
          onChange={e => setNewItem(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleAdd()}
          className="flex-1 h-9 rounded-lg border border-border bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary transition-smooth"
        />
        <Button onClick={handleAdd} disabled={!newItem.trim()} size="sm">
          <Plus className="h-4 w-4 mr-1" />
          Add
        </Button>
      </div>

      {/* List */}
      <div className="flex flex-wrap gap-2">
        {items.map(item => (
          <div
            key={item}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-sm text-foreground"
          >
            <span>{item}</span>
            <button
              onClick={() => handleRemove(item)}
              className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        {items.length === 0 && (
          <p className="text-xs text-muted-foreground">No items yet. Add some above.</p>
        )}
      </div>
    </section>
  )
}
