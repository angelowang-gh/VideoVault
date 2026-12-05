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

  // A member switch while the video is open: the record belongs to someone
  // else from now on. If that member left this video mid-way, their position
  // is offered through the same prompt as on open — the viewer chooses, and
  // nothing is written to the record until they do. Playback is wound to the
  // start first, so "start from beginning" means it even mid-playback. A
  // member with nothing to resume keeps the video exactly where it is — unless
  // a prompt is already up: that one belongs to the previous member, and its
  // position must never land in this record, so it comes down and the video
  // starts the way it would have for this member on open.
  // Answers whether a prompt is up.
  const offerResume = (watch: WatchState | null | undefined): boolean => {
    const held = resumePendingRef.current
    if (!(watch && !watch.watched && watch.position >= 15)) {
      if (held) startFromBeginning()
      return false
    }
    resumePendingRef.current = true
    setResumeInfo({ position: watch.position, duration: watch.duration })
    const el = videoRef.current
    if (!el) return true
    el.pause()
    try { el.currentTime = 0 } catch { /* metadata not ready */ }
    return true
  }

  return { resumeInfo, resumePendingRef, resumePlayback, startFromBeginning, offerResume }
}