import { useCallback, useEffect, useRef, useState } from 'react'
import { api, getHlsManifestUrl } from '@/lib/api'
import { pickInitialQuality } from '@/lib/quality-pick'
import { usePoll } from '@/lib/use-poll'
import type { HlsTranscodeStatus } from '@/lib/types'

// The server encodes every tier in one run and publishes a master playlist, so
// hls.js does the adapting: it measures the buffer and switches variants while
// playback continues. Manual tiers pin a level instead of reloading the stream,
// which is what makes a switch seamless. "Auto" is hls.js' own ABR, with the
// connection-based pick only choosing the first fragment.
//
// Levels are addressed by their real height: the server trims the ladder per
// source (a 480p file may publish a single 854x480 rung, a software encoder
// only two), so a fixed 1080/720/480 list would offer levels that do not exist.

// Minimal shape of the hls.js instance this hook touches; the module is loaded
// lazily, so importing its class type here would pull it into the main bundle.
interface HlsHandle {
  currentLevel: number
  startLevel: number
  levels: Array<{ height: number }>
  destroy: () => void
}

// Index of the highest level at or below `height`, falling back to the lowest.
function levelIndexForHeight(levels: Array<{ height: number }>, height: number): number {
  let best = -1
  for (let index = 0; index < levels.length; index += 1) {
    const levelHeight = levels[index].height
    if (levelHeight > 0 && levelHeight <= height && (best < 0 || levelHeight > levels[best].height)) best = index
  }
  return best >= 0 ? best : Math.max(0, levels.length - 1)
}

