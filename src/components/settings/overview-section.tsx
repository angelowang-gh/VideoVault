import { useEffect, useMemo, useState } from 'react'
import { useApp } from '@/lib/store'
import { api, canManage } from '@/lib/api'
import { usePoll } from '@/lib/use-poll'
import { canInstall, onInstallAvailabilityChange, promptInstall } from '@/lib/pwa-install'
import { BarChart3, FileSearch, Globe2, Loader2, Pause, Play, Smartphone } from 'lucide-react'
import { formatFileSize } from '@/lib/utils'
import { Button } from '../ui/button'
import { toast } from '../ui/toast'
import { OnlineMetadataDialog } from '../online-metadata-dialog'
import type { HealthStatus, MetaBackfillStatus, OnlineMetadataStatus } from '@/lib/types'

export function StatsSection() {
  const { libraryCounts } = useApp()
  const [backfill, setBackfill] = useState<MetaBackfillStatus | null>(null)
  const [health, setHealth] = useState<HealthStatus | null>(null)
  const [online, setOnline] = useState<OnlineMetadataStatus | null>(null)
  const [showOnline, setShowOnline] = useState(false)
  const [onlineBusy, setOnlineBusy] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [importing, setImporting] = useState(false)

  // The backfill strip and the health block are only interesting while
  // coverage is below 100%, a drain is running, or a dependency (database,
  // disk, ffmpeg) is failing; a slow poll keeps both fresh without any load.
  const load = () => {
    api.getMetaBackfillStatus().then(data => setBackfill(data)).catch(() => {})
    api.getHealth().then(data => setHealth(data)).catch(() => {})
    api.getOnlineMetadataStatus().then(data => setOnline(data)).catch(() => {})
  }
  usePoll(load, 5000)

  const stats = useMemo(() => {
    // The server census is the single source of truth: it always describes
    // the whole library (not the loaded cursor window) and it is computed
    // for the requesting profile, so switching members can never show a
    // stale mix of window data and another member's aggregates.
    const counts = libraryCounts
    const totalDuration = counts ? counts.totalDuration : 0
    const unknownDuration = counts ? counts.unknownDuration : 0
    const totalSize = counts ? counts.totalBytes : 0
    const watched = counts ? counts.watched : 0
    const inProgress = counts ? counts.inProgress : 0
    const ratings: Record<number, number> = counts
      ? { ...counts.ratingCounts }
      : { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
    const probedDuration = counts ? counts.probed.duration : 0
    const probedResolution = counts ? counts.probed.resolution : 0
    const probedCodec = counts ? counts.probed.codec : 0
    const total = counts?.total ?? 0
    const hours = Math.floor(totalDuration / 3600)
    const minutes = Math.round((totalDuration % 3600) / 60)
    const pct = (n: number) => total ? Math.round(n / total * 100) : 0
    return {
      total,
      durationText: `${hours} h ${minutes} min`,
      unknownDuration,
      totalSize,
      watched,
      watchedPct: total ? Math.round((watched / total) * 100) : 0,
      inProgress,
      ratings,
      coverage: {
        duration: { known: probedDuration, pct: pct(probedDuration) },
        resolution: { known: probedResolution, pct: pct(probedResolution) },
        codec: { known: probedCodec, pct: pct(probedCodec) },
      },
    }
  }, [libraryCounts])

  const toggleBackfill = async () => {
    if (!backfill) return
    setToggling(true)
    try {
      const next = await api.setMetaBackfillPaused(!backfill.paused)
      setBackfill(next)
    } catch (err) {
      toast(`Failed to update the background prober: ${(err as Error).message}`, 'error')
    } finally {
      setToggling(false)
    }
  }

  const coverageDone = stats.coverage.duration.pct === 100 && stats.coverage.codec.pct === 100

  const runLocalImport = async () => {
    if (importing) return
    setImporting(true)
    try {
      const result = await api.importLocalMetadata()
      toast(`Local metadata: ${result.updated} video(s) filled, ${result.posters} poster(s) imported`, 'success')
      load()
    } catch (err) {
      toast(`Local metadata import failed: ${(err as Error).message}`, 'error')
    } finally {
      setImporting(false)
    }
  }


  const startOnlineMatch = async () => {
    if (onlineBusy) return
    setOnlineBusy(true)
    try {
      const result = await api.startOnlineMetadataMatch()
      if (!result.started) toast('Another metadata job is already running', 'error')
      load()
    } catch (err) {
      toast(`Online match failed to start: ${(err as Error).message}`, 'error')
    } finally {
      setOnlineBusy(false)
    }
  }

  const cancelOnlineJob = async () => {
    try {
      await api.cancelOnlineMetadataJob()
      load()
    } catch (err) {
      toast(`Could not cancel the metadata job: ${(err as Error).message}`, 'error')
    }
  }

  const onlineLine = (() => {
    if (!online) return 'Checking the provider status…'
    if (!online.configured) {
      return 'Set VIDEOVAULT_TMDB_API_KEY on the server to enable the TMDB provider. Douban is never scraped — open its page from the detail view instead.'
    }
    if (online.phase === 'matching') {
      return `Matching… ${online.match.processed}/${online.match.total} searched · ${online.match.matched} matched${online.match.failed > 0 ? ` · ${online.match.failed} failed` : ''}`
    }
    if (online.phase === 'applying') {
      return `Applying… ${online.apply.processed}/${online.apply.total} · ${online.apply.applied} updated · ${online.apply.posters} poster(s)`
    }
    if (online.match.total > 0) {
      return `Last match: ${online.match.matched} of ${online.match.total} matched${online.match.failed > 0 ? ` · ${online.match.failed} failed` : ''}`
    }
    return 'Searches TMDB for empty title/year/cast and downloads posters. Offline .nfo files always win.'
  })()
  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        <BarChart3 className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Library Overview</h3>
      </div>
      <InstallCard />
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
      {health && (
        <div className="mt-3 rounded-lg border border-border p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">System health</p>
            {health.status === 'degraded' && <p className="text-[11px] text-destructive">Degraded</p>}
          </div>
          <div className="space-y-1.5">
            <HealthRow
              label="Database"
              alert={!health.database.writable}
              value={health.database.writable ? 'Writable' : health.database.error || 'Not writable'}
            />
            {health.database.lastDiskFullAt && (
              <p className="text-[11px] text-destructive">
                A write was rejected with the disk full at {new Date(health.database.lastDiskFullAt).toLocaleString()} — free up space before expecting saves to succeed.
              </p>
            )}
            <HealthRow
              label="Disk"
              value={health.disk ? `${formatFileSize(health.disk.freeBytes)} free of ${formatFileSize(health.disk.totalBytes)}` : 'Unknown'}
            />
            <HealthRow label="ffmpeg" alert={!health.ffmpeg.available} value={health.ffmpeg.available ? 'Ready' : 'Missing'} />
            <HealthRow label="Face models" value={health.faceModels.ready ? 'Ready' : 'Not loaded'} />
            <HealthRow
              label="Scan paths"
              alert={!health.scanPaths.complete}
              value={health.scanPaths.complete ? 'All online' : `${health.scanPaths.unreachable} of ${health.scanPaths.total} unreachable`}
            />
          </div>
        </div>
      )}
      <div className="mt-3 rounded-lg border border-border p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">Metadata coverage</p>
          {backfill && (
            <div className="flex items-center gap-2">
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {backfill.paused
                  ? 'Background prober paused'
                  : backfill.running
                    ? `Probing… ${backfill.processed} done · ${backfill.pending} left${backfill.undecodable > 0 ? ` · ${backfill.undecodable} unreadable` : ''}`
                    : coverageDone && backfill.pending === 0
                      ? 'Background prober idle — everything covered'
                      : `Background prober waiting · ${backfill.pending} pending`}
              </span>
              {!coverageDone || backfill.paused ? (
                <Button variant="outline" size="sm" disabled={toggling} onClick={() => void toggleBackfill()}>
                  {toggling ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : backfill?.paused
                    ? <Play className="mr-1 h-3.5 w-3.5" />
                    : <Pause className="mr-1 h-3.5 w-3.5" />}
                  {backfill?.paused ? 'Resume probing' : 'Pause'}
                </Button>
              ) : null}
            </div>
          )}
        </div>
        {backfill?.lastError && (
          <p className="mb-2 break-words text-[11px] text-destructive">Last probe error: {backfill.lastError}</p>
        )}
        <div className="space-y-1.5">
          {(['duration', 'resolution', 'codec'] as const).map(fact => {
            const entry = stats.coverage[fact]
            return (
              <div key={fact} className="flex items-center gap-2 text-xs">
                <span className="w-14 shrink-0 capitalize text-muted-foreground">{fact}</span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface">
                  <div
                    className="h-full rounded-full bg-primary/70 transition-smooth"
                    style={{ width: `${entry.pct}%` }}
                  />
                </div>
                <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">
                  {entry.known}/{stats.total} · {entry.pct}%
                </span>
              </div>
            )
          })}
        </div>
        {canManage() && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
            <p className="text-[11px] text-muted-foreground">
              Reads Kodi-style .nfo files and poster.jpg next to each video. Only empty fields are filled.
            </p>
            <Button variant="outline" size="sm" disabled={importing} onClick={() => void runLocalImport()}>
              {importing ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <FileSearch className="mr-1 h-3.5 w-3.5" />}
              {importing ? 'Importing…' : 'Import local metadata'}
            </Button>
          </div>
        )}
      </div>
      {canManage() && (
        <div className="mt-3 rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Globe2 className="h-3.5 w-3.5" />
                Online metadata (TMDB)
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{onlineLine}</p>
              {online && online.match.failures.length > 0 && (
                <ul className="mt-1 space-y-0.5">
                  {online.match.failures.slice(0, 3).map(failure => (
                    <li key={`${failure.videoId}:${failure.error}`} className="break-words text-[11px] text-destructive">
                      {failure.name}: {failure.error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {online?.phase === 'matching' || online?.phase === 'applying' ? (
                <Button variant="outline" size="sm" onClick={() => void cancelOnlineJob()}>Cancel</Button>
              ) : (
                <>
                  {online && online.match.proposals > 0 && (
                    <Button size="sm" onClick={() => setShowOnline(true)}>
                      Review {online.match.proposals} match(es)
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!online?.configured || onlineBusy}
                    title={online?.configured ? 'Search TMDB for every video with incomplete metadata' : 'Set VIDEOVAULT_TMDB_API_KEY to enable online metadata'}
                    onClick={() => void startOnlineMatch()}
                  >
                    {onlineBusy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Globe2 className="mr-1 h-3.5 w-3.5" />}
                    Match library online
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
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
      {showOnline && (
        <OnlineMetadataDialog onClose={() => { setShowOnline(false); load() }} />
      )}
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

function HealthRow({ label, value, alert }: { label: string; value: string; alert?: boolean }) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className={alert ? 'break-words text-destructive' : 'text-foreground'}>{value}</span>
    </div>
  )
}

// Explicit install button for the PWA. Chromium fires `beforeinstallprompt`
// once the install criteria are met; capturing it lets the user install from
// here instead of hunting for the browser's address-bar icon. iOS Safari has
// no such event — the card simply never renders there.
function InstallCard() {
  const [available, setAvailable] = useState(canInstall)
  const [busy, setBusy] = useState(false)

  useEffect(() => onInstallAvailabilityChange(() => setAvailable(canInstall)), [])

  if (!available) return null
  const install = async () => {
    setBusy(true)
    const outcome = await promptInstall()
    setBusy(false)
    if (outcome === 'accepted') toast('Installing — find VideoVault on your home screen / app list', 'success')
  }
  return (
    <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-border p-3">
      <div className="min-w-0">
        <p className="text-sm text-foreground">Install this app</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Adds VideoVault to the home screen / app list with its own window — no browser address bar.
        </p>
      </div>
      <Button size="sm" disabled={busy} onClick={() => void install()}>
        {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Smartphone className="mr-1 h-3.5 w-3.5" />}
        Install
      </Button>
    </div>
  )
}
