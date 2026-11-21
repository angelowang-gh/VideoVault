import { captureProbeMeta, isDecodeFailureCached } from './media'
import { loadData, getSettingValue, persistSettingScalar } from './data'
import { scanDirectoryRaw, isProductionListening } from './scan'
import { importLocalMetadataForVideo } from './local-metadata'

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
// Cursor queue: derived once when a drain starts, not after every CHUNK. The
// old loop re-walked every scan path for each group of 4 videos, which made a
// five-figure library pay a full recursive scan N/4 times (quadratic). Status
// reads this snapshot instead of re-deriving it on every poll.
let pendingQueue: Array<{ id: string; path: string }> = []
let queueSnapshot = { pending: 0, undecodable: 0 }
let queueSnapshotReady = false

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

// One full walk derives both the work queue and the uncountable set in a single
// pass: files this process cannot fill (decode-failed, attempts exhausted) are
// counted as undecodable but kept out of the queue.
function computeQueue(): { queue: Array<{ id: string; path: string }>; undecodable: number } {
  const data = loadData()
  const queue: Array<{ id: string; path: string }> = []
  let undecodable = 0
  const now = Date.now()
  for (const scanPath of data.scanPaths) {
    for (const entry of scanDirectoryRaw(scanPath)) {
      if (!metaIncomplete(entry.id)) {
        // Complete videos need no attempt bookkeeping any more.
        attempts.delete(entry.id)
        continue
      }
      const tried = attempts.get(entry.id)
      if (isDecodeFailureCached(entry.id)
        || (tried && tried.count >= MAX_ATTEMPTS && now - tried.lastAt < ATTEMPT_RETRY_MS)) {
        undecodable++
        continue
      }
      queue.push({ id: entry.id, path: entry.path })
    }
  }
  return { queue, undecodable }
}

function refreshQueue(): void {
  const { queue, undecodable } = computeQueue()
  pendingQueue = queue
  queueSnapshot = { pending: queue.length, undecodable }
  queueSnapshotReady = true
}

// One drain pass: pop CHUNK ids off the cursor and probe them. The queue was
// derived once at the start (or when exhausted), so probing N videos costs one
// walk instead of N/4. A refresh at the end folds newly decode-failed files
// into the status snapshot for the next poll.
async function drainOnce(): Promise<void> {
  for (let guard = 0; guard < 100_000; guard++) {
    if (pendingQueue.length === 0) refreshQueue()
    if (pendingQueue.length === 0) return
    const chunk = pendingQueue.splice(0, CHUNK)
    await Promise.all(chunk.map(async entry => {
      const tried = attempts.get(entry.id)
      // A parked video that came back after ATTEMPT_RETRY_MS gets a fresh
      // window instead of immediately re-saturating on its stale count.
      const count = tried && Date.now() - tried.lastAt < ATTEMPT_RETRY_MS ? tried.count + 1 : 1
      attempts.set(entry.id, { count, lastAt: Date.now() })
      // Background priority: the probes hold at most half the ffmpeg pool,
      // so a first browse right after startup never queues behind them.
      await captureProbeMeta(entry.id, entry.path, 'background')
      // A freshly discovered video also gets its local NFO/poster imported.
      // This is a few stats and a JPEG copy, and it only fills empty fields.
      importLocalMetadataForVideo(entry.id, entry.path)
    }))
    processedThisRun += chunk.length
    queueSnapshot.pending = pendingQueue.length
    if (isPaused() || process.env.VIDEOVAULT_META_BACKFILL === '0') {
      refreshQueue()
      return
    }
  }
  refreshQueue()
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
  refreshQueue()
  if (queueSnapshot.pending === 0) {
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
  // Read the tick snapshot: status polling must not walk every scan path. The
  // first read seeds it once (the test harness never runs a production tick).
  if (!queueSnapshotReady) refreshQueue()
  return {
    running: draining,
    paused: isPaused(),
    pending: queueSnapshot.pending,
    undecodable: queueSnapshot.undecodable,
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
  pendingQueue = []
  queueSnapshot = { pending: 0, undecodable: 0 }
  queueSnapshotReady = false
}
