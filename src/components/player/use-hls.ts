import { useCallback, useEffect, useRef, useState } from 'react'
import { api, getHlsManifestUrl } from '@/lib/api'
import { pickInitialQuality } from '@/lib/quality-pick'
import { usePoll } from '@/lib/use-poll'
import type { HlsQuality, HlsTranscodeStatus } from '@/lib/types'

// On-the-fly HLS playback for codecs the browser cannot decode — and for any
// video the viewer pins to a lower manual quality tier. The hook owns the mode
// flag, the selected tier (each tier is a separate server-side transcode with
// its own cache), the live status (whose polling also keeps the server-side
// transcode alive — it stops when nobody watches) and the hls.js attachment.
// `onUnplayable` funnels every fatal path back to the decode-failure panel,
// which offers another transcode attempt plus the system player.
export function useHlsPlayback(
  videoId: string | undefined,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  onUnplayable: () => void,
  sourceHeight?: number,
) {
  const [hlsMode, setHlsMode] = useState(false)
  const [quality, setQualityState] = useState<HlsQuality>('1080')
  // "Auto" picks the first tier from the connection speed once per start. The
  // tier itself is a real single-bitrate transcode, so this is not per-segment
  // ABR — it removes the slow first segment on weak links, which is the part
  // viewers actually feel.
  const [auto, setAuto] = useState(true)
  // The ref mirrors the state so start()/setQuality() in one event handler see
  // the same value without waiting for a re-render.
  const autoRef = useRef(true)
  // Audio stream ordinal mapped by the server-side transcode. Switching tracks
  // means a different ffmpeg mapping, so it gets its own cache tier and reload.
  const [audio, setAudioState] = useState(0)
  const [hlsStatus, setHlsStatus] = useState<HlsTranscodeStatus | null>(null)
  // The server's reason for the last transcode failure (cooldown text rides
  // along in the status), shown in the decode-failure panel so a corrupt
  // source is explained instead of silently bouncing back.
  const [lastError, setLastError] = useState<string | null>(null)
  const onUnplayableRef = useRef(onUnplayable)
  onUnplayableRef.current = onUnplayable
  // Switching tiers reloads the stream; this resumes at the moment of the
  // switch instead of restarting from zero.
  const pendingSeekRef = useRef<number | null>(null)

  const markUnplayable = useCallback(() => {
    setHlsMode(false)
    onUnplayableRef.current()
  }, [])

  // A new video starts in native mode at the automatic tier again.
  useEffect(() => {
    setHlsMode(false)
    autoRef.current = true
    setAuto(true)
    setQualityState('1080')
    setAudioState(0)
    setHlsStatus(null)
    setLastError(null)
  }, [videoId])

  // Live-transcode status: drives the progress chip, and the polling itself is
  // what keeps the server-side transcode alive (it stops when nobody watches).
  // Keeps the status poll alive only until the transcode reports done; once
  // settled there is nothing left to watch.
  const [hlsSettled, setHlsSettled] = useState(false)
  useEffect(() => { setHlsSettled(false) }, [hlsMode, videoId, quality, audio])
  useEffect(() => { if (!hlsMode || !videoId) setHlsStatus(null) }, [hlsMode, videoId])

  const pollHlsStatus = () => {
    if (!hlsMode || !videoId) return
    api.getHlsStatus(videoId, quality, audio)
      .then(s => {
        setHlsStatus(s)
        if (s.done) setHlsSettled(true)
        if (s.error) {
          setLastError(s.error)
          markUnplayable()
        }
      })
      .catch(() => {})
  }
  usePoll(pollHlsStatus, 1000, {
    enabled: hlsMode && !!videoId && !hlsSettled,
    // This poll is also the keepalive: the server abandons a transcode after
    // ~90s without a status request. A hidden tab still plays audio, so the
    // poll may only stop once the element is actually paused.
    pauseWhenHidden: () => videoRef.current?.paused !== false,
  })

  // Attach hls.js once the transcode stream exists. The first manifest fetch
  // both starts the server-side transcode and waits for the first segment, so
  // hls.js receives an immediately playable playlist instead of an empty live
  // manifest it would have to stall and retry on. Re-runs on tier switches:
  // the old instance is destroyed and the new tier's manifest takes over.
  useEffect(() => {
    if (!hlsMode || !videoId) return
    const el = videoRef.current
    if (!el) return
    let cancelled = false
    let instance: { destroy: () => void } | null = null
    const manifestUrl = getHlsManifestUrl(videoId, quality, audio)
    void (async () => {
      let streamReady = false
      let failureDetail: string | null = null
      try {
        const probe = await fetch(manifestUrl)
        streamReady = probe.ok
        if (!probe.ok) {
          try { failureDetail = (await probe.json())?.error ?? null } catch { /* not JSON */ }
        }
      } catch { /* server unreachable — handled below */ }
      if (cancelled) return
      if (!streamReady) {
        if (failureDetail) setLastError(failureDetail)
        markUnplayable()
        return
      }
      const { default: Hls } = await import('hls.js')
      if (cancelled) return
      const resumeFromPendingSeek = () => {
        if (pendingSeekRef.current != null) {
          try { el.currentTime = pendingSeekRef.current } catch { /* element not seekable yet */ }
          pendingSeekRef.current = null
        }
      }
      if (Hls.isSupported()) {
        const hls = new Hls({ enableWorker: true, backBufferLength: 30 })
        instance = hls
        hls.loadSource(manifestUrl)
        hls.attachMedia(el)
        hls.on(Hls.Events.MANIFEST_PARSED, () => { resumeFromPendingSeek(); el.play().catch(() => {}) })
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
        const start = () => { resumeFromPendingSeek(); el.play().catch(() => {}) }
        if (el.readyState >= 1) start()
        else el.addEventListener('loadedmetadata', start, { once: true })
        el.src = manifestUrl
      } else {
        markUnplayable()
      }
    })()
    return () => {
      cancelled = true
      instance?.destroy()
    }
  }, [hlsMode, videoId, quality, audio, videoRef, markUnplayable])

  const pickAutoQuality = useCallback((): HlsQuality => {
    const connection = (navigator as Navigator & { connection?: { downlink?: number } }).connection
    return pickInitialQuality(sourceHeight, connection?.downlink)
  }, [sourceHeight])

  const start = useCallback(() => {
    setLastError(null)
    // A decode-failure retry or a first HLS start honours the automatic pick;
    // a manual tier chosen earlier set autoRef to false and is left alone.
    if (autoRef.current) setQualityState(pickAutoQuality())
    setHlsMode(true)
  }, [pickAutoQuality])
  const stop = useCallback(() => {
    setHlsMode(false)
    pendingSeekRef.current = null
  }, [])
  // `seekFrom` keeps the viewer's position across the tier switch.
  const setQuality = useCallback((next: HlsQuality | 'auto', seekFrom?: number) => {
    pendingSeekRef.current = seekFrom ?? null
    if (next === 'auto') {
      autoRef.current = true
      setAuto(true)
      setQualityState(pickAutoQuality())
      return
    }
    autoRef.current = false
    setAuto(false)
    setQualityState(next)
  }, [pickAutoQuality])
  // Audio switching restarts the transcode on the same tier; the position is
  // carried over exactly like a tier switch.
  const setAudio = useCallback((next: number, seekFrom?: number) => {
    pendingSeekRef.current = seekFrom ?? null
    setAudioState(next)
  }, [])

  return {
    hlsMode,
    hlsStatus,
    lastError,
    quality,
    auto,
    audio,
    start,
    stop,
    setQuality,
    setAudio,
  }
}
