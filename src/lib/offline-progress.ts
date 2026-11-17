// Offline progress queue: progress reports that fail because the network is
// down (blob playback offline) are parked in localStorage and replayed in
// order once the server is reachable again. The server's session/seq
// deduplication (routes/watch.ts) makes replay idempotent, so entries carry
// their original session/seq unchanged.

const QUEUE_KEY = 'videovault-offline-progress-queue'
// A hard cap keeps a long offline session from growing the queue without
// bound; oldest reports drop first (the newest position is the one that
// matters for resume).
const QUEUE_MAX_ENTRIES = 500

export interface QueuedProgress {
  videoId: string
  position: number
  duration?: number
  watched?: boolean
  playedAt?: number
  session?: string
  seq?: number
  queuedAt: number
}

export function readProgressQueue(): QueuedProgress[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is QueuedProgress =>
      !!entry && typeof entry === 'object' && typeof (entry as QueuedProgress).videoId === 'string'
      && typeof (entry as QueuedProgress).position === 'number')
  } catch {
    return []
  }
}

function writeQueue(entries: QueuedProgress[]): void {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(entries.slice(-QUEUE_MAX_ENTRIES))) } catch { /* private mode */ }
}

export function enqueueOfflineProgress(payload: Omit<QueuedProgress, 'queuedAt'>): void {
  const queue = readProgressQueue()
  queue.push({ ...payload, queuedAt: Date.now() })
  writeQueue(queue)
}

export function clearOfflineProgressQueue(): void {
  try { localStorage.removeItem(QUEUE_KEY) } catch { /* private mode */ }
}

let flushing = false

// Replays the queue oldest-first against the progress endpoint. Direct fetch
// (not the api client) so this module stays dependency-free; the session
// cookie rides along automatically. Stops at the first failure — later
// entries may depend on earlier ordering, and the next trigger retries.
export async function flushOfflineProgress(): Promise<number> {
  if (flushing) return 0
  flushing = true
  try {
    let flushed = 0
    for (;;) {
      const queue = readProgressQueue()
      if (queue.length === 0) break
      const entry = queue[0]
      try {
        const response = await fetch(`/api/videos/${encodeURIComponent(entry.videoId)}/progress`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            position: entry.position,
            duration: entry.duration,
            watched: entry.watched,
            playedAt: entry.playedAt,
            session: entry.session,
            seq: entry.seq,
          }),
        })
        if (!response.ok) break
        writeQueue(readProgressQueue().slice(1))
        flushed++
      } catch {
        break
      }
    }
    return flushed
  } finally {
    flushing = false
  }
}

// Pure helper for tests: the queue after an enqueue with the cap applied.
export function queueAfterEnqueue(existing: QueuedProgress[], entry: QueuedProgress, cap = QUEUE_MAX_ENTRIES): QueuedProgress[] {
  const next = [...existing, entry]
  return next.length > cap ? next.slice(next.length - cap) : next
}
