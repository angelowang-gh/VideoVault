import { useApp } from '@/lib/store'
import { api, getVideoStreamUrl, isLocalClient } from '@/lib/api'
import { setFaceProcessingPaused } from '@/lib/thumbnail'
import { formatFileSize, formatDuration } from '@/lib/utils'
import { ORIENTATION_LABELS, DURATION_LABELS } from '@/lib/types'
import type { Rating, VideoFile, VideoShot } from '@/lib/types'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Tag, Star, Monitor, Smartphone, Globe, Clapperboard, Users, Timer, Circle, CircleCheck, ListVideo, Tv, FolderOpen, Heart, Film, Cast } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { TagBadge } from './tag-badge'
import { Thumbnail } from './video-card'
import { AddToCollectionButton } from './add-to-collection'
import { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react'
import { cn } from '@/lib/utils'
import { RatioMenu, SpeedMenu, ChapterMenu, QualityMenu, RATIO_VALUES, SPEED_OPTIONS, PLAYBACK_RATE_STORAGE_KEY } from './player/controls'
import type { FitMode, RatioOption, QualityChoice } from './player/controls'
import { pickRecommendations, ResumeOverlay, RemuxOverlay, DecodeFailedPanel, UpNextOverlay, RecommendationsOverlay } from './player/overlays'
import { MetaSelect, PersonSelect, AddTagDropdown, CastField, SynopsisField } from './player/metadata-fields'
import { useHlsPlayback } from './player/use-hls'
import { useChromecast } from './player/use-chromecast'

const AUTO_NEXT_SECONDS = 10

/* ── Timeline hover preview ── */

// Shots are shared with the grid hover preview through the browser HTTP cache;
// the promise cache additionally collapses concurrent fetches per video.
const playerShotsCache = new Map<string, Promise<VideoShot[] | null>>()

function getShots(videoId: string): Promise<VideoShot[] | null> {
  let job = playerShotsCache.get(videoId)
  if (!job) {
    job = api.getVideoShots(videoId)
      .then(result => (result.shots.length > 0 ? result.shots : null))
      .catch(() => null)
    playerShotsCache.set(videoId, job)
  }
  return job
}

// Nearest captured shot for a hover position; times are sorted ascending.
function nearestShot(shots: VideoShot[], time: number): VideoShot | null {
  if (!shots.length) return null
  let lo = 0
  let hi = shots.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (shots[mid].time < time) lo = mid + 1
    else hi = mid
  }
  const upper = shots[lo]
  const lower = shots[lo > 0 ? lo - 1 : 0]
  return Math.abs(lower.time - time) <= Math.abs(upper.time - time) ? lower : upper
}

