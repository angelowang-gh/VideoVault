// A per-client token bucket for the GET routes that can start an ffmpeg job
// (thumbnails, shots, remux, HLS manifests). The shared pool bounds how many
// processes run at once; this bounds how fast one client can queue work into
// it, so a single open tab (or script) cannot park every slot and then some.
interface Bucket { tokens: number; updatedAt: number }

export interface RateLimitOptions {
  // Burst size: how many requests may land back to back.
  capacity: number
  // Sustained rate after the burst is spent.
  refillPerSecond: number
}

export interface RateLimiter {
  // The guarded routes call this first and answer 429 themselves, which also
  // lets a route serve an already-cached file while throttling only the
  // job-triggering path.
  take(key: string): boolean
}

const BUCKET_IDLE_MS = 10 * 60 * 1000
// Hard ceiling on tracked clients. Values are validated IP literals, but a
// long-lived deployment on a busy/misconfigured network must still not let the
// table grow without bound.
const MAX_BUCKETS = 4096

export function createRateLimiter(options: RateLimitOptions): RateLimiter {
  const { capacity, refillPerSecond } = options
  const buckets = new Map<string, Bucket>()

  const sweep = (now: number) => {
    for (const [key, bucket] of buckets) {
      if (now - bucket.updatedAt > BUCKET_IDLE_MS) buckets.delete(key)
    }
  }

  const take = (key: string): boolean => {
    const now = Date.now()
    let bucket = buckets.get(key)
    if (!bucket) {
      // Make room before inserting. Expired clients go first; if the table is
      // still full, the oldest-inserted entries are dropped. Rate limits are
      // best-effort state, so losing an old bucket is preferable to unbounded
      // memory.
      if (buckets.size >= MAX_BUCKETS) {
        sweep(now)
        if (buckets.size >= MAX_BUCKETS) {
          const excess = buckets.size - MAX_BUCKETS + 1
          let removed = 0
          for (const existing of buckets.keys()) {
            buckets.delete(existing)
            if (++removed >= excess) break
          }
        }
      }
      bucket = { tokens: capacity, updatedAt: now }
      buckets.set(key, bucket)
      // Only pay for the sweep when the table has actually grown; a handful of
      // LAN clients in a month never reaches this.
      if (buckets.size > 2048) sweep(now)
    } else {
      const refill = ((now - bucket.updatedAt) / 1000) * refillPerSecond
      if (refill > 0) {
        bucket.tokens = Math.min(capacity, bucket.tokens + refill)
        bucket.updatedAt = now
      }
    }
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  return { take }
}
