import { useEffect, useState } from 'react'
import { api, isLocalClient } from '@/lib/api'
import { usePoll } from '@/lib/use-poll'
import { Trash2, Image, RefreshCw, Loader2, DatabaseBackup, Undo2, FolderOpen, HardDriveDownload, ShieldCheck, Lock } from 'lucide-react'
import { Button } from '../ui/button'
import { FolderPicker } from '../folder-picker'
import { formatFileSize } from '@/lib/utils'
import { toast } from '../ui/toast'
import { useConfirm } from '../ui/confirm'
import { cn } from '@/lib/utils'
import type { BackupDrillResult, CacheRebuildProgress, DatabaseBackupEntry, DatabaseRestoreResult, EncryptedBackupEntry } from '@/lib/types'

// Derived-cache census + per-tier capacity limits (LRU eviction) + one-click
// rebuild of missing thumbnails and shots. Thumbnails are census-only: they
// are never evicted (tiny to keep, an ffmpeg pass each to rebuild).
const CACHE_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 5 * 1024 ** 3, label: '5 GB' },
  { value: 10 * 1024 ** 3, label: '10 GB' },
  { value: 20 * 1024 ** 3, label: '20 GB' },
  { value: 50 * 1024 ** 3, label: '50 GB' },
  { value: 100 * 1024 ** 3, label: '100 GB' },
  { value: 0, label: 'Unlimited' },
]

const SHOTS_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1 * 1024 ** 3, label: '1 GB' },
  { value: 2 * 1024 ** 3, label: '2 GB' },
  { value: 4 * 1024 ** 3, label: '4 GB' },
  { value: 10 * 1024 ** 3, label: '10 GB' },
  { value: 0, label: 'Unlimited' },
]

// A limit set outside these lists (API, older default) must still show up.
function withCurrentOption(options: Array<{ value: number; label: string }>, current: number) {
  if (options.some(option => option.value === current)) return options
  const regular = options.filter(option => option.value !== 0)
  const unlimited = options.find(option => option.value === 0)!
  return [...regular, { value: current, label: `${formatFileSize(current)} (current)` }, unlimited]
}

