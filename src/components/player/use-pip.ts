import { useEffect, useState, type RefObject } from 'react'

// Picture-in-picture: Chrome/Edge/Safari desktop and Android Chrome. The
// floating window plays even when the tab is hidden, so it is offered
// regardless of offline/online playback.
// Extracted from video-player.tsx; the listener effect keeps the same remount
// deps as the other element-bound effects there.
export function usePip(
  videoRef: RefObject<HTMLVideoElement | null>,
  videoId: string | undefined,
  decodeRetry: number,
  hlsMode: boolean,
  isOfflinePlayback: boolean,
) {
  const [pipActive, setPipActive] = useState(false)
  const pipSupported = typeof document !== 'undefined' && document.pictureInPictureEnabled === true
  // React's types have no pictureinpicture event props; track the state with
  // native listeners bound to the current element (same remount deps as the
  // other element-bound effects).
  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    const enter = () => setPipActive(true)
    const leave = () => setPipActive(false)
    el.addEventListener('enterpictureinpicture', enter)
    el.addEventListener('leavepictureinpicture', leave)
    return () => {
      el.removeEventListener('enterpictureinpicture', enter)
      el.removeEventListener('leavepictureinpicture', leave)
    }
  }, [videoRef, videoId, decodeRetry, hlsMode, isOfflinePlayback])
  const togglePip = async () => {
    const el = videoRef.current
    if (!el) return
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else await el.requestPictureInPicture()
    } catch { /* the element may not have metadata yet; the native button still works */ }
  }
  return { pipActive, pipSupported, togglePip }
}