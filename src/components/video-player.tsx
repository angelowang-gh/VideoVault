import { useApp } from '@/lib/store'
import { api, getVideoStreamUrl, getHlsManifestUrl, isLocalClient } from '@/lib/api'
import { setFaceProcessingPaused } from '@/lib/thumbnail'
import { formatFileSize, formatDuration } from '@/lib/utils'
import { ORIENTATION_LABELS, DURATION_LABELS } from '@/lib/types'
import type { Rating, VideoFile, FaceClusterInfo, VideoShot, HlsTranscodeStatus } from '@/lib/types'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Tag, Star, Monitor, Smartphone, Globe, Clapperboard, Users, Timer, ChevronDown, X, Play, Scaling, Circle, CircleCheck, ListVideo, SkipForward, Tv, Milestone, RefreshCw, FolderOpen, MonitorPlay } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { TagBadge } from './tag-badge'
import { Thumbnail } from './video-card'
import { PersonNameSuggestionsDialog } from './person-name-suggestions'
import { AddToCollectionButton } from './add-to-collection'
import { useState, useRef, useEffect, useMemo } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react'
import { cn } from '@/lib/utils'

/* ── Aspect ratio / display fit ── */
type FitMode = 'contain' | 'cover' | 'fill'
type RatioOption = 'auto' | '16:9' | '4:3' | '3:2' | '1:1' | '2.35:1'

const RATIO_OPTIONS: Array<{ value: RatioOption; label: string }> = [
  { value: 'auto', label: 'Source ratio' },
  { value: '16:9', label: '16:9' },
  { value: '4:3', label: '4:3' },
  { value: '3:2', label: '3:2' },
  { value: '1:1', label: '1:1' },
  { value: '2.35:1', label: '2.35:1' },
]

const FIT_OPTIONS: Array<{ value: FitMode; label: string }> = [
  { value: 'contain', label: 'Fit window' },
  { value: 'cover', label: 'Fill window' },
  { value: 'fill', label: 'Stretch' },
]

const RATIO_VALUES: Record<Exclude<RatioOption, 'auto'>, number> = {
  '16:9': 16 / 9,
  '4:3': 4 / 3,
  '3:2': 3 / 2,
  '1:1': 1,
  '2.35:1': 2.35,
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2]
const PLAYBACK_RATE_STORAGE_KEY = 'videovault-playback-rate'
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

function folderOf(video: VideoFile): string {
  return video.path.replace(/[\\/][^\\/]*$/, '').toLowerCase()
}

/* ── Post-play recommendations ── */

// Similarity first: shared tags weigh most, then person, face clusters and the
// same folder; country and scene are weak signals. Unwatched videos get a
// boost, and equal scores stay random. The ×100 keeps the random tiebreak from
// bridging a full similarity point.
function pickRecommendations(current: VideoFile, videos: VideoFile[], clusters: FaceClusterInfo[]): VideoFile[] {
  const currentTags = new Set(current.tagIds)
  const currentFolder = folderOf(current)
  const clusterIdsByVideo = new Map<string, string[]>()
  for (const cluster of clusters) {
    for (const id of cluster.videoIds) {
      const list = clusterIdsByVideo.get(id)
      if (list) list.push(cluster.id)
      else clusterIdsByVideo.set(id, [cluster.id])
    }
  }
  const currentClusters = new Set(clusterIdsByVideo.get(current.id) ?? [])
  const scored = videos
    .filter(v => v.id !== current.id)
    .map(v => {
      let score = 0
      for (const tid of v.tagIds) if (currentTags.has(tid)) score += 4
      if (current.meta.person && v.meta.person === current.meta.person) score += 4
      for (const cid of clusterIdsByVideo.get(v.id) ?? []) if (currentClusters.has(cid)) score += 2
      if (currentFolder && folderOf(v) === currentFolder) score += 2
      if (current.meta.country && v.meta.country === current.meta.country) score += 1
      if (current.meta.scene && v.meta.scene === current.meta.scene) score += 1
      if (!v.watch?.watched) score += 3
      return { video: v, score: score * 100 + Math.random() * 90 }
    })
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, 15).map(entry => entry.video)
}

