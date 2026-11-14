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
    for (const [videoId, subscribers] of listeners) {
      api.getRemuxProgress(videoId).then(progress => {
        latest.set(videoId, progress)
        for (const listener of subscribers) listener(progress)
      }).catch(() => { /* retry on the next tick */ })
    }
  }, 1000)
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
    if (current.size === 0) listeners.delete(videoId)
    stopWhenIdle()
  }
}
