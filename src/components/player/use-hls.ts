import { useCallback, useEffect, useRef, useState } from 'react'
import { api, getHlsManifestUrl } from '@/lib/api'
import type { HlsTranscodeStatus } from '@/lib/types'

// On-the-fly HLS playback for codecs the browser cannot decode. The hook owns
// the mode flag, the live status (whose polling also keeps the server-side
// transcode alive — it stops when nobody watches) and the hls.js attachment.
// `onUnplayable` funnels every fatal path back to the decode-failure panel,
// which offers another transcode attempt plus the system player.
export function useHlsPlayback(
  videoId: string | undefined,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  onUnplayable: () => void,
) {
  const [hlsMode, setHlsMode] = useState(false)
  const [hlsStatus, setHlsStatus] = useState<HlsTranscodeStatus | null>(null)
  const onUnplayableRef = useRef(onUnplayable)
  onUnplayableRef.current = onUnplayable

  const markUnplayable = useCallback(() => {
    setHlsMode(false)
    onUnplayableRef.current()
  }, [])

  // A new video starts in native mode again.
  useEffect(() => {
    setHlsMode(false)
    setHlsStatus(null)
  }, [videoId])

  // Live-transcode status: drives the progress chip, and the polling itself is
  // what keeps the server-side transcode alive (it stops when nobody watches).
  useEffect(() => {
    if (!hlsMode || !videoId) { setHlsStatus(null); return }
    let stopped = false
    let timer: number | null = null
    const poll = () => {
      api.getHlsStatus(videoId)
        .then(s => {
          if (stopped) return
          setHlsStatus(s)
          if (s.done && timer !== null) { clearInterval(timer); timer = null }
          if (s.error) markUnplayable()
        })
        .catch(() => {})
    }
    poll()
    timer = window.setInterval(poll, 1000)
    return () => { stopped = true; if (timer !== null) clearInterval(timer) }
  }, [hlsMode, videoId, markUnplayable])

  // Attach hls.js once the transcode stream exists. The first manifest fetch
  // both starts the server-side transcode and waits for the first segment, so
  // hls.js receives an immediately playable playlist instead of an empty live
  // manifest it would have to stall and retry on.
  useEffect(() => {
    if (!hlsMode || !videoId) return
    const el = videoRef.current
    if (!el) return
    let cancelled = false
    let instance: { destroy: () => void } | null = null
    const manifestUrl = getHlsManifestUrl(videoId)
    void (async () => {
      let streamReady = false
      try {
        const probe = await fetch(manifestUrl)
        streamReady = probe.ok
      } catch { /* server unreachable — handled below */ }
      if (cancelled) return
      if (!streamReady) {
        markUnplayable()
        return
      }
      const { default: Hls } = await import('hls.js')
      if (cancelled) return
      if (Hls.isSupported()) {
        const hls = new Hls({ enableWorker: true, backBufferLength: 30 })
        instance = hls
        hls.loadSource(manifestUrl)
        hls.attachMedia(el)
        hls.on(Hls.Events.MANIFEST_PARSED, () => { el.play().catch(() => {}) })
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return
          // Any fatal stream error funnels back to the decode-failure panel,
          // which offers another transcode attempt plus the system player.
          hls.destroy()
          instance = null
          markUnplayable()
        })
      } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari plays HLS natively.
        el.src = manifestUrl
        el.play().catch(() => {})
      } else {
        markUnplayable()
      }
    })()
    return () => {
      cancelled = true
      instance?.destroy()
    }
  }, [hlsMode, videoId, videoRef, markUnplayable])

  return {
    hlsMode,
    hlsStatus,
    start: useCallback(() => setHlsMode(true), []),
    stop: useCallback(() => setHlsMode(false), []),
  }
}