function RatioMenu({
  fitMode,
  aspectRatio,
  onFitMode,
  onAspectRatio,
}: {
  fitMode: FitMode
  aspectRatio: RatioOption
  onFitMode: (m: FitMode) => void
  onAspectRatio: (r: RatioOption) => void
}) {
  const [open, setOpen] = useState(false)
  const itemCls = (active: boolean) =>
    cn(
      "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
      active ? "text-primary font-medium" : "text-foreground"
    )
  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        title="Aspect ratio / fit mode"
        className="rounded-md bg-background/70 p-1.5 text-muted-foreground hover:text-foreground transition-smooth"
      >
        <Scaling className="h-4 w-4" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 w-40 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Aspect ratio</p>
            {RATIO_OPTIONS.map(opt => (
              <button key={opt.value} onClick={() => onAspectRatio(opt.value)} className={itemCls(aspectRatio === opt.value)}>
                {opt.label}
              </button>
            ))}
            <div className="mx-2 my-1 border-t border-border" />
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Fit mode</p>
            {FIT_OPTIONS.map(opt => (
              <button key={opt.value} onClick={() => onFitMode(opt.value)} className={itemCls(fitMode === opt.value)}>
                {opt.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function SpeedMenu({ rate, onRate }: {
  rate: number
  onRate: (rate: number) => void
}) {
  const [open, setOpen] = useState(false)
  const itemCls = (active: boolean) =>
    cn(
      "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
      active ? "text-primary font-medium" : "text-foreground"
    )
  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        title="Playback speed"
        className="rounded-md bg-background/70 px-1.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition-smooth"
      >
        {rate}x
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 w-28 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            {SPEED_OPTIONS.map(speed => (
              <button
                key={speed}
                onClick={() => { onRate(speed); setOpen(false) }}
                className={itemCls(rate === speed)}
              >
                {speed === 1 ? '1x (normal)' : `${speed}x`}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function ChapterMenu({ times, onSeek }: {
  times: number[]
  onSeek: (time: number) => void
}) {
  const [open, setOpen] = useState(false)
  const format = (time: number) => {
    const total = Math.floor(time)
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const sec = total % 60
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
    return `${h > 0 ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`
  }
  if (times.length === 0) return null
  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        title="Chapters: jump by scene cuts (Shift+←/→ prev/next)"
        className="flex items-center gap-1 rounded-md bg-background/70 px-1.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition-smooth"
      >
        <Milestone className="h-4 w-4" />
        {times.length}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 max-h-72 w-44 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Scene chapters ({times.length})</p>
            {times.map((time, i) => (
              <button
                key={time}
                onClick={() => { onSeek(time); setOpen(false) }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth"
              >
                <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">#{i + 1}</span>
                <span className="ml-auto tabular-nums text-foreground">{format(time)}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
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
  // On-the-fly HLS transcoding: when even the remuxed stream cannot decode
  // (HEVC, WMV, MPEG-4 part 2...), the fallback panel offers to play the
  // source through a live H.264/AAC transcode instead of only pointing at the
  // system player.
  const [hlsMode, setHlsMode] = useState(false)
  const [hlsStatus, setHlsStatus] = useState<HlsTranscodeStatus | null>(null)
  useEffect(() => {
    setDecodeFailed(false)
    setDecodeRetry(0)
    setUseRemux(false)
    setRemuxing(false)
    setRemuxStatus(null)
    setHlsMode(false)
    setHlsStatus(null)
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
          if (s.error) { setHlsMode(false); setDecodeFailed(true) }
        })
        .catch(() => {})
    }
    poll()
    timer = window.setInterval(poll, 1000)
    return () => { stopped = true; if (timer !== null) clearInterval(timer) }
  }, [hlsMode, videoId])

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
        setHlsMode(false)
        setDecodeFailed(true)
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
          setHlsMode(false)
          setDecodeFailed(true)
        })
      } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari plays HLS natively.
        el.src = manifestUrl
        el.play().catch(() => {})
      } else {
        setHlsMode(false)
        setDecodeFailed(true)
      }
    })()
    return () => {
      cancelled = true
      instance?.destroy()
    }
  }, [hlsMode, videoId])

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

  // Video-site convention: single click toggles playback, double click toggles
  // fullscreen. The pending timer tells the second click of a double-click apart
  // from two separate single clicks.
  const togglePlayback = () => {
    const el = videoRef.current
    if (!el) return
    if (el.paused) el.play().catch(() => {})
    else el.pause()
  }

  const toggleFullscreen = () => {
    const container = containerRef.current
    if (!container) return
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else container.requestFullscreen().catch(() => {})
  }

  const handleSurfaceClick = () => {
    if (resumeInfo || showRecommend) return
    const el = videoRef.current
    if (!el) return
    if (surfaceClickTimer.current !== null) {
      window.clearTimeout(surfaceClickTimer.current)
      surfaceClickTimer.current = null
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

  const handleSurfaceDoubleClick = () => {
    if (surfaceClickTimer.current !== null) {
      window.clearTimeout(surfaceClickTimer.current)
      surfaceClickTimer.current = null
    }
    toggleFullscreen()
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
            style={videoStyle}
            onClick={handleSurfaceClick}
            onDoubleClick={handleSurfaceDoubleClick}
            onMouseMove={handleTimelineHover}
            onMouseLeave={clearHoverPreview}
            onPointerDown={clearHoverPreview}
            onError={() => {
              // In HLS mode the element is fed by hls.js, whose own error
              // events handle failures — this only fires for the Safari
              // native-HLS path.
              if (hlsMode) { setHlsMode(false); setDecodeFailed(true); return }
              if (!useRemux) { setUseRemux(true); setRemuxing(true) }
              else { setRemuxing(false); setDecodeFailed(true) }
            }}
            onLoadedMetadata={e => {
              setDecodeFailed(false)
              setRemuxing(false)
              const v = e.currentTarget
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
                  ? `Live transcode ${hlsStatus.percent}%${hlsStatus.speed ? ` · ${hlsStatus.speed}x` : ''}`
                  : 'Starting live transcode…'}
              </span>
            </div>
          )}

          {/* Playback speed + aspect ratio / fit menu */}
          <div className="absolute right-3 top-3 z-20 flex items-start gap-2">
            <ChapterMenu times={chapterTimes} onSeek={seekToTime} />
            <SpeedMenu rate={playbackRate} onRate={changePlaybackRate} />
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
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/70 backdrop-blur-sm animate-fade-in">
              <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-card-hover animate-scale-in">
                <h3 className="text-sm font-semibold text-foreground">Resume where you left off?</h3>
                <p className="mt-2 text-sm text-muted-foreground">
                  You stopped at {formatDuration(resumeInfo.position)}
                  {resumeInfo.duration > 0 ? ` (total ${formatDuration(resumeInfo.duration)})` : ''}.
                </p>
                <div className="mt-4 flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={startFromBeginning}>Start over</Button>
                  <Button size="sm" onClick={resumePlayback}>Resume</Button>
                </div>
              </div>
            </div>
          )}

          {/* Lossless remux in flight after the native container failed */}
          {remuxing && !decodeFailed && !showRecommend && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/70 backdrop-blur-sm animate-fade-in">
              <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 text-center shadow-card-hover animate-scale-in">
                <div className="mx-auto h-6 w-6 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
                <h3 className="mt-3 text-sm font-semibold text-foreground">Preparing a compatible stream…</h3>
                <p className="mt-2 text-xs tabular-nums text-muted-foreground" aria-live="polite">
                  {remuxStatus && (remuxStatus.percent > 0 || remuxStatus.speed)
                    ? `Remuxing to MP4 (no re-encoding) — ${remuxStatus.percent}%${remuxStatus.speed ? ` · ${remuxStatus.speed}x speed` : ''}`
                    : 'Remuxing the container to MP4 without re-encoding…'}
                </p>
                <p className="mt-1 text-[10px] text-muted-foreground">Large files take a while; this happens only once per video.</p>
              </div>
            </div>
          )}

          {/* Decode-failure fallback: live transcode playback, or the OS player */}
          {decodeFailed && !showRecommend && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/85 backdrop-blur-sm animate-fade-in">
              <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-card-hover text-center animate-scale-in">
                <MonitorPlay className="mx-auto h-8 w-8 text-muted-foreground" />
                <h3 className="mt-2 text-sm font-semibold text-foreground">This browser can't decode this file</h3>
                <p className="mt-2 text-sm text-muted-foreground">
                  {video.meta.codec
                    ? `The video codec (${video.meta.codec.toUpperCase()}) can't be decoded by browsers, so converting the container can't help. Watch it through a live transcode, or open its folder in Explorer.`
                    : 'The container or codec (e.g. HEVC, AVI, WMV) isn\'t supported here. Watch it through a live transcode, or open its folder in Explorer.'}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <Button
                    size="sm"
                    title="Play while the file converts to H.264 in the background"
                    onClick={() => { setDecodeFailed(false); setHlsMode(true) }}
                  >
                    <MonitorPlay className="mr-1 h-3.5 w-3.5" />
                    Transcode &amp; play
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => { setDecodeRetry(n => n + 1); setUseRemux(false); setDecodeFailed(false) }}>Try again</Button>
                  {isLocalClient && (
                    <Button variant="outline" size="sm" onClick={() => void revealFolder()}>
                      <FolderOpen className="mr-1 h-3.5 w-3.5" />
                      Open folder
                    </Button>
                  )}
                </div>
                <p className="mt-3 text-[10px] text-muted-foreground">
                  Transcoding starts playing right away and converts the rest in the background — the whole timeline becomes seekable as the conversion advances.
                </p>
              </div>
            </div>
          )}

          {/* Auto-advance countdown in a collection/series context */}
          {upNext && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/85 backdrop-blur-sm animate-fade-in">
              <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-card-hover animate-scale-in text-center">
                <p className="text-xs text-muted-foreground">
                  Auto-advancing in {countdown}s{collectionId ? '' : ' to the next episode'}
                </p>
                <div className="relative mx-auto mt-3 aspect-video w-56 overflow-hidden rounded-lg border border-border bg-surface">
                  <Thumbnail key={`${upNext.id}:${upNext.meta.cover?.version ?? 0}`} videoId={upNext.id} coverVersion={upNext.meta.cover?.version} />
                </div>
                <p className="mt-2 truncate text-sm font-medium text-foreground" title={upNext.name}>{upNext.name}</p>
                <div className="mt-4 flex justify-center gap-2">
                  <Button variant="outline" size="sm" onClick={cancelUpNext}>Cancel, show picks</Button>
                  <Button size="sm" onClick={playUpNextNow}>
                    <SkipForward className="h-3.5 w-3.5 mr-1" />
                    Play now
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Recommendations after playback ends */}
          {showRecommend && (
            <div className="absolute inset-0 z-20 overflow-y-auto scrollbar-thin bg-background/95 backdrop-blur-sm p-5 animate-fade-in">
              <div className="mb-4 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-foreground">Finished · recommended by tags / people / folder similarity, unwatched first</h3>
                <button
                  onClick={() => setShowRecommend(false)}
                  className="rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,190px),1fr))]">
                {recommendList.map(v => (
                  <a
                    key={v.id}
                    href={`/video/${v.id}`}
                    onClick={e => { e.preventDefault(); navigate(`/video/${v.id}`) }}
                    className="group block"
                  >
                    <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-border bg-surface">
                      <Thumbnail key={`${v.id}:${v.meta.cover?.version ?? 0}`} videoId={v.id} coverVersion={v.meta.cover?.version} className="group-hover:scale-105" />
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-smooth bg-background/30">
                        <div className="h-8 w-8 rounded-full gradient-primary flex items-center justify-center shadow-glow">
                          <Play className="h-3.5 w-3.5 text-primary-foreground ml-0.5" />
                        </div>
                      </div>
                    </div>
                    <div className="mt-1 truncate text-[11px] text-foreground group-hover:text-primary transition-smooth">
                      {v.name}
                    </div>
                  </a>
                ))}
              </div>
              <div className="mt-5 flex justify-center">
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5"
                  title="Re-roll the recommendations"
                  onClick={() => {
                    const current = videos.find(v => v.id === videoId)
                    if (current) setRecommendList(pickRecommendations(current, videos, faceClusters))
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Shuffle
                </Button>
              </div>
            </div>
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

      {/* Bottom panel: metadata + tags */}
      <div className="flex shrink-0 items-start justify-between gap-4 border-t border-border px-5 py-3">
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

function MetaSelect({
  value,
  options,
  placeholder,
  onChange,
  onAddOption,
}: {
  value: string
  options: string[]
  placeholder: string
  onChange: (v: string) => void
  onAddOption?: (nextOptions: string[]) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [newOption, setNewOption] = useState('')
  const [adding, setAdding] = useState(false)

  const handleAddOption = async () => {
    const option = newOption.trim()
    if (!option || !onAddOption || adding) return
    if (options.includes(option)) {
      onChange(option)
      setNewOption('')
      setOpen(false)
      return
    }
    setAdding(true)
    try {
      await onAddOption([...options, option])
      onChange(option)
      setNewOption('')
      setOpen(false)
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className={cn(
          "flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs transition-smooth hover:border-primary",
          value ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {value || placeholder}
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 z-50 mb-1 max-h-48 w-44 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1 shadow-card-hover animate-scale-in">
            <button
              onClick={() => { onChange(''); setOpen(false) }}
              className="flex w-full items-center rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover transition-smooth"
            >
              -- Clear --
            </button>
            {options.map(opt => (
              <button
                key={opt}
                onClick={() => { onChange(opt); setOpen(false) }}
                className={cn(
                  "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
                  opt === value ? "text-primary font-medium" : "text-foreground"
                )}
              >
                {opt}
              </button>
            ))}
            {options.length === 0 && (
              <p className="px-2 py-3 text-xs text-muted-foreground text-center">
                No options yet
              </p>
            )}
            {onAddOption && (
              <div className="sticky bottom-0 -mx-1 -mb-1 border-t border-border bg-popover p-1">
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={newOption}
                    onChange={e => setNewOption(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void handleAddOption()
                      if (e.key === 'Escape') setOpen(false)
                    }}
                    placeholder={`New ${placeholder.toLowerCase()}`}
                    className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddOption()}
                    disabled={adding || !newOption.trim()}
                    className="h-8 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground transition-smooth hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Add
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function PersonSelect({
  video,
  clusters,
  customPersons,
  onChange,
  onAddPersons,
}: {
  video: VideoFile
  clusters: FaceClusterInfo[]
  customPersons: string[]
  onChange: (v: string) => void
  onAddPersons?: (nextPersons: string[]) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [showNameSuggestions, setShowNameSuggestions] = useState(false)
  const [newPerson, setNewPerson] = useState('')
  const [adding, setAdding] = useState(false)
  const detected = clusters.filter(c => c.videoIds.includes(video.id))
  const manual = video.meta.person
  const displayValue = manual || detected.map(c => c.name).join(', ')
  const displayCluster = manual
    ? clusters.find(c => c.name === manual)
    : detected[0]
  const unmatchedCustom = customPersons.filter(p => !clusters.some(c => c.name === p))

  const handleAddPerson = async () => {
    const person = newPerson.trim()
    if (!person || !onAddPersons || adding) return
    const matchingCluster = clusters.find(c => c.name === person)
    if (matchingCluster || customPersons.includes(person)) {
      onChange(person)
      setNewPerson('')
      setOpen(false)
      return
    }
    setAdding(true)
    try {
      await onAddPersons([...customPersons, person])
      onChange(person)
      setNewPerson('')
      setOpen(false)
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="relative flex items-center gap-1">
      <button
        onClick={() => setOpen(!open)}
        className={cn(
          "flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs transition-smooth hover:border-primary max-w-44",
          displayValue ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {displayCluster && (
          <img
            src={displayCluster.repFaceUrl}
            alt=""
            className="h-4 w-4 shrink-0 rounded-full border border-border object-cover"
          />
        )}
        <span className="truncate">{displayValue || 'Person'}</span>
        <ChevronDown className="h-3 w-3 shrink-0" />
      </button>
      <button type="button" onClick={() => { setOpen(false); setShowNameSuggestions(true) }} className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-primary">
        Name suggestions
      </button>
      {showNameSuggestions && <PersonNameSuggestionsDialog key={video.id} video={video} onClose={() => setShowNameSuggestions(false)} />}
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 z-50 mb-1 max-h-56 w-60 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1 shadow-card-hover animate-scale-in">
            <button
              onClick={() => { onChange(''); setOpen(false) }}
              className="flex w-full items-center rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover transition-smooth"
            >
              -- Clear --
            </button>
            {clusters.map(c => {
              const isDetected = c.videoIds.includes(video.id)
              return (
                <button
                  key={c.id}
                  onClick={() => { onChange(c.name); setOpen(false) }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
                    c.name === manual ? "text-primary font-medium" : "text-foreground"
                  )}
                >
                  <img
                    src={c.repFaceUrl}
                    alt=""
                    className="h-6 w-6 shrink-0 rounded-full border border-border object-cover"
                  />
                  <span className="flex-1 truncate text-left">{c.name}</span>
                  {isDetected && (
                    <span
                      title="This person was detected in this video"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                    />
                  )}
                  <span className="shrink-0 text-[10px] text-muted-foreground">{c.videoIds.length}</span>
                </button>
              )
            })}
            {unmatchedCustom.length > 0 && clusters.length > 0 && (
              <div className="mx-2 my-1 border-t border-border" />
            )}
            {unmatchedCustom.map(p => (
              <button
                key={p}
                onClick={() => { onChange(p); setOpen(false) }}
                className={cn(
                  "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
                  p === manual ? "text-primary font-medium" : "text-foreground"
                )}
              >
                {p}
              </button>
            ))}
            {clusters.length === 0 && unmatchedCustom.length === 0 && (
              <p className="px-2 py-3 text-xs text-muted-foreground text-center">
                No people yet
              </p>
            )}
            {onAddPersons && (
              <div className="sticky bottom-0 -mx-1 -mb-1 border-t border-border bg-popover p-1">
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={newPerson}
                    onChange={e => setNewPerson(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void handleAddPerson()
                      if (e.key === 'Escape') setOpen(false)
                    }}
                    placeholder="New person"
                    className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddPerson()}
                    disabled={adding || !newPerson.trim()}
                    className="h-8 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground transition-smooth hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Add
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function AddTagDropdown({ availableTags, onAdd }: { availableTags: Array<{ id: string; name: string; color: string }>; onAdd: (id: string) => void }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="inline-flex items-center gap-1 rounded-full border border-dashed border-muted-foreground/30 px-2.5 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary transition-smooth"
      >
        + Add Tag
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full right-0 z-50 mb-2 w-44 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            {availableTags.map(tag => (
              <button
                key={tag.id}
                onClick={() => { onAdd(tag.id); setOpen(false) }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface-hover transition-smooth"
              >
                <TagBadge name={tag.name} color={tag.color} size="sm" />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
