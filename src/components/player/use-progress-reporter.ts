import { useEffect, type RefObject } from 'react'
import { api } from '@/lib/api'

// The playback clock: persists position while a video plays. Three save paths
// share one guard — a periodic throttle while playing, an immediate save on
// pause and on tab-hide, and a keepalive ping on pagehide (sendBeacon-shaped,
// for closing the tab or leaving the route). The <video> element is remounted
// whenever its key changes — decode retry or quality-tier switch — so the
// deps must track that same identity: otherwise the interval, the pause
// listener and the keepalive handlers stay bound to the detached element and
// progress silently stops saving after the switch.
export interface ProgressReporterOptions {
  // React 19's useRef<T>(null) is RefObject<T | null>; the hook already
  // checks videoRef.current before touching the element.
  videoRef: RefObject<HTMLVideoElement | null>
  videoId: string | undefined
  decodeRetry: number
  hlsMode: boolean
  // While the resume prompt is up the viewer has not chosen where to start;
  // a save now would overwrite the stored position with the element's.
  resumePendingRef: RefObject<boolean>
  saveProgress: (videoId: string, position: number, duration: number, meta?: { session: string; seq: number }) => Promise<void>
  // One playback session per mounted player, with a monotonically increasing
  // seq on every report. The server uses it to drop a late report (tab wake,
  // buffered tunnel) that would otherwise drag progress backwards. The refs
  // are shared with the Cast reporter, which reports through the same session.
  sessionRef: { current: string }
  nextSeq: () => number
}

export function useProgressReporter({
  videoRef, videoId, decodeRetry, hlsMode, resumePendingRef, saveProgress, sessionRef, nextSeq,
}: ProgressReporterOptions): void {
  useEffect(() => {
    const currentId = videoId
    const el = videoRef.current
    if (!el || !currentId) return
    let lastSaved = 0
    const save = (mode: 'throttled' | 'now' | 'keepalive') => {
      // Never overwrite the stored position while the resume prompt is pending.
      if (resumePendingRef.current) return
      if (!el.duration || Number.isNaN(el.duration) || el.currentTime <= 0) return
      if (mode === 'throttled' && Date.now() - lastSaved < 4500) return
      lastSaved = Date.now()
      const meta = { session: sessionRef.current, seq: nextSeq() }
      if (mode === 'keepalive') {
        api.saveProgressKeepalive(currentId, el.currentTime, el.duration, meta)
      } else {
        saveProgress(currentId, el.currentTime, el.duration, meta).catch(() => {})
      }
    }
    const timer = setInterval(() => {
      if (!el.paused && !el.ended) save('throttled')
    }, 5000)
    const onPause = () => save('now')
    const onHide = () => save('keepalive')
    const onVisibility = () => { if (document.hidden) save('now') }
    el.addEventListener('pause', onPause)
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      el.removeEventListener('pause', onPause)
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onVisibility)
      onHide()
    }
  }, [videoId, saveProgress, decodeRetry, hlsMode, resumePendingRef, videoRef, sessionRef, nextSeq])
}
