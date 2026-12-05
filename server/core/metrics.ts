// In-process request metrics for /api/metrics.
//
// Two families, both with labels that cannot grow:
// - a total and a per-status-class counter. The counters reset with the
//   process, which is what a Prometheus scrape of a counter (not a gauge)
//   expects.
// - a latency histogram labelled by method and route TEMPLATE — the pattern a
//   route was registered with, parameters still in place
//   (`/api/videos/:videoId`). The raw URL is never a label: a per-path label
//   set grows with video ids, share tokens and query strings, and would turn a
//   scraper into a memory leak. `histogram_quantile` over the buckets is where
//   a P95 comes from; the request log has always measured each request, but
//   nothing added those measurements up.
const statusCounts = new Map<number, number>()
// Total requests seen by the middleware, including the ones the host/auth
// gates rejected — those are exactly the numbers an operator wants.
let totalRequests = 0

// Upper bounds in seconds. Fine where API calls live (milliseconds), wide
// enough for a remux, a transcode, or a stream that stays open for a film.
export const DURATION_BUCKETS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300]

interface DurationSeries {
  method: string
  route: string
  // Cumulative: counts[i] is how many observations were <= DURATION_BUCKETS[i].
  counts: number[]
  sum: number
  count: number
}

// The (method, template) pairs are the routes the code registers — a few
// hundred at most — but nothing stops a future router from matching on a
// pattern the request fills in. Past the cap a series is folded into one
// labelled "other" instead of growing without bound.
const MAX_DURATION_SERIES = 256
export const UNROUTED_LABEL = 'unrouted'
const OTHER_LABEL = 'other'
const durations = new Map<string, DurationSeries>()

// The label a finished request is filed under. `req.route` is what Express
// matched, so it is absent for everything no route handled — turned away by
// the host or auth gate, or aimed at a path that does not exist. Those share
// one label: falling back to the path would put ids and tokens into the set.
// The SPA's catch-all (`*`) is filed there too, so the label set does not
// depend on whether this checkout has a built frontend.
export function routeTemplateOf(req: { baseUrl?: string; route?: { path?: unknown } | null }): string {
  const matched = req.route?.path
  if (matched === undefined || matched === null || matched === '*') return UNROUTED_LABEL
  const template = Array.isArray(matched)
    ? matched.join(',')
    : Object.prototype.toString.call(matched) === '[object RegExp]' ? (matched as RegExp).source : String(matched)
  return `${req.baseUrl ?? ''}${template}` || '/'
}

function seriesFor(method: string, route: string): DurationSeries {
  const key = `${method}\u0000${route}`
  const existing = durations.get(key)
  if (existing) return existing
  let created: DurationSeries
  if (durations.size < MAX_DURATION_SERIES) {
    created = { method, route, counts: new Array(DURATION_BUCKETS.length).fill(0), sum: 0, count: 0 }
    durations.set(key, created)
  } else {
    // Full: this observation joins the overflow series rather than opening one.
    const overflow = durations.get(`*\u0000${OTHER_LABEL}`)
    created = overflow ?? { method: '*', route: OTHER_LABEL, counts: new Array(DURATION_BUCKETS.length).fill(0), sum: 0, count: 0 }
    if (!overflow) durations.set(`*\u0000${OTHER_LABEL}`, created)
  }
  return created
}

function recordDuration(method: string, route: string, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return
  const series = seriesFor(method, route)
  let bucket = DURATION_BUCKETS.length
  while (bucket > 0 && DURATION_BUCKETS[bucket - 1] >= seconds) bucket--
  for (let i = bucket; i < series.counts.length; i++) series.counts[i]++
  series.sum += seconds
  series.count++
}

export interface RequestTiming {
  method: string
  // The route template (see routeTemplateOf); a bare path must never go here.
  route: string
  seconds: number
}

export function recordRequest(statusCode: number, timing?: RequestTiming): void {
  totalRequests += 1
  const statusClass = Math.floor(statusCode / 100)
  statusCounts.set(statusClass, (statusCounts.get(statusClass) ?? 0) + 1)
  if (timing) recordDuration(timing.method, timing.route, timing.seconds)
}

export interface RequestCounters {
  total: number
  // Sorted status classes (2, 3, 4, 5) so the exposition text is deterministic.
  byClass: Array<{ statusClass: number; count: number }>
}

export function requestCounters(): RequestCounters {
  return {
    total: totalRequests,
    byClass: [...statusCounts.entries()]
      .sort(([left], [right]) => left - right)
      .map(([statusClass, count]) => ({ statusClass, count })),
  }
}

export interface DurationSeriesSnapshot {
  method: string
  route: string
  // Cumulative counts aligned with DURATION_BUCKETS; the last bucket (+Inf) is `count`.
  buckets: number[]
  sum: number
  count: number
}

// Sorted by method, then route, so the exposition text is deterministic.
export function requestDurations(): DurationSeriesSnapshot[] {
  return [...durations.values()]
    .sort((left, right) => left.method < right.method ? -1 : left.method > right.method ? 1
      : left.route < right.route ? -1 : left.route > right.route ? 1 : 0)
    .map(series => ({ method: series.method, route: series.route, buckets: [...series.counts], sum: series.sum, count: series.count }))
}
