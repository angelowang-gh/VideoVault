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
//
// Audio is a rendition group in that same master playlist: every source audio
// stream is encoded next to the video tiers, in the one run, over the same
// segment timeline. Switching tracks is therefore an in-place hls.js operation
// — no reload, no seek, and no second video encode server-side.

// The event names this hook listens to, mirrored from hls.js' Events enum. The
// real instance carries the full API; keeping the surface small here is what
// lets the module stay lazily imported.
const EVENTS = {
  MANIFEST_PARSED: 'hlsManifestParsed',
  AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
  LEVEL_SWITCHED: 'hlsLevelSwitched',
  ERROR: 'hlsError',
} as const

// Minimal shape of the hls.js instance this hook touches; the module is loaded
// lazily, so importing its class type here would pull it into the main bundle.
interface HlsHandle {
  currentLevel: number
  startLevel: number
  levels: Array<{ height: number }>
  audioTracks: Array<{ name?: string; lang?: string }>
  audioTrack: number
  destroy: () => void
  on: (event: string, listener: (event: string, data: { level?: number; fatal?: boolean }) => void) => void
}

interface HlsAudioTrack {
  name?: string
  lang?: string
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

// hls.js lists the renditions in master-playlist order, which is the source's
// `-map 0:a:<n>` order — the same ordinal the audio menu uses. A track without
// a matching index (a master built before the shared ladder, or a rendition
// group hls.js filtered) falls back to the language tag, then to no switch.
function audioIndexForTracks(tracks: HlsAudioTrack[], ordinal: number, language?: string): number {
  if (ordinal < tracks.length) return ordinal
  if (language) {
    const byLanguage = tracks.findIndex(track => track.lang?.toLowerCase() === language.toLowerCase())
    if (byLanguage >= 0) return byLanguage
  }
  return -1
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
  // Audio stream ordinal selected in the menu. The renditions all live in the
  // master playlist now, so this is a selection, not a cache key.
  const [audio, setAudioState] = useState(0)
  // A pick that arrives before MANIFEST_PARSED (the menu is rendered from the
  // server-side track list, the master may still be in flight) is remembered
  // and applied once hls.js knows its renditions.
  const pendingAudioRef = useRef<number | null>(null)
  const audioLanguageRef = useRef<string | undefined>(undefined)
  const [hlsStatus, setHlsStatus] = useState<HlsTranscodeStatus | null>(null)
  // The tier hls.js is actually playing right now. Under Auto it moves as ABR
  // reacts to the buffer, so the menu can show "Auto 路 720p" instead of only
  // the tier the session started on.
  const [activeTier, setActiveTier] = useState<number | null>(null)
  // The server's reason for the last transcode failure (cooldown text rides
  // along in the status), shown in the decode-failure panel so a corrupt
  // source is explained instead of silently bouncing back.
  const [lastError, setLastError] = useState<string | null>(null)
  const onUnplayableRef = useRef(onUnplayable)
  onUnplayableRef.current = onUnplayable
  // Only a source-level reload (a new video) needs the resume position now;
  // audio and quality both switch in place.
  const pendingSeekRef = useRef<number | null>(null)
  // The live hls.js instance, so a quality or audio change can retarget it.
  const hlsRef = useRef<HlsHandle | null>(null)
  // True when the master published more than one audio rendition: the menu can
  // switch tracks in place. Safari's native HLS path cannot, and a single-audio
  // source has nothing to switch to.
  const [audioSwitchable, setAudioSwitchable] = useState(false)
  // True while the element itself is playing the master (Safari's native HLS).
  // hls.js never sets this, so the audio menu can tell "no switch by design"
  // apart from "the rendition list has not parsed yet".
  const [nativeHls, setNativeHls] = useState(false)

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
    pendingAudioRef.current = null
    audioLanguageRef.current = undefined
    setAudioSwitchable(false)
    setHlsStatus(null)
    setActiveTier(null)
    setLastError(null)
  }, [videoId])

  // Live-transcode status: drives the progress chip, and the polling itself is
  // what keeps the server-side transcode alive (it stops when nobody watches).
  // One job per video now, so neither the tier nor the audio track is part of
  // the key.
  const [hlsSettled, setHlsSettled] = useState(false)
  useEffect(() => { setHlsSettled(false) }, [hlsMode, videoId])
  useEffect(() => { if (!hlsMode || !videoId) setHlsStatus(null) }, [hlsMode, videoId])

  const pollHlsStatus = () => {
    if (!hlsMode || !videoId) return
    api.getHlsStatus(videoId)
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
  // to stall and retry on. Re-runs on a new video or after a failed start; an
  // audio pick is applied in place and never re-runs this effect.
  useEffect(() => {
    if (!hlsMode || !videoId) return
    const el = videoRef.current
    if (!el) return
    let cancelled = false
    let instance: HlsHandle | null = null
    const manifestUrl = getHlsManifestUrl(videoId, 0)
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
        // The real instance is richer than HlsHandle (every event, every
        // config field); the cast narrows the view this hook needs.
        const handle = hls as unknown as HlsHandle
        instance = handle
        hlsRef.current = handle
        hls.loadSource(manifestUrl)
        hls.attachMedia(el)
        handle.on(EVENTS.MANIFEST_PARSED, () => {
          const published = hls.levels.map(level => ({ height: level.height }))
          levelsRef.current = published
          setLevels(published.map(level => level.height).filter(height => height > 0))
          // A manual pick pins its level; Auto only steers the first fragment
          // and then hands control to ABR.
          if (autoRef.current) hls.startLevel = levelIndexForHeight(published, qualityRef.current)
          else hls.currentLevel = levelIndexForHeight(published, qualityRef.current)
          // Audio renditions are part of this master. hls.js exposes them as
          // soon as MANIFEST_PARSED fires; a pick recorded before the master
          // arrived is applied here instead of being lost.
          const tracks = hls.audioTracks ?? []
          setAudioSwitchable(tracks.length > 1)
          const wanted = pendingAudioRef.current
          pendingAudioRef.current = null
          if (wanted != null) {
            const index = audioIndexForTracks(tracks, wanted, audioLanguageRef.current)
            if (index >= 0) handle.audioTrack = index
          }
          resumeFromPendingSeek()
          el.play().catch(() => {})
        })
        handle.on(EVENTS.AUDIO_TRACKS_UPDATED, () => {
          // Some manifests grow their rendition list only after the first
          // media playlist loads; keep the menu honest and apply a pending pick.
          const tracks = handle.audioTracks ?? []
          setAudioSwitchable(tracks.length > 1)
          if (pendingAudioRef.current != null) {
            const index = audioIndexForTracks(tracks, pendingAudioRef.current, audioLanguageRef.current)
            if (index >= 0) {
              handle.audioTrack = index
              pendingAudioRef.current = null
            }
          }
        })
        handle.on(EVENTS.LEVEL_SWITCHED, (_event, data) => {
          const height = handle.levels[data.level ?? -1]?.height
          if (height) setActiveTier(height)
        })
        handle.on(EVENTS.ERROR, (_event, data) => {
          if (!data.fatal) return
          // Any fatal stream error funnels back to the decode-failure panel,
          // which offers another transcode attempt plus the system player.
          handle.destroy()
          instance = null
          hlsRef.current = null
          markUnplayable()
        })
      } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari plays the master natively and adapts by itself; neither a
        // manual tier nor an audio rendition can be pinned through the element.
        setNativeHls(true)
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
    // `quality` and `audio` are intentionally absent: both retarget the live
    // instance instead of reloading the stream. The lint rule cannot see that
    // the refs (not the state) are what the effect reads.
  }, [hlsMode, videoId, videoRef, markUnplayable])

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
  // current position. `seekFrom` is kept for the source-level fallback path.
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
  // Audio is a rendition switch inside the running stream: no reload, no
  // re-encode, and the position is untouched. `language` disambiguates the
  // ordinal if the server's track list and hls.js' rendition list ever drift.
  const setAudio = useCallback((next: number, language?: string) => {
    setAudioState(next)
    audioLanguageRef.current = language
    const hls = hlsRef.current
    const index = hls ? audioIndexForTracks(hls.audioTracks ?? [], next, language) : -1
    if (hls && index >= 0) {
      hls.audioTrack = index
      return
    }
    // No instance yet (or hls.js has not parsed the master): remember the pick.
    pendingAudioRef.current = next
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
    audioSwitchable,
    nativeHls,
    start,
    stop,
    setQuality,
    setAudio,
  }
}

