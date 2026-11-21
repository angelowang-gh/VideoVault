// In-process request counters for /api/metrics.
//
// Only the status class is counted, not the route: a per-path label set grows
// with video ids and query strings and would turn a scraper into a memory leak.
// The counters reset with the process, which is what a Prometheus scrape of a
// counter (not a gauge) expects.
const statusCounts = new Map<number, number>()
// Total requests seen by the middleware, including the ones the host/auth
// gates rejected — those are exactly the numbers an operator wants.
let totalRequests = 0

export function recordRequest(statusCode: number): void {
  totalRequests += 1
  const statusClass = Math.floor(statusCode / 100)
  statusCounts.set(statusClass, (statusCounts.get(statusClass) ?? 0) + 1)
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
