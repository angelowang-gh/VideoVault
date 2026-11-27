import { Pause, Play, ScanSearch, LoaderCircle } from 'lucide-react'
import { useApp } from '@/lib/store'
import { cn } from '@/lib/utils'
import { isLocalClient, canManage } from '@/lib/api'

export function DuplicateControls() {
  const {
    scanPaths, duplicateScan, duplicateError, duplicateControlBusy, duplicatePrefixBusy, duplicateScopeBusy,
    duplicateControlError, setDuplicateScanPaused, setDuplicatePrefixMb,
    duplicateQueueError, duplicateCheckAllBusy, duplicateCheckAllError,
    checkAllDuplicates, duplicateScopeCount,
  } = useApp()

  if (!scanPaths.length) return null
  // Duplicate checking is host-only on the server (it walks the whole library
  // and drives ffmpeg); hide the control bar rather than render buttons whose
  // requests are refused.
  if (!isLocalClient || !canManage()) return null

  const progress = `${duplicateScan?.processed ?? 0}/${duplicateScan?.total ?? 0}`
  const prefixMb = duplicateScan?.prefixMb ?? 0
  const prefixLabel = prefixMb ? `first ${prefixMb} MB` : 'the whole file'
  const stateLabel = !duplicateScan?.generation ? 'Waiting for library snapshot'
    : duplicateScan.paused ? 'Paused'
    : duplicateScan.running ? 'Scanning'
    : duplicateScan.scope === 'all' ? 'Queue finished' : 'Idle (full library not checked)'
  const errors = [duplicateControlError, duplicateCheckAllError, duplicateQueueError,
    duplicateError && `Duplicate status fetch failed, retrying: ${duplicateError}`].filter(Boolean).join('\n')
  const description = [
    `${duplicateScan?.scope === 'all' ? 'Full-library' : 'On-demand (current scope)'} duplicate check: ${stateLabel} · ${progress}`,
    duplicateScan?.scope === 'all'
      ? `Manual full-library check over ${duplicateScan.libraryTotal} video(s).`
      : `Same-size candidates within the current scope only (${duplicateScopeCount} video(s)); the duplicate filter never shrinks the check scope.`,
    `Comparison depth: hashes ${prefixLabel} of each same-size candidate.`,
    duplicateScan?.failed ? `${duplicateScan.failed} file(s) could not be checked` : '',
    !('IntersectionObserver' in window) ? 'This browser only supports manual check-all' : '',
    errors,
  ].filter(Boolean).join('\n')
  const pauseLabel = duplicateControlBusy ? 'Updating duplicate state' : duplicateScan?.paused ? 'Resume check (current scope)' : 'Pause check'
  const buttonClass = 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40'

  return (
    <div role="group" aria-label="Duplicate check" className="ml-auto flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-surface/50 p-0.5">
      <span
        role="status"
        tabIndex={0}
        aria-label={description}
        title={description}
        className={cn(
          'whitespace-nowrap rounded px-1.5 text-[11px] tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
          errors || duplicateScan?.failed ? 'text-amber-300' : duplicateScan?.running ? 'text-primary' : 'text-muted-foreground',
        )}
      >
        {progress}
        {!!duplicateScan?.failed && <span className="ml-1.5 text-amber-300">{duplicateScan.failed}</span>}
      </span>
      <select
        aria-label="Duplicate comparison depth"
        title={duplicatePrefixBusy ? 'Updating comparison depth'
          : `Comparison depth: hashes ${prefixLabel} of each same-size candidate. ${prefixMb
            ? 'Fast, but identical prefixes are not proof of identical files.'
            : 'Slowest and exact.'}`}
        value={prefixMb}
        disabled={duplicatePrefixBusy || duplicateControlBusy || !duplicateScan?.generation}
        onChange={event => {
          const value = Number(event.target.value)
          if (value !== prefixMb) void setDuplicatePrefixMb(value)
        }}
        className="h-7 shrink-0 cursor-pointer rounded-md bg-transparent px-1 text-[11px] tabular-nums text-muted-foreground transition-smooth hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40"
      >
        {[0, 16, 64, 256, 1024, 4096].map(value => (
          <option key={value} value={value} className="bg-surface text-foreground">
            {value ? `${value}MB` : 'Full'}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={duplicateControlBusy || !duplicateScan?.generation || (duplicateScan.paused && (duplicateScopeBusy || !duplicateScopeCount))}
        aria-busy={duplicateControlBusy || (duplicateScan?.paused && duplicateScopeBusy)}
        aria-label={pauseLabel}
        title={duplicateControlError || (duplicateScan?.paused
          ? duplicateScopeBusy ? 'Syncing current scope' : duplicateScopeCount ? `Resume: on-demand check within the ${duplicateScopeCount} filtered video(s)` : 'No videos in the current scope'
          : 'Pause check: keeps progress within the current scope)')}
        onClick={() => void setDuplicateScanPaused(!duplicateScan?.paused)}
        className={buttonClass}
      >
        {duplicateControlBusy || (duplicateScan?.paused && duplicateScopeBusy) ? <LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          : duplicateScan?.paused ? <Play aria-hidden="true" className="h-3.5 w-3.5" />
          : <Pause aria-hidden="true" className="h-3.5 w-3.5" />}
      </button>
      <button
        type="button"
        disabled={duplicateCheckAllBusy || duplicateControlBusy || duplicateScopeBusy || !duplicateScan?.generation || duplicateScan.paused}
        aria-busy={duplicateCheckAllBusy}
        aria-label={duplicateCheckAllBusy ? 'Submitting check-all' : 'Check all'}
        title={duplicateCheckAllError || (duplicateScan?.paused
          ? 'Check all: resume the check first; this does not unpause automatically'
          : 'Check all: manually submit a full-library duplicate check, ignoring the current filters)')}
        onClick={checkAllDuplicates}
        className={buttonClass}
      >
        {duplicateCheckAllBusy ? <LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          : <ScanSearch aria-hidden="true" className="h-3.5 w-3.5" />}
      </button>
      <span role="alert" className="sr-only">{errors}</span>
    </div>
  )
}
