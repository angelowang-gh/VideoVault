import fs from 'fs'
import fsp from 'fs/promises'
// Cross-module wiring (symbols moved with their owning state).
import { scanUnreadableDirs } from '../scan'
// Cross-module wiring (symbols moved with their owning state).
import { productionListening } from './scan-watch'


// --- Scan path health ---
// The scan itself cannot distinguish an unplugged external drive from an
// empty folder — both yield zero entries because readdir errors are swallowed
// per directory. Anything that concludes "the videos are gone" from a scan
// (orphan cleanup, move detection, snapshot rebuilds) must check this verdict
// first: 'offline' means the path is not there right now, 'failed' means it
// exists but cannot be enumerated.
export type ScanPathStatus = 'online' | 'offline' | 'failed'

export interface ScanPathHealth {
  path: string
  status: ScanPathStatus
  // Subdirectories the last completed walk could not enumerate. The root can
  // answer while a nested folder is unreadable, so this is the only signal
  // that the entry list is incomplete rather than the folder being empty.
  unreadableDirs: number
}

export function scanPathStatus(scanPath: string): ScanPathStatus {
  let stat: fs.Stats
  try {
    stat = fs.statSync(scanPath)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'offline' : 'failed'
  }
  if (!stat.isDirectory()) return 'failed'
  try { fs.readdirSync(scanPath, { withFileTypes: true }) } catch { return 'failed' }
  return 'online'
}

// --- Async health verdicts ---
// A sync stat on a dead network share blocks the event loop for the whole SMB
// connect timeout — the async twin answers off the request thread with a hard
// timeout, so a hanging stat can never freeze playback and thumbnails. The
// underlying fs promise may outlive the timeout (nothing can cancel a hung
// SMB stat); the in-flight map keeps one job per path so the abandoned
// promises do not pile up, and each job still settles within the budget.
export const SCAN_HEALTH_TIMEOUT_MS = 3000
export const healthInFlight = new Map<string, Promise<ScanPathStatus>>()

export function withHealthTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), SCAN_HEALTH_TIMEOUT_MS)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

export async function scanPathStatusAsync(scanPath: string): Promise<ScanPathStatus> {
  const existing = healthInFlight.get(scanPath)
  if (existing) return existing
  const job = (async () => {
    try {
      const stat = await withHealthTimeout(fsp.stat(scanPath), `stat ${scanPath}`)
      if (!stat.isDirectory()) return 'failed'
      await withHealthTimeout(fsp.readdir(scanPath), `readdir ${scanPath}`)
      return 'online'
    } catch (err) {
      if (err instanceof Error && err.message.endsWith('timed out')) return 'failed'
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'offline' : 'failed'
    } finally {
      healthInFlight.delete(scanPath)
    }
  })()
  healthInFlight.set(scanPath, job)
  return job
}

export async function scanPathsHealthAsync(scanPaths: string[]): Promise<ScanPathHealth[]> {
  return Promise.all(scanPaths.map(async scanPath => ({
    path: scanPath,
    status: await scanPathStatusAsync(scanPath),
    unreadableDirs: scanUnreadableDirs.get(scanPath)?.size ?? 0,
  })))
}

export function scanPathsHealth(scanPaths: string[]): ScanPathHealth[] {
  return scanPaths.map(scanPath => ({
    path: scanPath,
    status: scanPathStatus(scanPath),
    unreadableDirs: scanUnreadableDirs.get(scanPath)?.size ?? 0,
  }))
}

// The directories under a scan root that the last walk could not enumerate.
// Anything that reads an absence as a deletion (snapshot pruning, move
// detection, orphan cleanup) must carry these subtrees forward instead.
export function scanUnreadableDirPaths(scanPath: string): string[] {
  return [...(scanUnreadableDirs.get(scanPath) ?? [])]
}

// The per-call verdict costs a stat + readdir on every scan root. Pointed at a
// slow or unplugged network drive, one call used to block the event loop for
// the whole connect timeout — and the video-list endpoint paid that on EVERY
// page request. In production the answer is therefore served from a short-TTL
// cache that is refreshed OFF the event loop: the cached (possibly stale)
// verdict answers instantly and the async twin re-probes in the background.
// Until the first verdict arrives the answer fails closed ('offline'), which
// only briefly gates destructive operations — never a wrong delete. The test
// harness never marks production listening, so it keeps the live per-call
// freshness its assertions rely on.
export const SCAN_HEALTH_CACHE_TTL_MS = 2000
export let scanHealthCache: { key: string; at: number; health: ScanPathHealth[] } | null = null
export let scanHealthRefresh: Promise<void> | null = null
// `unknownVerdict` decides what a folder with no verdict yet answers:
// - 'offline' (default, fail-closed): destructive gates and status displays
//   prefer refusing over guessing.
// - 'online': the library row builder walks the folder anyway — the walk
//   itself records unreadable roots, so a dead share costs one slow walk and
//   the snapshot machinery carries its videos forward; answering 'offline'
//   here would blank the whole listing on the first request after boot.
export function scanPathsHealthCached(scanPaths: string[], unknownVerdict: 'offline' | 'online' = 'offline'): ScanPathHealth[] {
  if (!productionListening) return scanPathsHealth(scanPaths)
  const key = JSON.stringify(scanPaths)
  const cached = scanHealthCache
  if (cached && cached.key === key && Date.now() - cached.at < SCAN_HEALTH_CACHE_TTL_MS) return cached.health
  if (!scanHealthRefresh) {
    scanHealthRefresh = scanPathsHealthAsync(scanPaths)
      .then(health => { scanHealthCache = { key, at: Date.now(), health } })
      .catch(() => { /* keep the previous verdict; the next TTL expiry retries */ })
      .finally(() => { scanHealthRefresh = null })
  }
  if (cached && cached.key === key) return cached.health
  // No verdict for this folder set yet: answer the provisional health instead
  // of blocking on a hanging SMB stat.
  return scanPaths.map(scanPath => ({ path: scanPath, status: unknownVerdict, unreadableDirs: 0 }))
}

// True only when every loaded folder was fully readable for this scan.
export function isScanComplete(health: ScanPathHealth[]): boolean {
  return health.every(entry => entry.status === 'online' && entry.unreadableDirs === 0)
}

