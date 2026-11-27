import { useEffect, useRef, useState } from 'react'
import type { NavigateFunction } from 'react-router-dom'
import type { VideoFile } from '@/lib/types'

export const AUTO_NEXT_SECONDS = 10

// Auto-advance in a collection/series context: the next item counts down on
// the end screen until played or cancelled. Extracted from video-player.tsx;
// the once-registered keydown handler reaches the cancel/play closures through
// the refs returned here, exactly as before.
export function useUpNext(opts: {
  contextQuery: string
  navigate: NavigateFunction
  // Runs when the viewer dismisses the countdown: the page shows its
  // similarity-ranked picks instead (same deep-link caveat as before — the
  // caller resolves the current video, not the loaded store window).
  onCancelled: () => void
}) {
  const { contextQuery, navigate } = opts
  const [upNext, setUpNext] = useState<VideoFile | null>(null)
  const [countdown, setCountdown] = useState(AUTO_NEXT_SECONDS)

  const cancelledRef = useRef(opts.onCancelled)
  cancelledRef.current = opts.onCancelled
  const cancelUpNext = () => {
    setUpNext(null)
    cancelledRef.current()
  }
  const cancelUpNextRef = useRef(cancelUpNext)
  cancelUpNextRef.current = cancelUpNext

  // The up-next overlay must stay reachable from the once-registered handler.
  const upNextRef = useRef<VideoFile | null>(null)
  upNextRef.current = upNext

  const playUpNextNow = () => {
    if (!upNext) return
    navigate(`/video/${upNext.id}${contextQuery}`)
  }
  const playUpNextNowRef = useRef(playUpNextNow)
  playUpNextNowRef.current = playUpNextNow

  useEffect(() => {
    if (!upNext) return
    setCountdown(AUTO_NEXT_SECONDS)
    const timer = setInterval(() => {
      // A countdown that keeps ticking in a hidden tab jumps to the next video
      // without anyone watching. It resumes when the tab comes back.
      if (typeof document !== 'undefined' && document.hidden) return
      setCountdown(c => (c <= 1 ? (clearInterval(timer), 0) : c - 1))
    }, 1000)
    return () => clearInterval(timer)
  }, [upNext])

  useEffect(() => {
    if (!upNext || countdown > 0) return
    navigate(`/video/${upNext.id}${contextQuery}`)
  }, [upNext, countdown, contextQuery, navigate])

  return {
    upNext, setUpNext, countdown,
    cancelUpNext, cancelUpNextRef, upNextRef,
    playUpNextNow, playUpNextNowRef,
  }
}