export function useHlsPlayback(
  videoId: string | undefined,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  onUnplayable: () => void,
  sourceHeight?: number,
) {
  const [hlsMode, setHlsMode] = useState(false)
  // Heights of the levels actually published by the master playlist.
  const [levels, setLevels] = useState<number[]>([])
  const [quality, setQualityState] = useState(720)
  const [auto, setAuto] = useState(true)
  // The refs mirror the state so start()/setQuality() in one event handler see
  // the same value without waiting for a re-render.
  const autoRef = useRef(true)
  const qualityRef = useRef(720)
  // Kept for the retarget effect: the level list only changes on manifest parse.
  const levelsRef = useRef<Array<{ height: number }>>([])
  // Audio stream ordinal mapped by the server-side transcode. Switching tracks
  // means a different ffmpeg mapping, so it gets its own cache and reload.
  const [audio, setAudioState] = useState(0)
  const [hlsStatus, setHlsStatus] = useState<HlsTranscodeStatus | null>(null)
  // The tier hls.js is actually playing right now. Under Auto it moves as ABR
  // reacts to the buffer, so the menu can show "Auto · 720p" instead of only
  // the tier the session started on.
  const [activeTier, setActiveTier] = useState<number | null>(null)
  // The server's reason for the last transcode failure (cooldown text rides
  // along in the status), shown in the decode-failure panel so a corrupt
  // source is explained instead of silently bouncing back.
  const [lastError, setLastError] = useState<string | null>(null)
  const onUnplayableRef = useRef(onUnplayable)
  onUnplayableRef.current = onUnplayable
  // Only an audio switch reloads the stream (a different ffmpeg mapping); this
  // resumes at the moment of the switch instead of restarting from zero.
  const pendingSeekRef = useRef<number | null>(null)
  // The live hls.js instance, so a quality change can retarget it in place.
  const hlsRef = useRef<HlsHandle | null>(null)

  const markUnplayable = useCallback(() => {
    setHlsMode(false)
    onUnplayableRef.current()
  }, [])

  // A new video starts in native mode at the automatic tier again.
  useEffect(() => {
    setHlsMode(false)
    autoRef.current = true
    setAuto(true)
    qualityRef.current = 720
    setQualityState(720)
    setLevels([])
    levelsRef.current = []
    setAudioState(0)
    setHlsStatus(null)
    setActiveTier(null)
    setLastError(null)
  }, [videoId])

  // Live-transcode status: drives the progress chip, and the polling itself is
  // what keeps the server-side transcode alive (it stops when nobody watches).
  // One job per (video, audio track) now, so the tier is not part of the key.
  const [hlsSettled, setHlsSettled] = useState(false)
  useEffect(() => { setHlsSettled(false) }, [hlsMode, videoId, audio])
  useEffect(() => { if (!hlsMode || !videoId) setHlsStatus(null) }, [hlsMode, videoId])

  const pollHlsStatus = () => {
    if (!hlsMode || !videoId) return
    api.getHlsStatus(videoId, undefined, audio)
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

  // Attach hls.js once the ladder exists. The first manifest fetch both starts
  // the server-side transcode and waits for the first segment, so hls.js
  // receives a playable master instead of an empty live manifest it would have
  // to stall and retry on. Re-runs only when the audio track changes.
  useEffect(() => {
    if (!hlsMode || !videoId) return
    const el = videoRef.current
    if (!el) return
    let cancelled = false
    let instance: HlsHandle | null = null
    const manifestUrl = getHlsManifestUrl(videoId, audio)
    // The level list is only known after parsing the master, so the initial
    // pick is resolved there (see MANIFEST_PARSED) instead of guessed here.
    const startLevel = -1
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
        // startLevel only decides the first fragment; from then on hls.js
        // adapts on its own. A manual tier is pinned right after parsing.
        const hls = new Hls({
          enableWorker: true,
          backBufferLength: 30,
          startLevel: startLevel >= 0 ? startLevel : -1,
        })
        instance = hls
        hlsRef.current = hls
        hls.loadSource(manifestUrl)
        hls.attachMedia(el)
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          const published = hls.levels.map(level => ({ height: level.height }))
          levelsRef.current = published
          setLevels(published.map(level => level.height).filter(height => height > 0))
          // A manual pick pins its level; Auto only steers the first fragment
          // and then hands control to ABR.
          if (autoRef.current) hls.startLevel = levelIndexForHeight(published, qualityRef.current)
          else hls.currentLevel = levelIndexForHeight(published, qualityRef.current)
          resumeFromPendingSeek()
          el.play().catch(() => {})
        })
        hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          const height = hls.levels[data.level]?.height
          if (height) setActiveTier(height)
        })
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return
          // Any fatal stream error funnels back to the decode-failure panel,
          // which offers another transcode attempt plus the system player.
          hls.destroy()
          instance = null
          hlsRef.current = null
          markUnplayable()
        })
      } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari plays the master natively and adapts by itself; the manual
        // tier menu cannot pin a level there.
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
      if (hlsRef.current === instance) hlsRef.current = null
      instance?.destroy()
    }
    // `quality` is intentionally absent: switching tiers retargets the live
    // instance in the effect below instead of reloading the stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hlsMode, videoId, audio, videoRef, markUnplayable])

  // Retarget the running instance when the viewer picks a level (or Auto).
  useEffect(() => {
    const hls = hlsRef.current
    if (!hls) return
    if (auto) {
      hls.currentLevel = -1
      return
    }
    hls.currentLevel = levelIndexForHeight(levelsRef.current, quality)
  }, [auto, quality])

  const pickAutoQuality = useCallback((): number => {
    const connection = (navigator as Navigator & { connection?: { downlink?: number } }).connection
    return Number(pickInitialQuality(sourceHeight, connection?.downlink))
  }, [sourceHeight])

  const start = useCallback(() => {
    setLastError(null)
    // A decode-failure retry or a first HLS start honours the automatic pick;
    // a manual tier chosen earlier set autoRef to false and is left alone.
    if (autoRef.current) {
      const initial = pickAutoQuality()
      qualityRef.current = initial
      setQualityState(initial)
    }
    setHlsMode(true)
  }, [pickAutoQuality])
  const stop = useCallback(() => {
    setHlsMode(false)
    pendingSeekRef.current = null
  }, [])
  // No seek needed for a tier change any more: hls.js switches variants at the
  // current position. `seekFrom` is kept for the audio path only.
  const setQuality = useCallback((next: number | 'auto') => {
    if (next === 'auto') {
      autoRef.current = true
      setAuto(true)
      const initial = pickAutoQuality()
      qualityRef.current = initial
      setQualityState(initial)
      // Keep showing the last real level until ABR reports the next one.
      return
    }
    autoRef.current = false
    setAuto(false)
    qualityRef.current = next
    setQualityState(next)
    setActiveTier(next)
  }, [pickAutoQuality])
  // Audio switching restarts the transcode on the same ladder; the position is
  // carried over exactly like a reload.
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
    levels,
    activeTier,
    audio,
    start,
    stop,
    setQuality,
    setAudio,
  }
}
