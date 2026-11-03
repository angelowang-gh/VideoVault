import { useEffect, useRef } from 'react'

export interface UsePollOptions {
  // Skip scheduling entirely while false (nothing to watch yet, or the work
  // already settled). Changing it restarts the cadence.
  enabled?: boolean
  // Run once immediately; the first scheduled tick follows `intervalMs` later.
  // Default true — every caller today polls on mount to avoid a blank frame.
  immediate?: boolean
  // The point of this hook: a hidden tab stops requesting. Defaults to true.
  // Pass a predicate for polls that double as a server-side keepalive — the
  // HLS status poll is what stops the server abandoning an idle transcode, so
  // it has to keep running while audio still plays in a hidden tab.
  pauseWhenHidden?: boolean | (() => boolean)
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

/**
 * Polling with a visibility pause.
 *
 * Nine places in the app poll the server on a timer (conversion progress, HLS
 * status, cache rebuild, face engine, merge suggestions...). Left alone they
 * keep firing from background tabs: a NAS-hosted library with a few tabs open
 * pays for dozens of requests a minute nobody ever looks at, and the server
 * log fills with them. This centralises the "is anyone watching?" decision
 * instead of asking each call site to remember.
 *
 * The callback is held in a ref, so callers pass a fresh closure every render
 * without restarting the timer. Returning to the foreground triggers an
 * immediate catch-up tick, then resumes the normal cadence — a background tab
 * that comes back must not sit on stale progress for another full interval.
 */
export function usePoll(
  fn: () => void | Promise<void>,
  intervalMs: number,
  options: UsePollOptions = {},
): void {
  const { enabled = true, immediate = true, pauseWhenHidden = true } = options
  // Held in refs: callers pass a fresh closure every render, and putting them
  // in the effect deps would restart the timer (and re-fire the immediate
  // tick) on every render.
  const fnRef = useRef(fn)
  useEffect(() => { fnRef.current = fn }, [fn])
  const pauseRef = useRef(pauseWhenHidden)
  useEffect(() => { pauseRef.current = pauseWhenHidden }, [pauseWhenHidden])

  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const clear = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }

    const tick = async () => {
      if (disposed) return
      try {
        // One failed request must not kill the loop: every caller already
        // swallows its own errors, this only guards against a throw escaping.
        await fnRef.current()
      } catch { /* keep polling */ }
      // A request that overlapped the tab going hidden must not re-arm the
      // timer behind the visibility handler's back.
      if (!disposed && !timer && !(isHidden() && shouldPause())) schedule()
    }
    // Chained, not fixed-interval: a slow response pushes the next one out
    // instead of stacking requests.
    const schedule = () => {
      clear()
      timer = setTimeout(() => { timer = undefined; void tick() }, intervalMs)
    }

    const shouldPause = () => {
      const rule = pauseRef.current
      if (rule === false) return false
      if (typeof rule === 'function') return rule() === true
      return true
    }

    const onVisibilityChange = () => {
      if (!isHidden()) {
        // Foreground again: catch up now rather than waiting out the interval.
        clear()
        void tick()
        return
      }
      if (shouldPause()) clear()
    }

    const hasDom = typeof document !== 'undefined'
    if (hasDom) document.addEventListener('visibilitychange', onVisibilityChange)
    if (!isHidden() || !shouldPause()) {
      if (immediate) void tick()
      else schedule()
    }
    return () => {
      disposed = true
      clear()
      if (hasDom) document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [intervalMs, enabled, immediate])
}

/**
 * Sleep that does not count while the tab is hidden. For polling loops that
 * own their own attempt budget (bounded retry loops) and cannot be expressed
 * as a fixed interval.
 */
export function deferWhileHidden(delayMs: number): Promise<void> {
  return new Promise(resolve => {
    const start = Date.now()
    // Poll visibility with a plain timer instead of a listener: the caller may
    // unmount while hidden (the bounded loop checks its own cancel flag), and
    // a listener left attached would outlive it. No requests happen here.
    const check = () => {
      const waited = Date.now() - start
      if (isHidden() && waited < 10 * 60_000) {
        setTimeout(check, 1000)
        return
      }
      // Come back to the foreground: wait out the remainder of the interval.
      setTimeout(resolve, Math.max(0, Math.min(delayMs, delayMs - waited)))
    }
    check()
  })
}