/* ── Video Player Page ── */
export function VideoPlayerPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { videos, filteredVideos, tags, updateVideoTags, updateVideoMeta, countries, scenes, persons, updateCountries, updateScenes, updatePersons, faceClusters, loading, saveProgress, setVideoWatched, collections, seriesGroups } = useApp()
  const video = videos.find(v => v.id === id)
  const { confirm, dialog } = useConfirm()
  // Playback context arrives through the URL so it survives opening the player
  // in a new tab: a collection (?collection=) or a series (?series=).
  const [searchParams] = useSearchParams()
  const collectionId = searchParams.get('collection')
  const seriesKey = searchParams.get('series')

  // The context list overrides the main grid order, so playback chains within
  // the collection's stored order or the series' episode order.
  const contextList = useMemo<VideoFile[] | null>(() => {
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

  // Studio options come from the library itself; no global registry needed.
  const studioOptions = useMemo(() =>
    [...new Set(videos.map(v => v.meta.studio).filter((studio): studio is string => !!studio))].sort(),
  [videos])

  const videoRef = useRef<HTMLVideoElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const surfaceClickTimer = useRef<number | null>(null)

  // Random recommendations shown after playback ends
  const [recommendList, setRecommendList] = useState<VideoFile[]>([])
  const [showRecommend, setShowRecommend] = useState(false)

  // Auto-advance in a collection/series context: the next item counts down on
  // the end screen until played or cancelled.
  const [upNext, setUpNext] = useState<VideoFile | null>(null)
  const [countdown, setCountdown] = useState(AUTO_NEXT_SECONDS)

  // Timeline hover preview: shots resolve lazily per video and stay hidden
  // while they load or when the video has none.
  const [shots, setShots] = useState<VideoShot[] | null>(null)
  const [hoverPreview, setHoverPreview] = useState<{ time: number; x: number; width: number } | null>(null)
  // The preview bubble sits right above the native control strip; showing it
  // instantly on every brush-over blocked the pause button. It now appears
  // only after a short dwell and hides the moment a press starts anywhere.
  const hoverDelayTimer = useRef<number | null>(null)
  const clearHoverPreview = () => {
    if (hoverDelayTimer.current !== null) {
      window.clearTimeout(hoverDelayTimer.current)
      hoverDelayTimer.current = null
    }
    setHoverPreview(null)
  }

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
  const showRecommendRef = useRef(false)
  showRecommendRef.current = showRecommend

  const changePlaybackRate = (rate: number) => {
    setPlaybackRate(rate)
    try { localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, String(rate)) } catch { /* private mode */ }
  }

  // Resume prompt: pause on load when the video was previously left mid-way.
  const [resumeInfo, setResumeInfo] = useState<{ position: number; duration: number } | null>(null)
  const resumePendingRef = useRef(false)
  const videosRef = useRef(videos)
  videosRef.current = videos
  const videoId = video?.id

  // The browser cannot decode every container/codec the library indexes (HEVC,
  // AVI, WMV...); when the <video> element errors out, offer the OS player.
  const [decodeFailed, setDecodeFailed] = useState(false)
  const [decodeRetry, setDecodeRetry] = useState(0)
  // First error: one automatic retry through the server's lossless MP4 remux
  // (FLV/MKV/AVI wrappers whose streams the browser actually understands).
  // Only a remuxed stream that still fails raises the fallback panel.
  const [useRemux, setUseRemux] = useState(false)
  const [remuxing, setRemuxing] = useState(false)
  const [remuxStatus, setRemuxStatus] = useState<{ percent: number; speed: number | null } | null>(null)
  // On-the-fly HLS transcoding lives in its own hook: mode flag, selected
  // quality tier, live status (whose polling keeps the server transcode alive)
  // and hls.js attachment. Every fatal path drops back to the decode-failure
  // panel via onUnplayable.
  const { hlsMode, hlsStatus, lastError: hlsLastError, quality: hlsQuality, start: startHls, stop: stopHls, setQuality: setHlsQuality } = useHlsPlayback(videoId, videoRef, () => setDecodeFailed(true))
  // Chromecast sender: the Cast button only appears in Chrome (the only
  // browser with the Cast SDK), and pushes the direct /video-stream URL to
  // the Default Media Receiver with a LAN-reachable absolute address.
  const castMediaInput = useCallback((origin: string) => {
    if (!video) return null
    const mime: Record<string, string> = {
      mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm',
      mov: 'video/quicktime', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', mpg: 'video/mpeg',
    }
    return {
      url: `${origin}/video-stream/${video.id}`,
      contentType: mime[video.extension?.toLowerCase() ?? ''] ?? 'video/mp4',
      title: video.name,
      artwork: `${origin}/api/thumbnails/${video.id}`,
      duration: video.meta.duration,
    }
  }, [video])
  const { available: castAvailable, connected: casting, deviceName: castDevice, requestConnect: castRequestConnect, stop: castStop } = useChromecast(video ?? null, castMediaInput)
  useEffect(() => {
    // The receiver owns playback while a cast session is live.
    if (casting) videoRef.current?.pause()
  }, [casting])
  // Position at the moment of a quality/source switch; restored once the new
  // stream's element is ready so tier changes resume instead of restarting.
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
    setHlsQuality(choice, resumeFrom ?? undefined)
    if (!hlsMode) startHls()
  }
  useEffect(() => {
    setDecodeFailed(false)
    setDecodeRetry(0)
    setUseRemux(false)
    setRemuxing(false)
    setRemuxStatus(null)
  }, [videoId])

  // Live feedback while the server converts the container.
  useEffect(() => {
    if (!remuxing || !video) { setRemuxStatus(null); return }
    let stopped = false
    const poll = () => {
      api.getRemuxProgress(video.id)
        .then(p => { if (!stopped) setRemuxStatus({ percent: p.percent, speed: p.speed }) })
        .catch(() => {})
    }
    poll()
    const timer = setInterval(poll, 1000)
    return () => { stopped = true; clearInterval(timer) }
  }, [remuxing, videoId])

  const revealFolder = async () => {
    if (!video || !isLocalClient) return
    try {
      await api.revealVideoFile(video.id)
      toast("Opened the file's folder in Explorer", 'success')
    } catch (error) {
      toast(`Could not open the folder: ${(error as Error).message}`, 'error')
    }
  }

  // Hidden face-detection streams would compete with playback for disk seeks
  // and bandwidth; pause the background jobs for as long as the player is open.
  useEffect(() => {
    setFaceProcessingPaused(true)
    return () => setFaceProcessingPaused(false)
  }, [])

  // The <video> element is remounted per video (key), so re-apply the rate.
  useEffect(() => {
    const el = videoRef.current
    if (el) el.playbackRate = playbackRate
  }, [playbackRate, videoId])

  useEffect(() => {
    setShowRecommend(false)
    setRecommendList([])
    setNaturalAspect(16 / 9)
    setUpNext(null)
  }, [id])

  // One fresh cancel closure per render; the keydown effect (registered once)
  // reaches it through the ref below.
  const cancelUpNext = () => {
    setUpNext(null)
    const current = videos.find(v => v.id === videoId)
    if (current) {
      setRecommendList(pickRecommendations(current, videos, faceClusters))
      setShowRecommend(true)
    }
  }
  const cancelUpNextRef = useRef(cancelUpNext)
  cancelUpNextRef.current = cancelUpNext

  // The up-next overlay must stay reachable from the once-registered handler.
  const upNextRef = useRef<VideoFile | null>(null)
  upNextRef.current = upNext

  const contextQuery = collectionId
    ? `?collection=${encodeURIComponent(collectionId)}`
    : seriesKey ? `?series=${encodeURIComponent(seriesKey)}` : ''

  const playUpNextNow = () => {
    if (!upNext) return
    navigate(`/video/${upNext.id}${contextQuery}`)
  }
  const playUpNextNowRef = useRef(playUpNextNow)
  playUpNextNowRef.current = playUpNextNow

  useEffect(() => {
    if (!upNext) return
    setCountdown(AUTO_NEXT_SECONDS)
    const timer = setInterval(() => {
      setCountdown(c => (c <= 1 ? (clearInterval(timer), 0) : c - 1))
    }, 1000)
    return () => clearInterval(timer)
  }, [upNext])

  useEffect(() => {
    if (!upNext || countdown > 0) return
    navigate(`/video/${upNext.id}${contextQuery}`)
  }, [upNext, countdown, contextQuery, navigate])

  useEffect(() => {
    setShots(null)
    setHoverPreview(null)
    if (!videoId) return
    let alive = true
    void getShots(videoId).then(result => { if (alive) setShots(result) })
    return () => { alive = false }
  }, [videoId])

  // Chapter navigation rides on the (scene-cut) screenshot times.
  const chapterTimes = useMemo(() => (shots ?? []).map(shot => shot.time).sort((a, b) => a - b), [shots])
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

  useEffect(() => {
    if (!videoId) return
    const watch = videosRef.current.find(v => v.id === videoId)?.watch
    if (watch && !watch.watched && watch.position >= 15) {
      resumePendingRef.current = true
      setResumeInfo({ position: watch.position, duration: watch.duration })
      videoRef.current?.pause()
    } else {
      resumePendingRef.current = false
      setResumeInfo(null)
    }
    // Runs once per video; the saved position must not reopen after dismissal.
  }, [videoId])

  // Periodically persist playback progress; keepalive covers tab close and route changes.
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
      if (mode === 'keepalive') {
        api.saveProgressKeepalive(currentId, el.currentTime, el.duration)
      } else {
        saveProgress(currentId, el.currentTime, el.duration).catch(() => {})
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
  }, [videoId, saveProgress])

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
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else container.requestFullscreen().catch(() => {})
  }

  const handleSurfaceClick = (e: ReactMouseEvent<HTMLVideoElement>) => {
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

  // Hovering the native control strip shows the nearest captured shot. The
  // native timeline's exact bounds are not exposed, so the x→time mapping is
  // a heuristic for the Chromium control layout; the tooltip is informational
  // only and never swallows clicks (pointer-events: none).
  const handleTimelineHover = (e: ReactMouseEvent<HTMLVideoElement>) => {
    const el = videoRef.current
    if (!el || !el.duration || Number.isNaN(el.duration)) { clearHoverPreview(); return }
    const rect = el.getBoundingClientRect()
    if (e.clientY - rect.top < rect.height - 64) { clearHoverPreview(); return }
    const x = e.clientX - rect.left
    // The left edge of the control strip (play/pause, prev, volume) must stay
    // bubble-free: a preview there sits right on top of the pause button.
    if (x < 80) { clearHoverPreview(); return }
    const insetLeft = Math.min(64, rect.width * 0.05)
    const insetRight = Math.min(190, rect.width * 0.14)
    const fraction = Math.min(1, Math.max(0, (x - insetLeft) / Math.max(1, rect.width - insetLeft - insetRight)))
    const next = { time: fraction * el.duration, x, width: rect.width }
    // Already visible: follow the pointer. Otherwise dwell briefly first, so
    // moving straight to the pause button never summons the bubble.
    if (hoverPreview) setHoverPreview(next)
    else if (hoverDelayTimer.current === null) {
      hoverDelayTimer.current = window.setTimeout(() => {
        hoverDelayTimer.current = null
        setHoverPreview(next)
      }, 350)
    } else {
      // Keep the pending position fresh while the delay runs.
      window.clearTimeout(hoverDelayTimer.current)
      hoverDelayTimer.current = window.setTimeout(() => {
        hoverDelayTimer.current = null
        setHoverPreview(next)
      }, 350)
    }
  }

  useEffect(() => () => {
    if (surfaceClickTimer.current !== null) window.clearTimeout(surfaceClickTimer.current)
    if (hoverDelayTimer.current !== null) window.clearTimeout(hoverDelayTimer.current)
  }, [videoId])

  // Marking unwatched stops and rewinds the player, so later pagehide saves
  // (guarded by currentTime > 0) cannot resurrect the cleared progress.
  const handleToggleWatched = async () => {
    if (!video) return
    const nextWatched = !video.watch?.watched
    if (!nextWatched) {
      const el = videoRef.current
      if (el) {
        el.pause()
        try { el.currentTime = 0 } catch { /* metadata not ready yet */ }
      }
      setShowRecommend(false)
    }
    await setVideoWatched(video.id, nextWatched)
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

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = videoRef.current
      if (!el) return
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) return
      // The up-next overlay, the resume prompt and the recommendation screen own the surface.
      if (upNextRef.current) {
        if (e.key === 'Escape') { e.preventDefault(); cancelUpNextRef.current(); return }
        if (e.key === 'Enter') { e.preventDefault(); playUpNextNowRef.current(); return }
        if (e.key !== 'f' && e.key !== 'F' && e.key !== 'm' && e.key !== 'M') return
      }
      if ((resumePendingRef.current || showRecommendRef.current) && e.key !== 'f' && e.key !== 'F' && e.key !== 'm' && e.key !== 'M') return
      if (e.key === ' ') {
        e.preventDefault()
        togglePlayback()
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault()
        toggleFullscreen()
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault()
        el.muted = !el.muted
      } else if (/^[0-9]$/.test(e.key)) {
        e.preventDefault()
        if (el.duration && !Number.isNaN(el.duration)) {
          el.currentTime = el.duration * (Number(e.key) / 10)
        }
      } else if (e.shiftKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        jumpChapterRef.current(-1)
      } else if (e.shiftKey && e.key === 'ArrowRight') {
        e.preventDefault()
        jumpChapterRef.current(1)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        el.currentTime = Math.max(0, el.currentTime - 5)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        el.currentTime = Math.min(el.duration || 0, el.currentTime + 5)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        el.muted = false
        el.volume = Math.min(1, Math.round((el.volume + 0.05) * 100) / 100)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        el.muted = false
        el.volume = Math.max(0, Math.round((el.volume - 0.05) * 100) / 100)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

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

  if (!video) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-center animate-fade-in">
          <p className="text-sm text-muted-foreground mb-4">Video not found</p>
          <Button variant="outline" size="sm" onClick={() => navigate('/')}>
            <ArrowLeft className="h-4 w-4 mr-1" /> Back
          </Button>
        </div>
      </div>
    )
  }

  const videoTags = tags.filter(t => video.tagIds.includes(t.id))
  const availableTags = tags.filter(t => !video.tagIds.includes(t.id))
  const hoverShot = hoverPreview && shots ? nearestShot(shots, hoverPreview.time) : null

  const handleAddTag = async (tagId: string) => {
    const tag = tags.find(t => t.id === tagId)
    const ok = await confirm(`Add tag "${tag?.name}" to this video?`)
    if (!ok) return
    await updateVideoTags(video.id, [...video.tagIds, tagId])
  }

  const handleRemoveTag = async (tagId: string) => {
    const tag = tags.find(t => t.id === tagId)
    const ok = await confirm(`Remove tag "${tag?.name}" from this video?`)
    if (!ok) return
    await updateVideoTags(video.id, video.tagIds.filter(id => id !== tagId))
  }

  const handleSetRating = async (rating: Rating) => {
    await updateVideoMeta(video.id, { rating })
  }

  const handleSetCountry = async (country: string) => {
    await updateVideoMeta(video.id, { country })
  }

  const handleSetScene = async (scene: string) => {
    await updateVideoMeta(video.id, { scene })
  }

  const handleSetPerson = async (person: string) => {
    await updateVideoMeta(video.id, { person })
  }
  const handleToggleFavorite = async () => {
    await updateVideoMeta(video.id, { favorite: !video.meta.favorite })
  }
  const handleSetStudio = async (studio: string) => {
    await updateVideoMeta(video.id, { studio })
  }
  const handleSetCast = async (cast: string[]) => {
    await updateVideoMeta(video.id, { cast })
  }
  const handleSetSynopsis = async (synopsis: string) => {
    await updateVideoMeta(video.id, { synopsis })
  }

  return (
    <div className="flex h-screen flex-col bg-background">
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-border px-5 py-2 shrink-0">
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0"
          title="Back"
          onClick={() => {
            // window.close() only works on script-opened windows; a normal tab
            // goes back, and a direct entry lands on the library.
            if (window.history.length > 1) navigate(-1)
            else navigate('/')
          }}
        >
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-4">
          <h2 title={video.name} className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{video.name}</h2>
          {contextName && (
            <span
              title={collectionId ? 'Collection playback: auto-advances to the next video' : 'Series playback: auto-advances to the next episode'}
              className="flex shrink-0 items-center gap-1 rounded-md bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary"
            >
              {collectionId ? <ListVideo className="h-3 w-3" /> : <Tv className="h-3 w-3" />}
              <span className="max-w-32 truncate">{contextName}</span>
            </span>
          )}
          <AddToCollectionButton videoIds={[video.id]} />
          <div className="flex min-w-0 max-w-[65%] items-center gap-3 overflow-x-auto whitespace-nowrap text-xs text-muted-foreground [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>span]:shrink-0">
            <span>{formatFileSize(video.size)}</span>
            <span>{video.extension.toUpperCase()}</span>
            <span>{new Date(video.lastModified).toLocaleDateString()}</span>
            {video.meta.resolution && (
              <span className="rounded bg-primary/20 px-1.5 py-0.5 text-[10px] font-bold text-primary">
                {video.meta.resolution}
              </span>
            )}
            {video.meta.orientation && (
              <span className="flex items-center gap-0.5">
                {video.meta.orientation === 'portrait' ? (
                  <Smartphone className="h-3 w-3" />
                ) : (
                  <Monitor className="h-3 w-3" />
                )}
                {ORIENTATION_LABELS[video.meta.orientation]}
              </span>
            )}
            {video.meta.width && video.meta.height && (
              <span>{video.meta.width}x{video.meta.height}</span>
            )}
            {video.meta.durationCategory && (
              <span className="flex items-center gap-0.5">
                <Timer className="h-3 w-3" />
                {DURATION_LABELS[video.meta.durationCategory]}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Video + prev/next sidebar */}
      <div className="flex flex-1 min-h-0">
        <div ref={containerRef} className="relative flex-1 bg-black flex items-center justify-center min-w-0 min-h-0">
          <video
            ref={videoRef}
            key={`${video.id}#${decodeRetry}#${hlsMode ? 'hls' : 'native'}`}
            controls
            autoPlay
            x-webkit-airplay="allow"
            style={videoStyle}
            onClick={handleSurfaceClick}
            onMouseMove={handleTimelineHover}
            onMouseLeave={clearHoverPreview}
            onPointerDown={clearHoverPreview}
            onError={() => {
              // In HLS mode the element is fed by hls.js, whose own error
              // events handle failures — this only fires for the Safari
              // native-HLS path.
              if (hlsMode) { stopHls(); setDecodeFailed(true); return }
              if (!useRemux) { setUseRemux(true); setRemuxing(true) }
              else { setRemuxing(false); setDecodeFailed(true) }
            }}
            onLoadedMetadata={e => {
              setDecodeFailed(false)
              setRemuxing(false)
              const v = e.currentTarget
              // Coming back from a transcode tier to the original file.
              if (!hlsMode && switchSeekRef.current != null) {
                try { v.currentTime = switchSeekRef.current } catch { /* not seekable yet */ }
                switchSeekRef.current = null
              }
              if (v.videoWidth && v.videoHeight) setNaturalAspect(v.videoWidth / v.videoHeight)
            }}
            src={hlsMode ? undefined : `${getVideoStreamUrl(video.id)}${useRemux ? '?remux=1' : ''}`}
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
              setRecommendList(pickRecommendations(video, videos, faceClusters))
              setShowRecommend(true)
            }}
          >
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
                  ? `Live transcode ${hlsQuality}p ${hlsStatus.percent}%${hlsStatus.speed ? ` · ${hlsStatus.speed}x` : ''}`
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

          {/* Playback speed + quality + aspect ratio / fit menu */}
          <div className="absolute right-3 top-3 z-20 flex items-start gap-2">
            <ChapterMenu times={chapterTimes} onSeek={seekToTime} />
            <SpeedMenu rate={playbackRate} onRate={changePlaybackRate} />
            <QualityMenu value={hlsMode ? hlsQuality : 'source'} onPick={handleQualityPick} />
            {castAvailable && (
              <button
                onClick={() => (casting ? castStop() : castRequestConnect())}
                title={casting ? `Casting to ${castDevice ?? 'Chromecast'} — click to stop` : 'Cast to a Chromecast device'}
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
              onTranscode={() => { setDecodeFailed(false); startHls() }}
              onRetry={() => { setDecodeRetry(n => n + 1); setUseRemux(false); setDecodeFailed(false) }}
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
                const current = videos.find(v => v.id === videoId)
                if (current) setRecommendList(pickRecommendations(current, videos, faceClusters))
              }}
              onPlay={v => navigate(`/video/${v.id}`)}
            />
          )}
        </div>

        {/* Playlist sidebar */}
        <aside className="w-48 shrink-0 overflow-hidden border-l border-border p-3">
          <div className="flex h-full flex-col gap-2">
            {contextName && (
              <p className="flex shrink-0 items-center gap-1 text-[10px] font-medium text-muted-foreground" title={contextName}>
                {collectionId ? <ListVideo className="h-3 w-3 shrink-0" /> : <Tv className="h-3 w-3 shrink-0" />}
                <span className="truncate">{collectionId ? 'Collection' : 'Series'}: {contextName}</span>
              </p>
            )}
            {playlist.map(v => (
              <NavThumb
                key={v.id}
                video={v}
                active={v.id === id}
                onClick={() => navigate(`/video/${v.id}${contextQuery}`)}
              />
            ))}
          </div>
        </aside>
      </div>

      {/* Bottom panel: metadata + tags, with the synopsis spanning underneath */}
      <div className="shrink-0 border-t border-border px-5 py-3">
        <div className="flex items-start justify-between gap-4">
        {/* Rating + Country + Scene + Person row */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-6 gap-y-2">
          {/* Watched toggle */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Watched:</span>
            <button
              onClick={handleToggleWatched}
              title={video.watch?.watched ? 'Mark as unwatched (clears progress)' : 'Mark as watched'}
              className="flex items-center gap-1 transition-smooth hover:scale-110"
            >
              {video.watch?.watched ? (
                <CircleCheck className="h-4 w-4 text-primary" />
              ) : (
                <Circle className="h-4 w-4 text-muted-foreground/60 hover:text-primary" />
              )}
              <span className={cn('text-xs', video.watch?.watched ? 'text-primary' : 'text-muted-foreground')}>
                {video.watch?.watched ? 'Watched' : 'Unwatched'}
              </span>
            </button>
          </div>

          {/* Favorite toggle */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Favorite:</span>
            <button
              onClick={handleToggleFavorite}
              title={video.meta.favorite ? 'Remove from favorites' : 'Add to favorites'}
              className="transition-smooth hover:scale-110"
            >
              <Heart className={cn('h-4 w-4', video.meta.favorite ? 'fill-destructive text-destructive' : 'text-muted-foreground/60 hover:text-destructive')} />
            </button>
          </div>

          {/* Star Rating */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Rating:</span>
            <div className="flex items-center gap-0.5">
              {[1, 2, 3, 4, 5].map(i => (
                <button
                  key={i}
                  onClick={() => handleSetRating((video.meta.rating === i ? 0 : i) as Rating)}
                  className="p-0.5 transition-smooth hover:scale-110"
                >
                  <Star
                    className={cn(
                      "h-4 w-4 transition-smooth",
                      i <= video.meta.rating
                        ? "fill-yellow-400 text-yellow-400"
                        : "text-muted-foreground/40 hover:text-yellow-400/60"
                    )}
                  />
                </button>
              ))}
            </div>
          </div>

          {/* Country */}
          <div className="flex items-center gap-2">
            <Globe className="h-3.5 w-3.5 text-muted-foreground" />
            <MetaSelect
              value={video.meta.country}
              options={countries}
              placeholder="Country"
              onChange={handleSetCountry}
              onAddOption={updateCountries}
            />
          </div>

          {/* Scene */}
          <div className="flex items-center gap-2">
            <Clapperboard className="h-3.5 w-3.5 text-muted-foreground" />
            <MetaSelect
              value={video.meta.scene}
              options={scenes}
              placeholder="Scene"
              onChange={handleSetScene}
              onAddOption={updateScenes}
            />
          </div>

          {/* Person */}
          <div className="flex items-center gap-2">
            <Users className="h-3.5 w-3.5 text-muted-foreground" />
            <PersonSelect
              video={video}
              clusters={faceClusters}
              customPersons={persons}
              onChange={handleSetPerson}
              onAddPersons={updatePersons}
            />
          </div>

          {/* Studio */}
          <div className="flex items-center gap-2">
            <Film className="h-3.5 w-3.5 text-muted-foreground" />
            <MetaSelect
              value={video.meta.studio ?? ''}
              options={studioOptions}
              placeholder="Studio"
              onChange={handleSetStudio}
            />
          </div>

          {/* Cast */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Cast:</span>
            <CastField cast={video.meta.cast ?? []} onChange={handleSetCast} />
          </div>
        </div>

        {/* Tags row */}
        <div className="ml-auto flex min-w-0 max-w-[45%] flex-wrap items-center justify-end gap-2 [&>span]:max-w-full [&>span]:break-all">
          <Tag className="h-4 w-4 text-muted-foreground shrink-0" />
          {videoTags.map(tag => (
            <TagBadge
              key={tag.id}
              name={tag.name}
              color={tag.color}
              size="md"
              removable
              onRemove={() => handleRemoveTag(tag.id)}
            />
          ))}
          {availableTags.length > 0 && (
            <AddTagDropdown availableTags={availableTags} onAdd={handleAddTag} />
          )}
          {videoTags.length === 0 && availableTags.length === 0 && (
            <span className="text-xs text-muted-foreground">No tags available</span>
          )}
        </div>
        </div>

        {/* Synopsis row */}
        <div className="mt-2 border-t border-border/60 pt-2">
          <SynopsisField synopsis={video.meta.synopsis} onSave={handleSetSynopsis} />
        </div>
      </div>

      {dialog}
    </div>
  )
}

function NavThumb({ video, active, onClick }: { video: VideoFile; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      title={video.name}
      className={cn(
        "group relative min-h-0 flex-1 overflow-hidden rounded-lg border text-left transition-smooth",
        active
          ? "border-primary"
          : "border-border hover:border-primary/50"
      )}
    >
      <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} className="object-contain group-hover:scale-105" />
      {active && (
        <span className="pointer-events-none absolute left-1 top-1 z-10 rounded bg-primary px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground">
          Now playing
        </span>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-background/95 via-background/60 to-transparent px-1.5 pb-1 pt-4">
        <p className={cn(
          "truncate text-[10px] leading-tight",
          active ? "font-medium text-primary" : "text-foreground"
        )}>
          {video.name}
        </p>
      </div>
    </button>
  )
}
