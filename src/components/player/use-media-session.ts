import { useEffect } from 'react'
import { getThumbnailUrl } from '@/lib/api'

export interface MediaSessionVideo {
  id: string
  title: string
}

// Lock-screen / headphone / car-screen control via the Media Session API.
// Without it, backgrounded mobile playback is unreachable except by reopening
// the page: the lock screen shows nothing and the headset buttons do nothing.
// Browsers without the API no-op silently; artwork reuses the same thumbnail
// the Chromecast sender already serves.
export function useMediaSession(
  video: MediaSessionVideo | null,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  elementKey: string,
): void {
  const { id, title } = video ?? { id: '', title: '' }
  // Handlers follow the CURRENT element: the <video> is remounted on decode
  // retry / quality-tier / offline switch (its key), so `elementKey` must join
  // the deps — otherwise the actions would drive a detached element.
  useEffect(() => {
    const session = navigator.mediaSession
    if (!session || !id) return
    session.metadata = new MediaMetadata({
      title,
      artwork: [{ src: getThumbnailUrl(id), sizes: '640x360', type: 'image/jpeg' }],
    })
    const current = () => videoRef.current
    session.setActionHandler('play', () => { void current()?.play().catch(() => {}) })
    session.setActionHandler('pause', () => { current()?.pause() })
    session.setActionHandler('seekbackward', details => {
      const el = current()
      if (el) el.currentTime = Math.max(0, el.currentTime - (details.seekOffset ?? 10))
    })
    session.setActionHandler('seekforward', details => {
      const el = current()
      if (el) el.currentTime = Math.min(el.duration || Number.MAX_SAFE_INTEGER, el.currentTime + (details.seekOffset ?? 10))
    })
    session.setActionHandler('seekto', details => {
      const el = current()
      if (el && details.seekTime !== undefined && Number.isFinite(details.seekTime)) {
        el.currentTime = details.seekTime
      }
    })
    const syncPositionState = () => {
      const el = current()
      if (!el || !session.setPositionState) return
      try {
        session.setPositionState({
          duration: Number.isFinite(el.duration) ? el.duration : 0,
          playbackRate: el.playbackRate,
          position: Math.max(0, el.currentTime),
        })
      } catch { /* the duration briefly goes NaN across source switches */ }
    }
    const el = current()
    el?.addEventListener('timeupdate', syncPositionState)
    syncPositionState()
    return () => {
      for (const action of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto'] as const) {
        try { session.setActionHandler(action, null) } catch { /* unsupported action type */ }
      }
      el?.removeEventListener('timeupdate', syncPositionState)
      session.metadata = null
    }
  }, [id, title, videoRef, elementKey])
}
