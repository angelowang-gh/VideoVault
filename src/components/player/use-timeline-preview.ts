import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject, MouseEvent as ReactMouseEvent } from 'react'
import { api } from '@/lib/api'
import type { VideoShot } from '@/lib/types'
import { rememberShotsList } from '@/lib/shots-session-cache'

/* ── Timeline hover preview + chapter times ── */

// Shots are shared with the grid hover preview through the session list
// cache; the promise cache additionally collapses concurrent fetches per
// video. Only a load that produced a list stays in it — a miss is forgotten
// at once, so reopening the video asks again.
const playerShotsCache = new Map<string, Promise<VideoShot[] | null>>()

function getShots(videoId: string): Promise<VideoShot[] | null> {
  let job = playerShotsCache.get(videoId)
  if (!job) {
    job = api.getVideoShots(videoId)
      .then(result => (result.shots.length > 0 ? result.shots : null))
      .catch(() => null)
      .then(shots => {
        if (shots) rememberShotsList(videoId, shots)
        else playerShotsCache.delete(videoId)
        return shots
      })
    playerShotsCache.set(videoId, job)
  }
  return job
}

// Nearest captured shot for a hover position; times are sorted ascending.
function nearestShot(shots: VideoShot[], time: number): VideoShot | null {
  if (!shots.length) return null
  let lo = 0
  let hi = shots.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (shots[mid].time < time) lo = mid + 1
    else hi = mid
  }
  const upper = shots[lo]
  const lower = shots[lo > 0 ? lo - 1 : 0]
  return Math.abs(lower.time - time) <= Math.abs(upper.time - time) ? lower : upper
}

// Owns the captured shots of the current video: the hover bubble above the
// native control strip (with a dwell delay so brushing the pause button never
// summons it) and the chapter times derived from the shot cuts.
// `offlineChapterTimes` switches the hook into offline mode: the cached
// chapter list replaces the shots fetch entirely (hover previews need shot
// images, which do not exist offline), and the chapter menu keeps working.
export function useTimelinePreview(
  videoId: string | undefined,
  videoRef: RefObject<HTMLVideoElement | null>,
  offlineChapterTimes?: number[] | null,
) {
  // Timeline hover preview: shots resolve lazily per video and stay hidden
  // while they load or when the video has none.
  const [shots, setShots] = useState<VideoShot[] | null>(null)
  const [hoverPreview, setHoverPreview] = useState<{ time: number; x: number; width: number } | null>(null)
  const hoverDelayTimer = useRef<number | null>(null)

  const clearHoverPreview = () => {
    if (hoverDelayTimer.current !== null) {
      window.clearTimeout(hoverDelayTimer.current)
      hoverDelayTimer.current = null
    }
    setHoverPreview(null)
  }

  useEffect(() => {
    setShots(null)
    setHoverPreview(null)
    if (offlineChapterTimes !== undefined) return
    if (!videoId) return
    let alive = true
    void getShots(videoId).then(result => { if (alive) setShots(result) })
    return () => { alive = false }
  }, [videoId, offlineChapterTimes])

  useEffect(() => () => {
    if (hoverDelayTimer.current !== null) window.clearTimeout(hoverDelayTimer.current)
  }, [videoId])

  // Hovering the native control strip shows the nearest captured shot. The
  // native timeline's exact bounds are not exposed, so the x→time mapping is
  // a heuristic for the Chromium control layout; the tooltip is informational
  // only and never swallows clicks (pointer-events: none).
  const handleTimelineHover = (e: ReactMouseEvent<HTMLVideoElement>) => {
    if (offlineChapterTimes !== undefined) { clearHoverPreview(); return }
    const el = videoRef.current
    if (!el || !el.duration || Number.isNaN(el.duration)) { clearHoverPreview(); return }
    const rect = el.getBoundingClientRect()
    if (e.clientY - rect.top < rect.height - 64) { clearHoverPreview(); return }
    const x = e.clientX - rect.left
    // The left edge of the control strip (play/pause, prev, volume) must stay
    // bubble-free: a preview there sits right on top of the pause button.
    if (x < 80) { clearHoverPreview(); return }
    const insetLeft = Math.min(64, rect.width * 0.05)
    const insetRight = Math.min(190, rect.width * 0.14)
    const fraction = Math.min(1, Math.max(0, (x - insetLeft) / Math.max(1, rect.width - insetLeft - insetRight)))
    const next = { time: fraction * el.duration, x, width: rect.width }
    // Already visible: follow the pointer. Otherwise dwell briefly first, so
    // moving straight to the pause button never summons the bubble.
    if (hoverPreview) setHoverPreview(next)
    else if (hoverDelayTimer.current === null) {
      hoverDelayTimer.current = window.setTimeout(() => {
        hoverDelayTimer.current = null
        setHoverPreview(next)
      }, 350)
    } else {
      // Keep the pending position fresh while the delay runs.
      window.clearTimeout(hoverDelayTimer.current)
      hoverDelayTimer.current = window.setTimeout(() => {
        hoverDelayTimer.current = null
        setHoverPreview(next)
      }, 350)
    }
  }

  // Chapter navigation rides on the (scene-cut) screenshot times.
  const chapterTimes = useMemo(() => {
    if (offlineChapterTimes !== undefined) return [...(offlineChapterTimes ?? [])].sort((a, b) => a - b)
    return (shots ?? []).map(shot => shot.time).sort((a, b) => a - b)
  }, [shots, offlineChapterTimes])
  const hoverShot = hoverPreview && shots ? nearestShot(shots, hoverPreview.time) : null

  const seekToTime = useCallback((time: number) => {
    const el = videoRef.current
    if (!el) return
    try { el.currentTime = time } catch { /* metadata not ready */ }
  }, [videoRef])

  // Jump to the previous/next chapter cut. A "next" must be at least one
  // second ahead (a jump landing exactly on a cut would find itself there);
  // a "previous" before the first cut rewinds to the start.
  const jumpChapter = useCallback((dir: 1 | -1) => {
    const el = videoRef.current
    if (!el || chapterTimes.length === 0) return
    const current = el.currentTime
    if (dir === 1) {
      const next = chapterTimes.find(time => time > current + 1)
      if (next !== undefined) seekToTime(next)
    } else {
      const prev = [...chapterTimes].reverse().find(time => time < current - 1)
      seekToTime(prev ?? 0)
    }
  }, [chapterTimes, seekToTime, videoRef])

  return { chapterTimes, seekToTime, jumpChapter, hoverPreview, hoverShot, handleTimelineHover, clearHoverPreview }
}