export function CacheSection() {
  const [stats, setStats] = useState<Awaited<ReturnType<typeof api.getCacheStats>> | null>(null)
  const [progress, setProgress] = useState<CacheRebuildProgress | null>(null)
  const [starting, setStarting] = useState(false)
  const [evicting, setEvicting] = useState(false)
  const [cleaningLegacy, setCleaningLegacy] = useState(false)
  const { confirm, dialog } = useConfirm()

  const loadStats = () => api.getCacheStats().then(data => setStats(data)).catch(() => {})
  const pollProgress = () => api.getCacheRebuildProgress().then(data => {
    setProgress(data)
    // A rebuild finishing changes the census, so it is re-read once the
    // progress stops reporting work.
    if (!data.running) loadStats()
  }).catch(() => {})
  usePoll(pollProgress, 1500)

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

  const setLimits = async (limits: { limitBytes?: number; shotsLimitBytes?: number }) => {
    try {
      const next = await api.updateCacheLimit(limits)
      setStats(prev => prev ? { ...prev, cacheLimitBytes: next.limitBytes, shotsCacheLimitBytes: next.shotsLimitBytes } : prev)
      const tier = limits.limitBytes !== undefined ? 'Transcode cache' : 'Screenshot cache'
      const value = limits.limitBytes !== undefined ? next.limitBytes : next.shotsLimitBytes
      toast(value === 0
        ? `${tier} limit removed — nothing is evicted automatically`
        : `${tier} limit updated — its least-recently-used entries evict automatically beyond it`, 'success')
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
  // Each quota governs its own tier only; face crops and thumbnails stay out
  // (they have no cheap re-derivation path / are tiny to keep).
  const transcodeBytes = stats
    ? (stats.caches.hls?.bytes ?? 0) + (stats.caches.remuxed?.bytes ?? 0)
    : 0
  const shotsBytes = stats ? (stats.caches.shots?.bytes ?? 0) : 0
  const overTranscode = !!stats && stats.cacheLimitBytes > 0 && transcodeBytes > stats.cacheLimitBytes
  const overShots = !!stats && stats.shotsCacheLimitBytes > 0 && shotsBytes > stats.shotsCacheLimitBytes
  // Bytes a "clean now" pass could free right away: only the two capped tiers
  // participate, and 0 means that tier is unlimited.
  const cleanableBytes = stats
    ? (stats.cacheLimitBytes > 0 ? Math.max(0, transcodeBytes - stats.cacheLimitBytes) : 0)
      + (stats.shotsCacheLimitBytes > 0 ? Math.max(0, shotsBytes - stats.shotsCacheLimitBytes) : 0)
    : 0

  const cleanLegacy = async () => {
    const ok = await confirm('Delete the pre-SQLite JSON data files? The database and its backups are untouched, but these are the last copy of the old format.')
    if (!ok) return
    setCleaningLegacy(true)
    try {
      const result = await api.cleanupLegacyFiles()
      toast(result.removed.length > 0
        ? `Removed ${result.removed.length} legacy file${result.removed.length === 1 ? '' : 's'}, freeing ${formatFileSize(result.freedBytes)}`
        : 'No legacy files were left to remove', 'success')
      loadStats()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Removing legacy files failed', 'error')
    } finally {
      setCleaningLegacy(false)
    }
  }

  return (
    <section>
      {dialog}
      <div className="mb-4 flex items-center gap-2">
        <Image className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Derived caches</h3>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        Thumbnails, screenshots, remux twins, HLS streams and face crops regenerate automatically when missing. The database backup carries a manifest of what existed when it was taken.
      </p>
      {stats && (
        <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground">
          <span>Database <strong className="font-medium tabular-nums text-foreground">{formatFileSize(stats.databaseBytes)}</strong></span>
          <span>Derived caches <strong className="font-medium tabular-nums text-foreground">{formatFileSize(stats.derivedBytes)}</strong></span>
          {stats.disk && (
            <span>
              Data disk free <strong className="font-medium tabular-nums text-foreground">{formatFileSize(stats.disk.freeBytes)}</strong>
              {' '}of {formatFileSize(stats.disk.totalBytes)}
            </span>
          )}
          {cleanableBytes > 0 && (
            <span className="text-destructive">Cleanable now: {formatFileSize(cleanableBytes)}</span>
          )}
        </div>
      )}
      {stats && stats.legacy.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground">
          <span>
            Legacy JSON files (pre-SQLite):{' '}
            <strong className="font-medium tabular-nums text-foreground">
              {formatFileSize(stats.legacy.reduce((sum, entry) => sum + entry.bytes, 0))}
            </strong>{' '}
            in {stats.legacy.length} file{stats.legacy.length === 1 ? '' : 's'}
            {!isLocalClient && ' — removal is available on the host machine'}
          </span>
          {isLocalClient && (
            <Button variant="outline" size="sm" disabled={cleaningLegacy} onClick={() => void cleanLegacy()}>
              {cleaningLegacy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
              Remove
            </Button>
          )}
        </div>
      )}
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
      {isLocalClient && stats && (
        <div className="mb-3 rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Transcode cache limit (HLS runs + remuxed twins — least-recently-used goes first)</span>
            <select
              value={String(stats.cacheLimitBytes)}
              onChange={e => void setLimits({ limitBytes: Number(e.target.value) })}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
            >
              {withCurrentOption(CACHE_LIMIT_OPTIONS, stats.cacheLimitBytes).map(option => (
                <option key={option.value} value={String(option.value)}>{option.label}</option>
              ))}
            </select>
          </div>
          <p className={`mt-1.5 text-[11px] tabular-nums ${overTranscode ? 'text-destructive' : 'text-muted-foreground'}`}>
            HLS + remuxed currently use {formatFileSize(transcodeBytes)}
            {stats.cacheLimitBytes > 0
              ? ` of ${formatFileSize(stats.cacheLimitBytes)}`
              : ' (no limit)'}
            {overTranscode ? ' — over the limit, the oldest entries go on the next playback or cleanup pass' : ''}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Screenshot cache limit (chapter shots only — thumbnails are never evicted)</span>
            <select
              value={String(stats.shotsCacheLimitBytes)}
              onChange={e => void setLimits({ shotsLimitBytes: Number(e.target.value) })}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
            >
              {withCurrentOption(SHOTS_LIMIT_OPTIONS, stats.shotsCacheLimitBytes).map(option => (
                <option key={option.value} value={String(option.value)}>{option.label}</option>
              ))}
            </select>
          </div>
          <p className={`mt-1.5 text-[11px] tabular-nums ${overShots ? 'text-destructive' : 'text-muted-foreground'}`}>
            Screenshots currently use {formatFileSize(shotsBytes)}
            {stats.shotsCacheLimitBytes > 0
              ? ` of ${formatFileSize(stats.shotsCacheLimitBytes)}`
              : ' (no limit)'}
            {overShots ? ' — over the limit, the least-recently-browsed shots regenerate on demand when evicted' : ''}
          </p>
          <div className="mt-3">
            <Button variant="outline" size="sm" disabled={evicting} onClick={() => void evictNow()}>
              {evicting ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
              Clean now
            </Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {isLocalClient && (
          <Button variant="outline" size="sm" disabled={!!progress?.running || starting} onClick={() => void start()}>
            <RefreshCw className="mr-1 h-3.5 w-3.5" />
            Rebuild missing thumbnails &amp; shots
          </Button>
        )}
        {progress?.running && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {progress.done}/{progress.total} videos ({pct}%){progress.failed > 0 ? ` · ${progress.failed} failed` : ''}
          </span>
        )}
        {progress && !progress.running && progress.interrupted && (
          <span className="text-xs text-muted-foreground">
            Last rebuild was interrupted by a server restart at {progress.done}/{progress.total} — press the button to continue
          </span>
        )}
        {progress && !progress.running && !progress.interrupted && progress.finishedAt ? (
          <span className="text-xs text-muted-foreground">Last rebuild finished</span>
        ) : null}
      </div>
      {/* Backup list/restore is host-only on the server: a LAN client would
          only get a 403 for both, so the whole panel stays host-side. */}
      {isLocalClient && <DatabaseBackupsPanel />}
    </section>
  )
}

// The disaster-recovery surface: automatic daily database backups with their
// cache manifests, one-click restore against the live server, and the
// "which caches went missing since the backup" diff that decides whether the
// rebuild button is worth pressing afterwards.
function DatabaseBackupsPanel() {
  const { confirm, dialog } = useConfirm()
  const [backups, setBackups] = useState<DatabaseBackupEntry[] | null>(null)
  const [encryptedBackups, setEncryptedBackups] = useState<EncryptedBackupEntry[]>([])
  const [backupDir, setBackupDir] = useState<string | null>(null)
  const [result, setResult] = useState<DatabaseRestoreResult | null>(null)
  const [restoring, setRestoring] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [pickingDir, setPickingDir] = useState(false)
  const [dirBusy, setDirBusy] = useState(false)
  const [drilling, setDrilling] = useState(false)
  const [drill, setDrill] = useState<BackupDrillResult | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [showEncrypt, setShowEncrypt] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [passphraseConfirm, setPassphraseConfirm] = useState('')
  const [encryptBusy, setEncryptBusy] = useState(false)
  const [encryptedTarget, setEncryptedTarget] = useState<EncryptedBackupEntry | null>(null)
  const [encryptedPassphrase, setEncryptedPassphrase] = useState('')
  const [encryptedRestoreBusy, setEncryptedRestoreBusy] = useState(false)

  const load = () => {
    setLoading(true)
    api.getDbBackups()
      .then(data => {
        setBackups(data.backups)
        setEncryptedBackups(data.encryptedBackups ?? [])
        setBackupDir(data.backupDir)
      })
      .catch(err => toast(`Could not load backups: ${(err as Error).message}`, 'error'))
      .finally(() => setLoading(false))
  }
  useEffect(load, [])

  const backUpNow = async () => {
    setBackupBusy(true)
    try {
      const created = await api.createDbBackup()
      toast(`Snapshot written: ${created.name}`, 'success')
      load()
    } catch (err) {
      toast(`Backup failed: ${(err as Error).message}`, 'error')
    } finally {
      setBackupBusy(false)
    }
  }

  // Snapshots written next to the library's own data/ die with that disk.
  // Pointing the writer at another drive (or a UNC share) is what makes them
  // real disaster-recovery copies.
  const changeBackupDir = async (dir: string | null) => {
    setDirBusy(true)
    try {
      const { backupDir: effective } = await api.setDbBackupDir(dir)
      setBackupDir(effective)
      toast(dir === null
        ? 'Backups are written to the default data/ location again'
        : `Backups are now written to ${effective}`, 'success')
      load()
    } catch (err) {
      toast(`Could not change the backup directory: ${(err as Error).message}`, 'error')
    } finally {
      setDirBusy(false)
    }
  }

  const restore = async (backup: DatabaseBackupEntry) => {
    const ok = await confirm(
      `Restore the database from "${backup.name}"?\nThe current library state is backed up first (so this can be undone by restoring again), and the server reloads immediately. Open clients refresh on their next poll.`
    )
    if (!ok) return
    setRestoring(backup.name)
    try {
      setResult(await api.restoreDbBackup(backup.name))
      toast(`Database restored from ${backup.name}`, 'success')
      load()
    } catch (err) {
      toast(`Restore failed: ${(err as Error).message}`, 'error')
    } finally {
      setRestoring(null)
    }
  }

  // The drill is read-only: opening the snapshot and running quick_check is
  // exactly what a real restore does first, so a pass here is meaningful.
  const verifyLatest = async () => {
    setDrilling(true)
    try {
      const data = await api.drillDbBackup({})
      setDrill(data)
      toast(`Backup verified: quick_check ${data.quickCheck}`, 'success')
    } catch (err) {
      toast(`Verification failed: ${(err as Error).message}`, 'error')
    } finally {
      setDrilling(false)
    }
  }

  const createEncrypted = async () => {
    if (passphrase.length < 8) {
      toast('The passphrase must be at least 8 characters', 'error')
      return
    }
    if (passphrase !== passphraseConfirm) {
      toast('The passphrases do not match', 'error')
      return
    }
    setEncryptBusy(true)
    try {
      const data = await api.createEncryptedDbBackup(passphrase)
      toast(`Encrypted copy written: ${data.encrypted} (${formatFileSize(data.sizeBytes)})`, 'success')
      setShowEncrypt(false)
    } catch (err) {
      toast(`Encryption failed: ${(err as Error).message}`, 'error')
    } finally {
      setEncryptBusy(false)
      setPassphrase('')
      setPassphraseConfirm('')
    }
  }

  // Decrypting an off-site copy goes through the same restore path as a plain
  // snapshot: the server verifies quick_check first, so a damaged or
  // wrong-passphrase file never replaces the live database.
  const restoreEncrypted = async (entry: EncryptedBackupEntry) => {
    if (encryptedPassphrase.length < 8) {
      toast('The passphrase must be at least 8 characters', 'error')
      return
    }
    const ok = await confirm(
      `Restore the database from the encrypted copy "${entry.name}"?\nThe passphrase is only used for this request. The current state is backed up first, and the server reloads immediately.`
    )
    if (!ok) return
    setEncryptedRestoreBusy(true)
    try {
      const restored = await api.restoreEncryptedDbBackup(entry.name, encryptedPassphrase)
      setResult(restored)
      toast(`Database restored from encrypted copy ${entry.name}`, 'success')
      setEncryptedTarget(null)
      setEncryptedPassphrase('')
      load()
    } catch (err) {
      toast(`Restore failed: ${(err as Error).message}`, 'error')
    } finally {
      setEncryptedRestoreBusy(false)
    }
  }

  return (
    <div className="mt-4 rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <DatabaseBackup className="h-4 w-4 text-primary" />
          <h4 className="text-sm font-semibold text-foreground">Database backups</h4>
        </div>
        <Button variant="ghost" size="sm" disabled={loading} onClick={load}>
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          Refresh
        </Button>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
        The server snapshots the database daily and keeps a 7-day tier. Restoring swaps the live database for the chosen snapshot — the current state is backed up first, so a wrong restore can be undone by restoring again.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={backupBusy} onClick={() => void backUpNow()}>
          {backupBusy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <DatabaseBackup className="mr-1 h-3.5 w-3.5" />}
          Back up now
        </Button>
        <Button variant="outline" size="sm" disabled={drilling || !backups?.length} onClick={() => void verifyLatest()}>
          {drilling ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="mr-1 h-3.5 w-3.5" />}
          Verify latest backup
        </Button>
        <Button variant="outline" size="sm" disabled={encryptBusy} onClick={() => setShowEncrypt(value => !value)}>
          <Lock className="mr-1 h-3.5 w-3.5" />
          Create encrypted copy…
        </Button>
      </div>
      {showEncrypt && (
        <div className="mt-2 rounded-md border border-border bg-background/50 p-2.5">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            An AES-256-GCM copy (<span className="font-mono">.enc</span>) is written next to the newest snapshot.
            The passphrase is used once and never stored — keep it separate from the file, or the copy cannot be restored.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={passphrase}
              onChange={event => setPassphrase(event.target.value)}
              placeholder="Passphrase (min 8 characters)"
              autoComplete="new-password"
              className="h-8 w-52 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
            />
            <input
              type="password"
              value={passphraseConfirm}
              onChange={event => setPassphraseConfirm(event.target.value)}
              placeholder="Repeat passphrase"
              autoComplete="new-password"
              className="h-8 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
            />
            <Button size="sm" disabled={encryptBusy} onClick={() => void createEncrypted()}>
              {encryptBusy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Create
            </Button>
            <Button variant="ghost" size="sm" disabled={encryptBusy} onClick={() => setShowEncrypt(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {backupDir && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-background/50 px-2.5 py-1.5">
          <HardDriveDownload className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 break-all text-[11px] text-muted-foreground">
            Backups are written to <span className="font-mono text-foreground">{backupDir}</span> — a
            different drive or network share survives a failure of the library disk.
          </span>
          <Button variant="outline" size="sm" className="h-7 px-2 text-[11px]" disabled={dirBusy} onClick={() => setPickingDir(true)}>
            <FolderOpen className="mr-1 h-3 w-3" />
            Change…
          </Button>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" disabled={dirBusy} onClick={() => void changeBackupDir(null)}>
            Reset
          </Button>
        </div>
      )}
      <FolderPicker
        open={pickingDir}
        title="Pick a backup output directory (another drive or network share)"
        onClose={() => setPickingDir(false)}
        onPick={folder => { setPickingDir(false); void changeBackupDir(folder) }}
      />
      {backups && backups.length === 0 && (
        <p className="mt-2 text-xs text-muted-foreground">No backups yet — one is written automatically after the first data change.</p>
      )}
      {backups && backups.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {backups.slice().reverse().map(backup => (
            <li key={backup.name} className="flex items-center justify-between gap-2 rounded-md border border-border bg-background/50 px-2.5 py-1.5">
              <div className="min-w-0 text-xs">
                <p className="truncate font-medium text-foreground" title={backup.name}>
                  {new Date(backup.createdAtMs).toLocaleString()}
                </p>
                <p className="tabular-nums text-[11px] text-muted-foreground">
                  {formatFileSize(backup.sizeBytes)} · {backup.manifest ? 'cache manifest included' : 'no cache manifest'}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={restoring !== null}
                onClick={() => void restore(backup)}
              >
                {restoring === backup.name
                  ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                  : <Undo2 className="mr-1 h-3.5 w-3.5" />}
                Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
      {encryptedBackups.length > 0 && (
        <div className="mt-3 rounded-md border border-border p-2.5">
          <p className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
            <Lock className="h-3.5 w-3.5 text-primary" />
            Encrypted copies
          </p>
          <ul className="mt-1.5 space-y-1.5">
            {encryptedBackups.map(entry => (
              <li key={entry.name} className="flex items-center justify-between gap-2 rounded-md border border-border bg-background/50 px-2.5 py-1.5">
                <div className="min-w-0 text-xs">
                  <p className="truncate font-mono text-[11px] font-medium text-foreground" title={entry.name}>{entry.name}</p>
                  <p className="tabular-nums text-[11px] text-muted-foreground">
                    {new Date(entry.createdAtMs).toLocaleString()} · {formatFileSize(entry.sizeBytes)}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={encryptedRestoreBusy}
                  onClick={() => { setEncryptedTarget(entry); setEncryptedPassphrase('') }}
                >
                  <Undo2 className="mr-1 h-3.5 w-3.5" />
                  Restore
                </Button>
              </li>
            ))}
          </ul>
          {encryptedTarget && (
            <div className="mt-2 rounded-md border border-border bg-background/50 p-2.5">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                Restoring <span className="font-mono text-foreground">{encryptedTarget.name}</span>. The server decrypts, runs
                quick_check and only then swaps the database; the current state is backed up first.
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  value={encryptedPassphrase}
                  onChange={event => setEncryptedPassphrase(event.target.value)}
                  placeholder="Passphrase"
                  autoComplete="off"
                  className="h-8 w-52 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
                />
                <Button size="sm" disabled={encryptedRestoreBusy} onClick={() => void restoreEncrypted(encryptedTarget)}>
                  {encryptedRestoreBusy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                  Restore
                </Button>
                <Button variant="ghost" size="sm" disabled={encryptedRestoreBusy} onClick={() => setEncryptedTarget(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {drill && (
        <p className={cn(
          'mt-2 rounded-md border p-2 text-[11px] tabular-nums',
          drill.ok ? 'border-primary/30 bg-primary/5 text-foreground' : 'border-destructive/40 bg-destructive/5 text-destructive',
        )}>
          {drill.file}: quick_check {drill.quickCheck}
          {drill.ok && ` · ${Object.entries(drill.counts).slice(0, 3).map(([table, count]) => `${table} ${count}`).join(' · ')}`}
          {drill.encrypted ? ' · decrypted for verification' : ''}
        </p>
      )}
      {result && (
        <div className="mt-3 rounded-md border border-primary/30 bg-primary/5 p-2.5 text-xs">
          <p className="font-medium text-foreground">
            Restored from {result.encryptedSource ?? result.restoredFrom}{result.encryptedSource ? ' (encrypted copy)' : ''}
            {result.safetyBackup ? ` — the previous state is saved as ${result.safetyBackup}` : ''}
          </p>
          <p className="mt-1 tabular-nums text-muted-foreground">
            {result.counts.videos} videos · {result.counts.tags} tags · {result.counts.faces} faces · {result.counts.watchRecords} watch records · {result.counts.collections} collections
          </p>
          {Object.keys(result.cacheDiff).length > 0 ? (
            <div className="mt-1.5 space-y-0.5">
              {Object.entries(result.cacheDiff).map(([tier, diff]) => (
                <p key={tier} className={diff.missingFiles > 0 ? 'tabular-nums text-amber-600' : 'tabular-nums text-muted-foreground'}>
                  {tier}: {diff.filesNow.toLocaleString()} now vs {diff.filesAtBackup.toLocaleString()} at backup
                  {diff.missingFiles > 0 ? ` — ${diff.missingFiles.toLocaleString()} missing (${formatFileSize(diff.missingBytes)}); rebuild regenerates them` : ''}
                </p>
              ))}
              {result.missingTiers.length > 0 && (
                <p className="mt-1 text-muted-foreground">
                  Missing tiers: {result.missingTiers.join(', ')} — run "Rebuild missing thumbnails &amp; shots" above to regenerate what the pipeline can.
                </p>
              )}
            </div>
          ) : (
            <p className="mt-1 text-muted-foreground">This backup carries no cache manifest, so no cache comparison is available.</p>
          )}
        </div>
      )}
      {dialog}
    </div>
  )
}
