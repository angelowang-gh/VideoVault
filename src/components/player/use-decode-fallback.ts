import { useCallback, useEffect, useRef, useState } from 'react'
import { subscribeRemuxProgress } from '@/lib/remux-progress'
import type { ConvertSettings } from '@/lib/types'

// True when the server has no usable hardware encoder, so a live transcode runs
// on libx264. Mirrors the fallback rule the settings page shows: an explicit
// hardware pick that probed unavailable also ends up on software. Exported for
// the page, which owns the settings fetch — it waits on the HLS mode flag,
// which itself needs this hook's failure marker first.
export function usesSoftwareEncoder(settings: ConvertSettings | null): boolean {
  if (!settings) return false
  if (settings.encoder === 'libx264') return true
  const hardware = settings.encoders.filter(entry => entry.id !== 'libx264')
  if (settings.encoder === 'auto') return hardware.every(entry => entry.available !== true)
  const chosen = hardware.find(entry => entry.id === settings.encoder)
  return chosen ? chosen.available === false : false
}

// The decode-failure capability: the browser cannot decode every container or
// codec the library indexes (HEVC, AVI, WMV...). The escalation ladder is —
// native element → one automatic lossless remux → this panel (live transcode
// or the OS player). The ref beside the state is checked synchronously at the
// top of the element's onError: the fallback panel remounts the <video> with a
// fresh key, and that fresh element would error again and start a remux that
// is guaranteed to fail the same way.
export function useDecodeFallback({ videoId }: { videoId: string | undefined }) {
  const [decodeFailed, setDecodeFailed] = useState(false)
  const decodeFailedRef = useRef(false)
  const markDecodeFailed = useCallback(() => {
    decodeFailedRef.current = true
    setDecodeFailed(true)
  }, [])
  const clearDecodeFailed = useCallback(() => {
    decodeFailedRef.current = false
    setDecodeFailed(false)
  }, [])
  const [decodeRetry, setDecodeRetry] = useState(0)
  // First error: one automatic retry through the server's lossless MP4 remux
  // (FLV/MKV/AVI wrappers whose streams the browser actually understands).
  // Only a remuxed stream that still fails raises the fallback panel.
  const [useRemux, setUseRemux] = useState(false)
  const [remuxing, setRemuxing] = useState(false)
  const [remuxStatus, setRemuxStatus] = useState<{ percent: number; speed: number | null } | null>(null)

  // A new video starts the ladder from the top.
  useEffect(() => {
    clearDecodeFailed()
    setDecodeRetry(0)
    setUseRemux(false)
    setRemuxing(false)
    setRemuxStatus(null)
  }, [videoId, clearDecodeFailed])

  // Live feedback while the server converts the container. Subscribing to the
  // shared progress multiplexer keeps this page on the same single timer and
  // request stream as the converting cards; a page-local 1s poll would be a
  // second implementation of the same protocol, free to drift from the first.
  useEffect(() => {
    if (!remuxing || !videoId) {
      setRemuxStatus(null)
      return
    }
    return subscribeRemuxProgress(videoId, progress => {
      setRemuxStatus({ percent: progress.percent, speed: progress.speed })
    })
  }, [remuxing, videoId])

  return {
    decodeFailed,
    decodeFailedRef,
    decodeRetry,
    setDecodeRetry,
    useRemux,
    setUseRemux,
    remuxing,
    setRemuxing,
    remuxStatus,
    markDecodeFailed,
    clearDecodeFailed,
  }
}
