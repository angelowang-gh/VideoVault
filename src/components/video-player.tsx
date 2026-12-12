import { useApp } from '@/lib/store'
import { api, ApiError, getSubtitleUrl, getVideoStreamUrl, isLocalClient } from '@/lib/api'
import { formatDuration } from '@/lib/utils'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { useMediaSession } from './player/use-media-session'
import { Cast, Download, FolderOpen, Maximize, PictureInPicture2 } from 'lucide-react'
import { Button } from './ui/button'
import { toast } from './ui/toast'
import { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, TouchEvent as ReactTouchEvent } from 'react'
import { cn } from '@/lib/utils'
import { RatioMenu, SpeedMenu, ChapterMenu, QualityMenu, SubtitleMenu, AudioMenu, RATIO_VALUES, SPEED_OPTIONS, PLAYBACK_RATE_STORAGE_KEY } from './player/controls'
import { useSubtitleSettings, useSubtitlePreferenceEffects } from './player/use-subtitle-settings'
import { usePlayerSubtitles, DEFAULT_ONLINE_LANGUAGES } from './player/use-player-subtitles'
import { useDecodeFallback, usesSoftwareEncoder } from './player/use-decode-fallback'
import { useProgressReporter } from './player/use-progress-reporter'
import { OfflineSaveButton } from './player/offline-button'
import { ShareButton } from './player/share-dialog'
import { loadOfflinePlaybackUrl, loadOfflineMeta, registryHas, detectOfflinePlaybackSupport, type OfflinePlaybackMeta } from '@/lib/offline'
import { recordDeviceDownload } from '@/lib/device-downloads'
import { canManage } from '@/lib/api'
import { castSource } from '@/lib/cast-source'
import type { FitMode, RatioOption, QualityChoice } from './player/controls'
import { ResumeOverlay, RemuxOverlay, DecodeFailedPanel, UpNextOverlay, RecommendationsOverlay } from './player/overlays'
import { useHlsPlayback } from './player/use-hls'
import { useChromecast } from './player/use-chromecast'
import { useCastProgressEnabled } from './player/use-cast-progress-enabled'
import { useTimelinePreview } from './player/use-timeline-preview'
import { usePlaybackShortcuts } from './player/use-playback-shortcuts'
import { usePip } from './player/use-pip'
import { useRecommendations } from './player/use-recommendations'
import { useUpNext } from './player/use-upnext'
import { useResume } from './player/use-resume'
import { PlayerHeader } from './player/player-header'
import { PlaylistSidebar, PlaylistStrip } from './player/playlist-sidebar'
import { MetaEditor } from './player/meta-editor'
import type { VideoFile, ConvertSettings } from '@/lib/types'
import { needsTranscode } from '@/lib/types'

