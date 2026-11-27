import { useEffect, useRef, useState, type RefObject } from 'react'
import type { WatchState } from '@/lib/types'

// Resume prompt: pause on load when the video was previously left mid-way.
// Extracted from video-player.tsx. The pending ref is shared with the progress
// saver (it must never overwrite the stored position while the prompt is up)
// and with the playback shortcuts, so it is returned rather than kept private.
export function useResume(
  videoRef: RefObject<HTMLVideoElement | null>,
  videoId: string | undefined,
  watch: WatchState | null | undefined,
) {
  const [resumeInfo, setResumeInfo] = useState<{ position: number; duration: number } | null>(null)
  const resumePendingRef = useRef(false)

  useEffect(() => {
    if (!videoId) return
    // Read the resolved record, not the store window: on a deep link (refresh,
    // bookmark, new tab) the video is the by-id fetch and `videos` does not
    // contain it, so a store lookup silently drops the saved position.
    if (watch && !watch.watched && watch.position >= 15) {
      resumePendingRef.current = true
      setResumeInfo({ position: watch.position, duration: watch.duration })
      videoRef.current?.pause()
    } else {
      resumePendingRef.current = false
      setResumeInfo(null)
    }
    // Runs once per video; the saved position must not reopen after dismissal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId])

  const resumePlayback = () => {
    const el = videoRef.current
    const position = resumeInfo?.position ?? 0
    resumePendingRef.current = false
    setResumeInfo(null)
    if (!el) return
    const seek = () => { el.currentTime = position; el.play().catch(() => {}) }
    if (el.readyState >= 1) seek()
    else el.addEventListener('loadedmetadata', seek, { once: true })
  }

  const startFromBeginning = () => {
    resumePendingRef.current = false
    setResumeInfo(null)
    videoRef.current?.play().catch(() => {})
  }

  return { resumeInfo, resumePendingRef, resumePlayback, startFromBeginning }
}