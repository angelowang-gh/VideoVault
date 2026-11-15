import { api } from './api'

// Conversion progress used to be one 1s poll per converting card. When several
// legacy-codec videos convert (or a batch is running), each card opened its own
// timer and request stream. This module multiplexes all subscribers onto one
// timer and one request per watched video, and stops the timer when nobody is
// watching — including while the tab is hidden.

export interface RemuxProgress {
  percent: number
  speed: number | null
  running: boolean
  done?: boolean
  error?: string
}

type Listener = (progress: RemuxProgress) => void

const listeners = new Map<string, Set<Listener>>()
const latest = new Map<string, RemuxProgress>()
let timer: ReturnType<typeof setInterval> | null = null

function stopWhenIdle(): void {
  if (listeners.size > 0 || timer === null) return
  clearInterval(timer)
  timer = null
}

function ensureTimer(): void {
  if (timer !== null) return
  timer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return
    for (const [videoId] of listeners) {
      api.getRemuxProgress(videoId).then(progress => {
        // The last subscriber may have left while the request was in flight;
        // caching that answer would hand the next subscriber a stale snapshot.
        const subscribers = listeners.get(videoId)
        if (!subscribers) return
        latest.set(videoId, progress)
        for (const listener of subscribers) listener(progress)
      }).catch(() => { /* retry on the next tick */ })
    }
  }, 1000)
}

// A fresh conversion must not inherit the previous run's settled snapshot.
// Clearing on the last unsubscribe covers the normal case; this covers a second
// subscriber (another view of the same video) that kept the entry alive.
export function resetRemuxProgress(videoId: string): void {
  latest.delete(videoId)
}

export function subscribeRemuxProgress(videoId: string, listener: Listener): () => void {
  const subscribers = listeners.get(videoId) ?? new Set<Listener>()
  subscribers.add(listener)
  listeners.set(videoId, subscribers)
  const known = latest.get(videoId)
  if (known) listener(known)
  ensureTimer()
  return () => {
    const current = listeners.get(videoId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) {
      listeners.delete(videoId)
      // A finished run must not be replayed to the next subscriber: a card that
      // starts a second conversion would read the old {running:false} at once,
      // flip out of "converting" and announce a copy that has only just begun.
      latest.delete(videoId)
    }
    stopWhenIdle()
  }
}