/* ── Video Player Page ── */
export function VideoPlayerPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { videos, filteredVideos, loading, saveProgress, collections, seriesGroups, faceClusters, memberRevision } = useApp()
  // The store only holds the first paginated window of the library, so a deep
  // link (refresh, bookmark, history entry) can point at a video that is not
  // loaded yet — fetch its record by id instead of giving up on it.
  const [fetchedVideo, setFetchedVideo] = useState<VideoFile | null>(null)
  // A deep link has three distinct outcomes: still loading, genuinely absent,
  // and fetch failed. Collapsing them made the first paint flash "not found"
  // and left transient network errors permanently stuck on that screen.
  const [fetchState, setFetchState] = useState<'idle' | 'loading' | 'ready' | 'missing' | 'error'>('idle')
  const [fetchError, setFetchError] = useState('')
  const [fetchRetry, setFetchRetry] = useState(0)
  // One playback session per mounted player, with a monotonically increasing
  // seq on every report. The server uses it to drop a late report (tab wake,
  // buffered tunnel) that would otherwise drag progress backwards.
  const progressSessionRef = useRef<string>(
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      ? crypto.randomUUID()
      : `s_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
  )
  const progressSeqRef = useRef(0)
  const fetchedVideoIdRef = useRef<string | null>(null)
  const video = videos.find(v => v.id === id) ?? fetchedVideo
  // Playback context arrives through the URL so it survives opening the player
  // in a new tab: a collection (?collection=) or a series (?series=).
  const [searchParams] = useSearchParams()
  const collectionId = searchParams.get('collection')
  const seriesKey = searchParams.get('series')

  // The context list overrides the main grid order, so playback chains within
  // the collection's stored order or the series' episode order.
  const localContextList = useMemo<VideoFile[] | null>(() => {
    if (collectionId) {
      const collection = collections.find(c => c.id === collectionId)
      if (collection) {
        const byId = new Map(videos.map(v => [v.id, v]))
        const list = collection.items.map(item => byId.get(item.videoId)).filter((v): v is VideoFile => !!v)
        if (list.length > 0) return list
      }
    }
    if (seriesKey) {
      const group = seriesGroups.find(g => g.key === seriesKey)
      if (group) return group.episodes.map(ep => ep.video)
    }
    return null
  }, [collectionId, seriesKey, collections, seriesGroups, videos])

  // The store only holds the first paginated window of the library, so a
  // collection or a series chain can run far past its end — the local list
  // above stops at the window and "play all" dies halfway. The server knows
  // the whole order, so the player asks for the window around the current
  // video instead of rebuilding the chain from what happens to be loaded.
  const [serverContext, setServerContext] = useState<VideoFile[] | null>(null)
  useEffect(() => { setServerContext(null) }, [collectionId, seriesKey])
  useEffect(() => {
    let cancelled = false
    const BEFORE = 3
    const AFTER = 7
    const load = async () => {
      try {
        if (collectionId) {
          const collection = collections.find(c => c.id === collectionId)
          const ids = (collection?.items ?? []).map(item => item.videoId)
          const index = ids.indexOf(id ?? '')
          if (index < 0) return
          const records = await api.getVideosByIds(ids.slice(Math.max(0, index - BEFORE), index + AFTER))
          if (!cancelled) setServerContext(records)
          return
        }
        if (seriesKey) {
          // The server orders a series by season/episode; read its pages until
          // the current video shows up, then keep the window around it.
          const records: VideoFile[] = []
          let cursor: string | undefined
          let index = -1
          for (let page = 0; page < 10 && index < 0; page++) {
            const result = await api.getVideos({ cursor, limit: 200, query: { seriesKey } })
            records.push(...result.videos)
            index = records.findIndex(v => v.id === id)
            cursor = result.nextCursor ?? undefined
            if (!cursor) break
          }
          if (cancelled || index < 0) return
          setServerContext(records.slice(Math.max(0, index - BEFORE), index + AFTER))
        }
      } catch {
        // The locally derived chain stays in place as the fallback.
        if (!cancelled) setServerContext(null)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [collectionId, seriesKey, id, collections])

  const contextList = serverContext ?? localContextList
  const contextName = collectionId
    ? collections.find(c => c.id === collectionId)?.name
    : seriesKey
      ? seriesGroups.find(g => g.key === seriesKey)?.name
      : undefined

  // Playlist order follows the context, else the main grid (filtered list,
  // default sort); sidebar only shows 6 items around the current one
  const navList = contextList ?? (filteredVideos.length > 0 ? filteredVideos : videos)
  const navIndex = navList.findIndex(v => v.id === id)
  const playlistStart = Math.max(0, Math.min(navIndex < 0 ? 0 : navIndex - 3, Math.max(0, navList.length - 6)))
  const playlist = navList.slice(playlistStart, playlistStart + 6)
  const nextVideo = navIndex >= 0 && navIndex + 1 < navList.length ? navList[navIndex + 1] : null

  const videoRef = useRef<HTMLVideoElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const surfaceClickTimer = useRef<number | null>(null)
  // Horizontal swipe seeking. Native <video controls> gives a usable baseline,
  // but on a phone the seek handle is a few pixels wide; a swipe anywhere on the
  // surface is the gesture people expect. The flag swallows the click a swipe
  // would otherwise synthesize, so a seek never toggles playback.
  const swipeStart = useRef<{ x: number; y: number } | null>(null)
  const suppressSurfaceClick = useRef(false)

  // Random recommendations shown after playback ends
  const {
    recommendList, setRecommendList,
    showRecommend, setShowRecommend, showRecommendRef,
    refreshRecommendationsRef,
  } = useRecommendations(videos, faceClusters)

  // Display fit / aspect ratio state
  const [fitMode, setFitMode] = useState<FitMode>('contain')
  const [aspectRatio, setAspectRatio] = useState<RatioOption>('auto')
  const [naturalAspect, setNaturalAspect] = useState(16 / 9)
  const [containerSize, setContainerSize] = useState<{ w: number; h: number } | null>(null)

  // Playback speed, remembered across sessions and videos.
  const [playbackRate, setPlaybackRate] = useState(() => {
    const stored = Number(localStorage.getItem(PLAYBACK_RATE_STORAGE_KEY))
    return SPEED_OPTIONS.includes(stored) ? stored : 1
  })
  const changePlaybackRate = (rate: number) => {
    setPlaybackRate(rate)
    try { localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, String(rate)) } catch { /* private mode */ }
  }

  const videoId = video?.id
  // One place decides whether the player offers an in-app offline copy; where
  // it does not, the header's "Download to device" is the only way to take
  // the file, and it is styled as the primary action there.
  const offlinePlayback = detectOfflinePlaybackSupport()

  // Offline playback: when the network is down (or the online stream just
  // failed) and a saved copy exists, play it from the Cache API as a blob
  // URL. Cached subtitle texts and chapter times restore those capabilities
  // for the offline copy; HLS/audio-switching/Chromecast stay online-only.
  const [offlineSrc, setOfflineSrc] = useState<string | null>(null)
  const [offlineMeta, setOfflineMeta] = useState<OfflinePlaybackMeta | null>(null)
  const previousOfflineUrlRef = useRef<string | null>(null)
  useEffect(() => {
    let cancelled = false
    const prepare = async () => {
      if (previousOfflineUrlRef.current) {
        URL.revokeObjectURL(previousOfflineUrlRef.current)
        previousOfflineUrlRef.current = null
      }
      setOfflineSrc(null)
      setOfflineMeta(null)
      if (!videoId || navigator.onLine) return
      const url = await loadOfflinePlaybackUrl(videoId)
      if (cancelled || !url) return
      previousOfflineUrlRef.current = url
      setOfflineMeta(await loadOfflineMeta(videoId))
      setOfflineSrc(url)
    }
    void prepare()
    return () => { cancelled = true }
  }, [videoId])
  const isOfflinePlayback = offlineSrc !== null
  // Cached subtitle texts become blob URLs for the <track> elements; the
  // per-meta cleanup revokes them when the offline meta is replaced or the
  // player unmounts.
  const offlineSubtitleUrls = useMemo(() => {
    if (!offlineMeta) return {} as Record<string, string>
    const map: Record<string, string> = {}
    for (const [trackId, text] of Object.entries(offlineMeta.trackTexts)) {
      map[trackId] = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }))
    }
    return map
  }, [offlineMeta])
  useEffect(() => () => {
    for (const url of Object.values(offlineSubtitleUrls)) URL.revokeObjectURL(url)
  }, [offlineSubtitleUrls])

  // Subtitle presentation preferences (offset / size / background / default
  // language), remembered globally like the playback speed.
  const subtitlePrefs = useSubtitleSettings()
  // Subtitle capability: track discovery, the per-video remembered choice, the
  // auto-pick chain, uploads and the opt-in OpenSubtitles search. Offline
  // playback feeds the cached track list instead of the network fetch.
  const subtitles = usePlayerSubtitles({
    videoId,
    isOfflinePlayback,
    offlineTracks: offlineMeta?.tracks ?? null,
    defaultLanguage: subtitlePrefs.defaultLanguage,
  })
  const videoEl = videoRef.current
  useSubtitlePreferenceEffects(videoEl, subtitlePrefs.offset, subtitlePrefs.setSize, subtitlePrefs.backgroundOn)

  // The decode-failure capability: native element → one automatic lossless
  // remux → the fallback panel (live transcode or the OS player). The ref
  // beside the state is checked synchronously at the top of onError.
  const {
    decodeFailed, decodeFailedRef, decodeRetry, setDecodeRetry, useRemux, setUseRemux,
    remuxing, setRemuxing, remuxStatus, markDecodeFailed, clearDecodeFailed,
  } = useDecodeFallback({ videoId })
  // On-the-fly HLS transcoding lives in its own hook: mode flag, selected
  // quality tier, live status (whose polling keeps the server transcode alive)
  // and hls.js attachment. Every fatal path drops back to the decode-failure
  // panel via onUnplayable.
  const { hlsMode, hlsStatus, lastError: hlsLastError, quality: hlsQuality, auto: hlsAuto, levels: hlsLevels, activeTier: hlsActiveTier, audio: hlsAudio, nativeHls: hlsNative, start: startHls, stop: stopHls, setQuality: setHlsQuality, setAudio: setHlsAudio } = useHlsPlayback(videoId, videoRef, markDecodeFailed, video?.meta?.height)
  // Lock screen / headset / car-screen control (no-op on browsers without the
  // API). The element key mirrors the <video> remount key below.
  useMediaSession(
    video ? { id: video.id, title: video.meta?.title ?? video.name } : null,
    videoRef,
    `${decodeRetry}:${hlsMode}:${isOfflinePlayback}`,
  )
  // Picture-in-picture: Chrome/Edge/Safari desktop and Android Chrome. The
  // floating window plays even when the tab is hidden, so it is offered
  // regardless of offline/online playback.
  const { pipActive, pipSupported, togglePip } = usePip(videoRef, videoId, decodeRetry, hlsMode, isOfflinePlayback)
  // Chromecast sender: the Cast button only appears in Chrome (the only
  // browser with the Cast SDK), and pushes a LAN-reachable absolute URL to the
  // Default Media Receiver. Files it cannot demux/decode are sent as the same
  // HLS master the desktop player uses, so HEVC/MKV titles stop black-screening.
  const castMediaInput = useCallback((origin: string) => {
    if (!video) return null
    const source = castSource(video, origin)
    return {
      ...source,
      title: video.name,
      artwork: `${origin}/api/thumbnails/${video.id}`,
      duration: video.meta.duration,
    }
  }, [video])
  // Position at the moment of a source switch; restored once the native
  // element is ready so leaving HLS resumes instead of restarting.
  const switchSeekRef = useRef<number | null>(null)

  const handleQualityPick = (choice: QualityChoice) => {
    const el = videoRef.current
    const time = el && Number.isFinite(el.currentTime) ? el.currentTime : 0
    const resumeFrom = time > 3 ? time : null
    if (choice === 'source') {
      if (resumeFrom) switchSeekRef.current = resumeFrom
      stopHls()
      return
    }
    // A tier is an hls.js level now: the switch happens in place, so there is
    // nothing to seek back to.
    setHlsQuality(choice)
    if (!hlsMode) startHls()
  }
  // Browsers expose no audio-track switch on a native <video> (only Safari's
  // audioTracks API, which the element does not expose portably), so choosing a
  // track hands playback to the live transcode. Its master playlist carries
  // every audio rendition next to the video tiers, encoded in one run — a pick
  // is an in-place rendition switch, and the video segments are never rebuilt.
  const handleAudioPick = (index: number, language?: string) => {
    setHlsAudio(index, language)
    if (!hlsMode) startHls()
  }
  // Only fetched once a transcode is actually running: the badge is about the
  // encoder that a live transcode will use, not about the library in general.
  const [convertSettings, setConvertSettings] = useState<ConvertSettings | null>(null)
  useEffect(() => {
    if (!hlsMode) return
    let cancelled = false
    void api.getConvertSettings()
      .then(settings => { if (!cancelled) setConvertSettings(settings) })
      // Advisory only: a failed settings fetch must never block playback.
      .catch(() => {})
    return () => { cancelled = true }
  }, [hlsMode])
  const softwareTranscode = useMemo(() => usesSoftwareEncoder(convertSettings), [convertSettings])

  // Prewarm the live transcode ("提前预转"): a file the browser cannot decode
  // needs an encoder run, and on a slow machine that run is the difference
  // between a stream that starts now and one that starts seconds later. The
  // server decides whether it is worth doing (browser-native codec, finished
  // cache or a busy slot all mean "no"), so the call is safe to make early.
  useEffect(() => {
    const codec = video?.meta?.codec
    if (!videoId || !codec || !needsTranscode(codec)) return
    let cancelled = false
    void api.prewarmHls(videoId, codec)
      .then(result => { if (!cancelled && !result.started) { /* nothing to do */ } })
      // A failed prewarm is not an error: the viewer can still start the
      // transcode from the player, which is what the live path does anyway.
      .catch(() => {})
    return () => { cancelled = true }
  }, [videoId, video?.meta?.codec])

  // Resolve a video that the paginated store has not loaded (direct link,
  // refresh, bookmark). The edit hooks below mutate the player-local copy via
  // video.id, so the fallback record behaves like any loaded one.
  useEffect(() => {
    setFetchedVideo(null)
    fetchedVideoIdRef.current = null
    setFetchState('idle')
    setFetchError('')
  }, [id])

  useEffect(() => {
    if (!id) return
    if (videos.some(v => v.id === id)) return
    if (fetchedVideoIdRef.current === id) return
    fetchedVideoIdRef.current = id
    const requestedId = id
    let cancelled = false
    setFetchState('loading')
    api.getVideo(requestedId)
      .then(v => {
        if (cancelled || fetchedVideoIdRef.current !== requestedId) return
        setFetchedVideo(v)
        setFetchState('ready')
      })
      .catch((err: unknown) => {
        if (cancelled || fetchedVideoIdRef.current !== requestedId) return
        if (err instanceof ApiError && err.status === 404) {
          setFetchState('missing')
        } else {
          setFetchState('error')
          setFetchError(err instanceof Error ? err.message : 'Could not load this video')
        }
      })
    return () => { cancelled = true }
  }, [id, videos, fetchRetry])

  const revealFolder = async () => {
    if (!video || !isLocalClient) return
    try {
      await api.revealVideoFile(video.id)
      toast("Opened the file's folder in Explorer", 'success')
    } catch (error) {
      toast(`Could not open the folder: ${(error as Error).message}`, 'error')
    }
  }

  // The <video> element is remounted per video, decode retry or quality-tier
  // switch (the key), so re-apply the rate on exactly those identity changes.
  useEffect(() => {
    const el = videoRef.current
    if (el) el.playbackRate = playbackRate
  }, [playbackRate, videoId, decodeRetry, hlsMode])

  // Subtitles are browser-managed text tracks: switching one is a mode flip.
  // The element is remounted on decode retry / HLS switches, so the selection
  // is re-applied on exactly those identity changes.
  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    const apply = () => {
      for (const node of Array.from(el.querySelectorAll('track'))) {
        if (!(node instanceof HTMLTrackElement)) continue
        node.track.mode = node.dataset.trackId === subtitles.subtitleId ? 'showing' : 'disabled'
      }
    }
    apply()
    // Text tracks are populated asynchronously after the element mounts.
    el.addEventListener('loadedmetadata', apply)
    return () => el.removeEventListener('loadedmetadata', apply)
  }, [subtitles.subtitleId, videoId, decodeRetry, hlsMode, subtitles.playbackTracks])

  const contextQuery = collectionId
    ? `?collection=${encodeURIComponent(collectionId)}`
    : seriesKey ? `?series=${encodeURIComponent(seriesKey)}` : ''

  // Auto-advance in a collection/series context: the next item counts down on
  // the end screen until played or cancelled. Dismissing it falls back to the
  // similarity-ranked picks; `videos` is only the loaded window, so the current
  // video is resolved here (deep-link caveat) rather than inside the hook.
  const {
    upNext, setUpNext, countdown,
    cancelUpNext, cancelUpNextRef, upNextRef,
    playUpNextNow, playUpNextNowRef,
  } = useUpNext({
    contextQuery,
    navigate,
    onCancelled: () => {
      const current = video
      if (current) {
        refreshRecommendationsRef.current(current)
        setShowRecommend(true)
      }
    },
  })

  useEffect(() => {
    setShowRecommend(false)
    setRecommendList([])
    setNaturalAspect(16 / 9)
    setUpNext(null)
  }, [id, setShowRecommend, setRecommendList, setUpNext])

  const { chapterTimes, hoverPreview, hoverShot, handleTimelineHover, clearHoverPreview } = useTimelinePreview(videoId, videoRef, isOfflinePlayback ? (offlineMeta?.chapters ?? null) : undefined)

  const seekToTime = (time: number) => {
    const el = videoRef.current
    if (!el) return
    try { el.currentTime = time } catch { /* metadata not ready */ }
  }
  const jumpChapter = (dir: 1 | -1) => {
    const el = videoRef.current
    if (!el || chapterTimes.length === 0) return
    const current = el.currentTime
    if (dir === 1) {
      const next = chapterTimes.find(time => time > current + 1)
      if (next !== undefined) seekToTime(next)
    } else {
      const prev = [...chapterTimes].reverse().find(time => time < current - 1)
      seekToTime(prev ?? 0)
    }
  }
  const jumpChapterRef = useRef(jumpChapter)
  jumpChapterRef.current = jumpChapter

  // Resume prompt: pause on load when the video was previously left mid-way.
  // The pending ref is shared with the progress saver below and the shortcuts.
  const { resumeInfo, resumePendingRef, resumePlayback, startFromBeginning, offerResume } = useResume(videoRef, videoId, video?.watch)

  // A member switch on this page (the compact switcher sits in this header)
  // changes two things for the video that is open: what counts as "unwatched"
  // for the recommendations, and whose record the next progress report lands
  // in. The resume decision is asked of the server rather than read from the
  // row in the store, because the open video is not necessarily one of those
  // rows — a deep link keeps the record it fetched on its own.
  const seenMemberRevision = useRef(memberRevision)
  const memberVideoRef = useRef(video)
  memberVideoRef.current = video
  const memberCheckRef = useRef(0)
  const offerResumeRef = useRef(offerResume)
  offerResumeRef.current = offerResume
  useEffect(() => {
    if (seenMemberRevision.current === memberRevision) return
    seenMemberRevision.current = memberRevision
    const current = memberVideoRef.current
    if (!current) return
    refreshRecommendationsRef.current(current)
    const run = ++memberCheckRef.current
    api.getVideo(current.id)
      .then(fresh => {
        // Another switch, or another video, happened while this was in flight.
        if (run !== memberCheckRef.current || memberVideoRef.current?.id !== current.id) return
        offerResumeRef.current(fresh?.watch)
      })
      .catch(() => { /* offline: there is nothing to offer, playback goes on */ })
    // Runs once per switch. The refs above are read for their latest value on
    // purpose: the effect must not fire again when the video or the callbacks
    // change, only when the member does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberRevision])

  // Chromecast sender (moved below useResume because its progress reporter
  // shares the resume guard and the progress session with the local saver).
  const castProgressEnabled = useCastProgressEnabled()
  const { available: castAvailable, connected: casting, deviceName: castDevice, requestConnect: castRequestConnect, stop: castStop } = useChromecast(video ?? null, castMediaInput, {
    enabled: castProgressEnabled,
    session: progressSessionRef.current,
    nextSeq: () => ++progressSeqRef.current,
    report: ({ videoId, position, duration, seq }) => {
      // A resume prompt that is still up means the viewer has not chosen
      // where to start; the receiver began at 0 regardless, so recording it
      // would overwrite the saved position. The prompt is resolved instead
      // by the effect below when a session starts.
      if (resumePendingRef.current) return
      saveProgress(videoId, position, duration, { session: progressSessionRef.current, seq }).catch(() => {})
    },
  })
  useEffect(() => {
    // The receiver owns playback while a cast session is live.
    if (casting) videoRef.current?.pause()
    // Casting starts the receiver from 0. Leaving the resume prompt up would
    // both block every progress write (the guard above) and describe a choice
    // the viewer no longer has; starting the cast is the choice.
    if (casting && resumePendingRef.current) startFromBeginning()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [casting])

  // Periodically persist playback progress; keepalive covers tab close and
  // route changes. The clock lives in its own hook — it is the player's
  // heartbeat and the one capability every other reporter (Cast, offline
  // replay) must stay consistent with.
  const nextProgressSeq = useCallback(() => ++progressSeqRef.current, [])
  useProgressReporter({
    videoRef,
    videoId,
    decodeRetry,
    hlsMode,
    resumePendingRef,
    saveProgress,
    sessionRef: progressSessionRef,
    nextSeq: nextProgressSeq,
  })

  // Video-site convention: single tap toggles playback, double tap seeks
  // ±10s on the left/right thirds and toggles fullscreen in the middle. The
  // pending timer tells the second tap of a double-tap apart from two
  // separate single taps.
  const togglePlayback = () => {
    const el = videoRef.current
    if (!el) return
    if (el.paused) el.play().catch(() => {})
    else el.pause()
  }

  // Double-tap seek with a brief on-surface direction cue.
  const [seekFeedback, setSeekFeedback] = useState<'back' | 'forward' | null>(null)
  const seekFeedbackTimer = useRef<number | null>(null)
  const seekBy = (delta: number) => {
    const el = videoRef.current
    if (!el || !Number.isFinite(el.duration)) return
    el.currentTime = Math.min(Math.max(0, el.currentTime + delta), el.duration)
    setSeekFeedback(delta < 0 ? 'back' : 'forward')
    if (seekFeedbackTimer.current !== null) window.clearTimeout(seekFeedbackTimer.current)
    seekFeedbackTimer.current = window.setTimeout(() => setSeekFeedback(null), 600)
  }

  const toggleFullscreen = () => {
    const container = containerRef.current
    if (!container) return
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {})
      return
    }
    void container.requestFullscreen().then(() => {
      // Landscape is the natural orientation for a video, but the lock API only
      // exists in some browsers and only while fullscreen; a rejected promise
      // just means the user keeps whatever orientation they held.
      const orientation = screen.orientation as (ScreenOrientation & { lock?: (o: string) => Promise<void> }) | undefined
      try { void orientation?.lock?.('landscape')?.catch(() => {}) } catch { /* unsupported */ }
    }).catch(() => {})
  }

  const handleTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) { swipeStart.current = null; return }
    swipeStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }
  }

  const handleTouchEnd = (e: ReactTouchEvent<HTMLDivElement>) => {
    const start = swipeStart.current
    swipeStart.current = null
    if (!start || e.changedTouches.length !== 1) return
    const dx = e.changedTouches[0].clientX - start.x
    const dy = e.changedTouches[0].clientY - start.y
    // Horizontal-dominant swipe only: a vertical drag is page scrolling.
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.5) return
    const el = videoRef.current
    if (!el || !Number.isFinite(el.duration)) return
    // Swipe left (dx < 0) seeks forward; the distance scales the jump (10–90s).
    const seconds = Math.min(90, Math.max(10, Math.abs(dx) / 4))
    const delta = dx < 0 ? seconds : -seconds
    el.currentTime = Math.min(Math.max(0, el.currentTime + delta), el.duration)
    setSeekFeedback(delta < 0 ? 'back' : 'forward')
    if (seekFeedbackTimer.current !== null) window.clearTimeout(seekFeedbackTimer.current)
    seekFeedbackTimer.current = window.setTimeout(() => setSeekFeedback(null), 600)
    suppressSurfaceClick.current = true
    // Clear even if the browser never synthesizes the trailing click.
    window.setTimeout(() => { suppressSurfaceClick.current = false }, 350)
  }

  const handleSurfaceClick = (e: ReactMouseEvent<HTMLVideoElement>) => {
    if (suppressSurfaceClick.current) { suppressSurfaceClick.current = false; return }
    if (resumeInfo || showRecommend) return
    const el = videoRef.current
    if (!el) return
    if (surfaceClickTimer.current !== null) {
      // Second tap inside the double-tap window (fires for mouse clicks and
      // touch taps alike — iOS dblclick is unreliable): seek ±10s on the left
      // and right thirds, fullscreen in the middle.
      window.clearTimeout(surfaceClickTimer.current)
      surfaceClickTimer.current = null
      const rect = el.getBoundingClientRect()
      const zone = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5
      if (zone < 1 / 3) seekBy(-10)
      else if (zone > 2 / 3) seekBy(10)
      else toggleFullscreen()
      return
    }
    // Chromium already toggles playback natively on the surface click (observed:
    // paused flips within ~20ms, long before this timer). Only fall back to our
    // own toggle when the state is unchanged since the click, e.g. on Firefox.
    const wasPaused = el.paused
    surfaceClickTimer.current = window.setTimeout(() => {
      surfaceClickTimer.current = null
      const target = videoRef.current
      if (target && target.paused === wasPaused) togglePlayback()
    }, 250)
  }

  useEffect(() => () => {
    if (surfaceClickTimer.current !== null) window.clearTimeout(surfaceClickTimer.current)
  }, [videoId])

  // Marking unwatched stops and rewinds the player, so later pagehide saves
  // (guarded by currentTime > 0) cannot resurrect the cleared progress.
  const handleUnwatch = () => {
    const el = videoRef.current
    if (el) {
      el.pause()
      try { el.currentTime = 0 } catch { /* metadata not ready yet */ }
    }
    setShowRecommend(false)
  }

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => setContainerSize({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [loading, video])

  const videoStyle = useMemo<CSSProperties>(() => {
    if (fitMode === 'fill') {
      return { width: '100%', height: '100%', objectFit: 'fill' }
    }
    if (!containerSize) {
      return { width: '100%', height: '100%', objectFit: 'contain' }
    }
    const aspect = aspectRatio === 'auto' ? naturalAspect : RATIO_VALUES[aspectRatio]
    const { w, h } = containerSize
    let width = w
    let height = w / aspect
    if (fitMode === 'cover') {
      if (height < h) { height = h; width = h * aspect }
    } else if (height > h) {
      height = h; width = h * aspect
    }
    return { width, height, objectFit: 'fill' }
  }, [fitMode, aspectRatio, naturalAspect, containerSize])

  usePlaybackShortcuts({
    videoRef, resumePendingRef, showRecommendRef, upNextRef,
    cancelUpNextRef, playUpNextNowRef, jumpChapterRef, togglePlayback, toggleFullscreen,
  })

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-center animate-fade-in">
          <div className="mx-auto mb-4 h-10 w-10 rounded-full gradient-primary animate-pulse" />
          <p className="text-sm text-muted-foreground">Loading...</p>
        </div>
      </div>
    )
  }

  if (!video && (fetchState === 'idle' || fetchState === 'loading')) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-center animate-fade-in">
          <div className="mx-auto mb-4 h-10 w-10 rounded-full gradient-primary animate-pulse" />
          <p className="text-sm text-muted-foreground">Loading...</p>
        </div>
      </div>
    )
  }

  if (!video && fetchState === 'error') {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-center animate-fade-in">
          <p className="text-sm text-muted-foreground mb-2">Could not load this video</p>
          <p className="text-xs text-muted-foreground/70 mb-4 break-words max-w-md">{fetchError}</p>
          <div className="flex justify-center gap-2">
            <Button variant="outline" size="sm" onClick={() => {
              // The effect deduplicates by id; clear that marker so the retry
              // actually re-issues getVideo instead of short-circuiting.
              fetchedVideoIdRef.current = null
              setFetchRetry(n => n + 1)
            }}>
              Retry
            </Button>
            <Button variant="ghost" size="sm" onClick={() => navigate('/')}>
              Back
            </Button>
          </div>
        </div>
      </div>
    )
  }

  if (!video) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-center animate-fade-in">
          <p className="text-sm text-muted-foreground mb-4">Video not found</p>
          <Button variant="outline" size="sm" onClick={() => navigate('/')}>
            Back
          </Button>
        </div>
      </div>
    )
  }

  // viewport-fit=cover makes env() real; the header and the metadata panel keep
  // clear of the notch and the home-indicator strip.
  return (
    <div
      className="flex h-screen flex-col bg-background"
      style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      <PlayerHeader video={video} contextName={contextName} collectionId={collectionId} />

      {/* Video + prev/next sidebar */}
      <div className="flex flex-1 min-h-0">
        <div
          ref={containerRef}
          className="relative flex-1 bg-black flex items-center justify-center min-w-0 min-h-0"
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          <video
            ref={videoRef}
            key={`${video.id}#${decodeRetry}#${hlsMode ? 'hls' : 'native'}#${isOfflinePlayback ? 'offline' : 'online'}`}
            controls
            autoPlay
            playsInline
            x-webkit-airplay="allow"
            style={videoStyle}
            onClick={handleSurfaceClick}
            onMouseMove={handleTimelineHover}
            onMouseLeave={clearHoverPreview}
            onPointerDown={clearHoverPreview}
            // Replaying or scrubbing means the user is staying: drop the
            // pending auto-advance instead of yanking them away 10s later.
            onPlay={() => setUpNext(null)}
            onSeeking={() => setUpNext(null)}
            onError={() => {
              // A failure already escalated to the fallback panel: the remount
              // re-tries the same undecodable stream, so accepting this error
              // would fire a remux request that cannot succeed either.
              if (decodeFailedRef.current) return
              // Online stream failed but a saved copy exists: fall back to the
              // offline blob instead of the remux/decode-failed chain.
              if (!isOfflinePlayback && registryHas(video.id)) {
                void (async () => {
                  const url = await loadOfflinePlaybackUrl(video.id)
                  if (!url) { setRemuxing(false); markDecodeFailed(); return }
                  previousOfflineUrlRef.current = url
                  setOfflineMeta(await loadOfflineMeta(video.id))
                  setOfflineSrc(url)
                })()
                return
              }
              // In HLS mode the element is fed by hls.js, whose own error
              // events handle failures — this only fires for the Safari
              // native-HLS path.
              if (hlsMode) { stopHls(); markDecodeFailed(); return }
              if (!useRemux) { setUseRemux(true); setRemuxing(true) }
              else { setRemuxing(false); markDecodeFailed() }
            }}
            onLoadedMetadata={e => {
              clearDecodeFailed()
              setRemuxing(false)
              const v = e.currentTarget
              // Coming back from a transcode tier to the original file.
              if (!hlsMode && switchSeekRef.current != null) {
                try { v.currentTime = switchSeekRef.current } catch { /* not seekable yet */ }
                switchSeekRef.current = null
              }
              if (v.videoWidth && v.videoHeight) setNaturalAspect(v.videoWidth / v.videoHeight)
            }}
            src={offlineSrc ?? (hlsMode ? undefined : `${getVideoStreamUrl(video.id)}${useRemux ? '?remux=1' : ''}`)}
            onEnded={() => {
              const el = videoRef.current
              const duration = el?.duration && !Number.isNaN(el.duration) ? el.duration : 0
              if (el && duration > 0) saveProgress(video.id, duration, duration).catch(() => {})
              // In a collection/series context the next item chains automatically
              // after a countdown; anywhere else, show similarity-ranked picks.
              if (nextVideo && contextList) {
                setUpNext(nextVideo)
                return
              }
              // Similarity-ranked picks: shared tags/person/folder first, unwatched boosted.
              refreshRecommendationsRef.current(video)
              setShowRecommend(true)
            }}
          >
            {/* One <track> per discovered subtitle; the WebVTT URL converts
                sidecar/embedded sources on demand. Works for native playback
                and for hls.js-fed MSE streams alike. */}
            {subtitles.playbackTracks?.subtitles.map(track => (
              <track
                key={track.id}
                kind="subtitles"
                src={offlineSubtitleUrls[track.id] ?? getSubtitleUrl(video.id, track.id)}
                srcLang={track.language ?? 'und'}
                label={track.label}
                data-track-id={track.id}
              />
            ))}
            Your browser does not support the video tag.
          </video>

          {/* Double-tap seek direction cue */}
          {seekFeedback && !showRecommend && (
            <div
              className={cn(
                'pointer-events-none absolute top-1/2 z-10 -translate-y-1/2 rounded-full bg-background/75 px-4 py-2 text-sm font-semibold text-foreground shadow-card-hover backdrop-blur-sm animate-fade-in',
                seekFeedback === 'back' ? 'left-10' : 'right-10',
              )}
            >
              {seekFeedback === 'back' ? '« 10s' : '10s »'}
            </div>
          )}

          {/* Timeline hover preview */}
          {hoverPreview && hoverShot && (
            <div
              className="pointer-events-none absolute z-10 flex -translate-x-1/2 flex-col items-center"
              style={{ left: Math.min(Math.max(hoverPreview.x, 92), Math.max(92, hoverPreview.width - 92)), bottom: 96 }}
            >
              <img src={hoverShot.url} alt="" className="w-44 rounded-md border border-border shadow-card-hover" />
              <span className="mt-1 rounded bg-black/80 px-1.5 py-0.5 text-[11px] tabular-nums text-white">
                {formatDuration(hoverPreview.time)}
              </span>
            </div>
          )}

          {/* Live-transcode status while the HLS stream converts as it plays */}
          {hlsMode && !decodeFailed && !showRecommend && (!hlsStatus || !hlsStatus.done) && (
            <div className="absolute left-3 top-3 z-20 flex items-center gap-2 rounded-lg bg-background/85 px-2.5 py-1.5 shadow-card-hover backdrop-blur-sm">
              <div className="h-3 w-3 shrink-0 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
                {hlsStatus?.running
                  ? `Live transcode ${(hlsActiveTier ?? hlsQuality)}p ${hlsStatus.percent}%${hlsStatus.speed ? ` · ${hlsStatus.speed}x` : ''}`
                  : 'Starting live transcode…'}
              </span>
            </div>
          )}

          {/* Active cast session: the receiver owns playback until stopped */}
          {casting && !showRecommend && (
            <div
              className={cn(
                'absolute left-3 z-20 flex items-center gap-2 rounded-lg bg-background/85 px-2.5 py-1.5 shadow-card-hover backdrop-blur-sm',
                hlsMode && !decodeFailed && (!hlsStatus || !hlsStatus.done) ? 'top-12' : 'top-3',
              )}
            >
              <Cast className="h-3.5 w-3.5 shrink-0 text-primary" />
              <span className="text-xs text-muted-foreground">Casting to {castDevice ?? 'Chromecast'}</span>
              <button onClick={castStop} className="text-xs font-medium text-primary transition-smooth hover:text-foreground">
                Stop
              </button>
            </div>
          )}

          {/* Playback speed + quality + aspect ratio / fit menu. Up to a dozen
              controls: on a phone they do not fit one line, so the row wraps
              instead of running off the left edge of the screen. The max width
              is the container minus the row's own right offset. */}
          <div
            data-testid="player-controls"
            className="absolute right-3 top-3 z-20 flex max-w-[calc(100%-1.5rem)] flex-wrap items-start justify-end gap-2"
          >
            {/* Download to device — the browser puts the file in this device's
                Downloads folder, where any player can open it. The LAN phone
                has no Explorer menu, so this is its "take the file with me"
                entry; where in-app offline copies are not offered (see
                detectOfflinePlaybackSupport) it is also the only one, so it
                carries no word about offline playback — just what it does. */}
            <a
              href={getVideoStreamUrl(video.id)}
              download={video.name}
              onClick={() => recordDeviceDownload(video)}
              aria-label="Download to device"
              title="Download to device — saves the file to this device's Downloads folder, where any player on it can open it"
              className={cn(
                'rounded-md bg-background/70 px-1.5 py-1.5 transition-smooth',
                offlinePlayback.supported ? 'text-muted-foreground hover:text-foreground' : 'text-foreground hover:text-primary',
              )}
            >
              <Download className="h-4 w-4" />
            </a>
            <button
              onClick={toggleFullscreen}
              title="Fullscreen"
              aria-label="Fullscreen"
              className="rounded-md bg-background/70 px-1.5 py-1.5 text-muted-foreground transition-smooth hover:text-foreground"
            >
              <Maximize className="h-4 w-4" />
            </button>
            {pipSupported && (
              <button
                onClick={() => void togglePip()}
                title={pipActive ? 'Exit picture-in-picture' : 'Picture-in-picture'}
                aria-label={pipActive ? 'Exit picture-in-picture' : 'Picture-in-picture'}
                aria-pressed={pipActive}
                className="rounded-md bg-background/70 px-1.5 py-1.5 text-muted-foreground transition-smooth hover:text-foreground"
              >
                <PictureInPicture2 className="h-4 w-4" />
              </button>
            )}
            <OfflineSaveButton video={video} />
            {canManage() && <ShareButton video={video} />}
            <SubtitleMenu
              tracks={subtitles.playbackTracks?.subtitles ?? []}
              value={subtitles.subtitleId}
              onPick={subtitles.selectSubtitle}
              offset={subtitlePrefs.offset}
              onNudgeOffset={subtitlePrefs.nudgeOffset}
              onResetOffset={() => subtitlePrefs.setOffset(0)}
              setSize={subtitlePrefs.setSize}
              onSetSize={subtitlePrefs.setSetSize}
              backgroundOn={subtitlePrefs.backgroundOn}
              onToggleBackground={() => subtitlePrefs.setBackgroundOn(!subtitlePrefs.backgroundOn)}
              defaultLanguage={subtitlePrefs.defaultLanguage}
              onRememberLanguage={subtitlePrefs.setDefaultLanguage}
              canUpload={canManage()}
              onUpload={() => subtitles.subtitleUploadRef.current?.click()}
              uploading={subtitles.uploadingSubtitle}
              online={isOfflinePlayback ? undefined : {
                languages: DEFAULT_ONLINE_LANGUAGES,
                language: subtitles.onlineLanguage,
                onLanguage: subtitles.setOnlineLanguage,
                searching: subtitles.onlineSearching,
                results: subtitles.onlineResults,
                error: subtitles.onlineError,
                downloadingFileId: subtitles.onlineDownloading,
                canDownload: canManage(),
                onSearch: () => void subtitles.searchOnlineSubtitles(),
                onDownload: candidate => void subtitles.downloadOnlineSubtitle(candidate),
              }}
            />
            <input
              ref={subtitles.subtitleUploadRef}
              type="file"
              accept=".srt,.vtt,.ass,.ssa"
              className="hidden"
              onChange={event => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void subtitles.uploadSubtitle(file)
              }}
            />
            {!isOfflinePlayback && (
              <AudioMenu
                tracks={subtitles.playbackTracks?.audio ?? []}
                value={hlsAudio}
                onPick={handleAudioPick}
                // Picking a track hands playback to the live ladder; hls.js
                // then switches renditions in place. Safari's native HLS path
                // cannot, so once it is the active player the control is
                // disabled and explains why instead of no-op'ing.
                disabled={hlsMode && hlsNative}
                disabledReason="Safari plays the HLS stream natively and cannot switch audio renditions from the page — use Download and a player such as VLC to pick a track."
              />
            )}
            <ChapterMenu times={chapterTimes} onSeek={seekToTime} />
            <SpeedMenu rate={playbackRate} onRate={changePlaybackRate} />
            {!isOfflinePlayback && <QualityMenu value={hlsMode ? (hlsAuto ? 'auto' : hlsQuality) : 'source'} onPick={handleQualityPick} software={softwareTranscode} activeTier={hlsActiveTier} tiers={hlsLevels} />}
            {castAvailable && !isOfflinePlayback && (
              <button
                onClick={() => (casting ? castStop() : castRequestConnect())}
                title={casting ? `Casting to ${castDevice ?? 'Chromecast'} — click to stop` : 'Cast to a Chromecast device'}
                aria-label={casting ? `Casting to ${castDevice ?? 'Chromecast'} — click to stop` : 'Cast to a Chromecast device'}
                className={cn(
                  'flex items-center gap-1 rounded-md bg-background/70 px-1.5 py-1.5 text-xs font-semibold transition-smooth hover:text-foreground',
                  casting ? 'text-primary' : 'text-muted-foreground',
                )}
              >
                <Cast className="h-4 w-4" />
                {casting && 'Casting'}
              </button>
            )}
            <RatioMenu fitMode={fitMode} aspectRatio={aspectRatio} onFitMode={setFitMode} onAspectRatio={setAspectRatio} />
            {isLocalClient && (
              <button
                onClick={() => void revealFolder()}
                title="Open this file's folder in Explorer"
                aria-label="Open this file's folder in Explorer"
                className="rounded-md bg-background/70 px-1.5 py-1.5 text-muted-foreground hover:text-foreground transition-smooth"
              >
                <FolderOpen className="h-4 w-4" />
              </button>
            )}
          </div>

          {/* Resume prompt */}
          {resumeInfo && !showRecommend && !upNext && (
            <ResumeOverlay
              resumeInfo={resumeInfo}
              onResume={resumePlayback}
              onStartOver={startFromBeginning}
            />
          )}

          {/* Lossless remux in flight after the native container failed */}
          {remuxing && !decodeFailed && !showRecommend && <RemuxOverlay remuxStatus={remuxStatus} />}

          {/* Decode-failure fallback: live transcode playback, or the OS player */}
          {decodeFailed && !showRecommend && (
            <DecodeFailedPanel
              codec={video.meta.codec}
              transcodeError={hlsLastError ?? (video.meta.undecodable
                ? 'This file is marked corrupt in the library — ffmpeg cannot decode it, so no player or transcode can show it. Replace or remove the source file.'
                : null)}
              isLocal={isLocalClient}
              onTranscode={() => { clearDecodeFailed(); startHls() }}
              onRetry={() => { setDecodeRetry(n => n + 1); setUseRemux(false); clearDecodeFailed() }}
              onReveal={() => void revealFolder()}
            />
          )}

          {/* Auto-advance countdown in a collection/series context */}
          {upNext && (
            <UpNextOverlay
              upNext={upNext}
              countdown={countdown}
              isCollection={!!collectionId}
              onCancel={cancelUpNext}
              onPlayNow={playUpNextNow}
            />
          )}

          {/* Recommendations after playback ends */}
          {showRecommend && (
            <RecommendationsOverlay
              videos={recommendList}
              onClose={() => setShowRecommend(false)}
              onShuffle={() => {
                const current = video
                if (current) refreshRecommendationsRef.current(current)
              }}
              onPlay={v => navigate(`/video/${v.id}`)}
            />
          )}
        </div>

        <PlaylistSidebar
          playlist={playlist}
          activeId={id}
          contextName={contextName}
          collectionId={collectionId}
          onSelect={videoId => navigate(`/video/${videoId}${contextQuery}`)}
        />
      </div>

      {/* Narrow screens: the sidebar is hidden, the playlist becomes a strip */}
      <PlaylistStrip
        playlist={playlist}
        activeId={id}
        onSelect={videoId => navigate(`/video/${videoId}${contextQuery}`)}
      />

      {/* Bottom panel: metadata + tags + synopsis */}
      <MetaEditor video={video} onUnwatch={handleUnwatch} />
    </div>
  )
}
