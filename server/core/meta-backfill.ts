import { captureProbeMeta, isDecodeFailureCached } from './media'
import { loadData, getSettingValue, persistSettingScalar } from './data'
import { scanDirectoryRaw, isProductionListening } from './scan'

// --- Background metadata backfill ---
// Probing (duration / resolution / codec) used to be purely lazy: a video was
// examined only when its thumbnail was requested (and only for remux-list
// containers), so the library overview's total duration and the resolution /
// codec facets silently described just the fraction of videos already touched.
// This worker drains the gap in the background — every video whose meta is
// still missing probe facts gets one `ffmpeg -i` pass through the shared
// process pool — and then keeps watching: files added later are picked up on
// the next tick, so coverage stays at 100% without any user action.

const TICK_MS = 15_000
const CHUNK = 4
// A source ffmpeg can read but never reports all three facts from (e.g. no
// usable resolution line) must not be re-probed on every tick, but a permanent
// per-process blacklist also meant a transient failure never healed. After the
// limit the video is parked for RETRY_MS, then given another chance.
const MAX_ATTEMPTS = 3
const ATTEMPT_RETRY_MS = 6 * 60 * 60 * 1000

export interface MetaBackfillStatus {
  running: boolean
  paused: boolean
  /** Videos still missing duration/resolution/codec, awaiting a probe. */
  pending: number
  /** Videos the probe cannot ever fill: undecodable or exhausted retries. */
  undecodable: number
  /** Videos probed since the drain last started from idle. */
  processed: number
  startedAt: number
  finishedAt: number | null
  lastError: string | null
}

let ticker: NodeJS.Timeout | null = null
let draining = false
let processedThisRun = 0
let startedAt = 0
let finishedAt: number | null = null
let lastError: string | null = null
const attempts = new Map<string, { count: number; lastAt: number }>()

function isPaused(): boolean {
  return getSettingValue<boolean>('metaBackfillPaused', false)
}

export function setMetaBackfillPaused(paused: boolean): void {
  persistSettingScalar('metaBackfillPaused', paused)
}

function metaIncomplete(id: string): boolean {
  const meta = loadData().videoMeta[id]
  return typeof meta?.duration !== 'number'
    || typeof meta?.width !== 'number'
    || typeof meta?.codec !== 'string'
}

// includeSaturated=false (the queue) excludes everything this process cannot
// fill: decode-failed sources and attempts-exhausted ones.
function computePending(includeSaturated: boolean): Array<{ id: string; path: string }> {
  const data = loadData()
  const pending: Array<{ id: string; path: string }> = []
  const now = Date.now()
  for (const scanPath of data.scanPaths) {
    for (const entry of scanDirectoryRaw(scanPath)) {
      if (!metaIncomplete(entry.id)) {
        // Complete videos need no attempt bookkeeping any more.
        attempts.delete(entry.id)
        continue
      }
      if (!includeSaturated) {
        if (isDecodeFailureCached(entry.id)) continue
        const tried = attempts.get(entry.id)
        if (tried && tried.count >= MAX_ATTEMPTS && now - tried.lastAt < ATTEMPT_RETRY_MS) continue
      }
      pending.push({ id: entry.id, path: entry.path })
    }
  }
  return pending
}

// One drain pass: probe CHUNK pending videos, then re-decide. Recomputing the
// pending list between chunks keeps the queue honest about files added or
// removed mid-drain, and a decode failure recorded by a chunk immediately
// retires its video instead of looping on it.
async function drainOnce(): Promise<void> {
  for (let guard = 0; guard < 100_000; guard++) {
    const pending = computePending(false)
    if (pending.length === 0) return
    const chunk = pending.slice(0, CHUNK)
    await Promise.all(chunk.map(entry => {
      const tried = attempts.get(entry.id)
      // A parked video that came back after ATTEMPT_RETRY_MS gets a fresh
      // window instead of immediately re-saturating on its stale count.
      const count = tried && Date.now() - tried.lastAt < ATTEMPT_RETRY_MS ? tried.count + 1 : 1
      attempts.set(entry.id, { count, lastAt: Date.now() })
      // Background priority: the probes hold at most half the ffmpeg pool,
      // so a first browse right after startup never queues behind them.
      return captureProbeMeta(entry.id, entry.path, 'background')
    }))
    processedThisRun += chunk.length
    if (isPaused() || process.env.VIDEOVAULT_META_BACKFILL === '0') return
  }
}

// Same rule as the face pipeline: the tick is the whole background loop, so a
// thrown error (pending-set computation, a database read) must be logged and
// retried on the next interval instead of becoming an unhandled rejection that
// terminates Node.
async function tick(): Promise<void> {
  try {
    await tickOnce()
  } catch (err) {
    console.error('[meta-backfill] tick failed:', err)
    draining = false
  }
}

async function tickOnce(): Promise<void> {
  if (draining) return
  if (isPaused() || process.env.VIDEOVAULT_META_BACKFILL === '0') return
  // Same gate as the face pipeline: the VM test harness stubs app.listen, and
  // an idle-looking runner must not start walking folders or forking ffmpeg.
  if (!isProductionListening()) return
  if (computePending(false).length === 0) {
    if (startedAt) finishedAt = Date.now()
    return
  }
  draining = true
  if (!startedAt || finishedAt) {
    startedAt = Date.now()
    processedThisRun = 0
  }
  finishedAt = null
  try {
    await drainOnce()
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
  } finally {
    draining = false
    finishedAt = Date.now()
  }
}

// The in-flight tick, tracked so a shutdown can wait (bounded) for the current
// chunk instead of dropping its writes on a closed handle.
let activeTick: Promise<void> | null = null
function runTick(): void {
  const running = tick().finally(() => { if (activeTick === running) activeTick = null })
  activeTick = running
}

export function startMetaBackfill(): void {
  if (ticker) return
  ticker = setInterval(() => { runTick() }, TICK_MS)
  ticker.unref?.()
  runTick()
}

// Shutdown: the pending set re-derives from the library on the next boot, so
// an interrupted tick loses nothing.
export function stopMetaBackfill(): void {
  if (ticker) { clearInterval(ticker); ticker = null }
}

// Shutdown drain: wait (bounded) for the in-flight chunk — between chunks the
// pause checks stop the loop naturally, so the deadline only covers the one
// running write batch.
export function drainMetaBackfill(deadlineMs: number): Promise<void> {
  if (!activeTick) return Promise.resolve()
  return Promise.race([
    activeTick.catch(() => { }),
    new Promise<void>(resolve => { setTimeout(resolve, deadlineMs).unref?.() }),
  ])
}

export function getMetaBackfillStatus(): MetaBackfillStatus {
  const queue = computePending(false)
  const missing = computePending(true)
  return {
    running: draining,
    paused: isPaused(),
    pending: queue.length,
    undecodable: Math.max(0, missing.length - queue.length),
    processed: processedThisRun,
    startedAt,
    finishedAt,
    lastError,
  }
}

// Test hook: run the drain loop regardless of the production gate (the
// harness never marks production listening).
export async function __drainMetaBackfillForTests(): Promise<void> {
  await drainOnce()
}

export function __resetMetaBackfillForTests(): void {
  draining = false
  processedThisRun = 0
  startedAt = 0
  finishedAt = null
  lastError = null
  attempts.clear()
}
