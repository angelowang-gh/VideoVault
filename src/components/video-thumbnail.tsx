import { useState, useEffect, useRef, memo } from 'react'
import { useStoreActions } from '@/lib/store'
import { FileVideo } from 'lucide-react'
import { cn } from '@/lib/utils'
import { api, getThumbnailUrl, isLocalClient } from '@/lib/api'
import type { VideoShotsResult } from '@/lib/api'
import { knownShotsList, rememberShotsList } from '@/lib/shots-session-cache'

// Cache failures by URL so a newly selected cover can still load.
const failedThumbUrls = new Set<string>()

// Thumbnails already decoded this session. The grid's virtualization bounds
// how many cards stay mounted, so the <img> can remain mounted for its card's
// whole lifetime — and a card that is unmounted by a far scroll and comes back
// shows its image immediately (the browser re-decodes from cache) instead of
// flashing the spinner again.
const loadedThumbUrls = new Set<string>()

// --- Hover shot preview (video-site style browsing) ---

// The lists themselves live in shots-session-cache, shared with the player:
// a set that lands while a video is open is what the next hover shows.

// These module-level caches live for the whole tab session and would otherwise
// grow with every thumbnail ever seen; they are capped by insertion order
// (Set/Map iterate oldest-first, so dropping the first key evicts the earliest
// entry). Eviction is harmless: a dropped thumbnail flag only re-flashes a
// spinner.
const THUMB_CACHE_LIMIT = 2000

function rememberThumbState(set: Set<string>, url: string) {
  if (set.size >= THUMB_CACHE_LIMIT && !set.has(url)) set.delete(set.values().next().value!)
  set.add(url)
}

const PREVIEW_HOVER_DELAY_MS = 600
const PREVIEW_STEP_MS = 500

// --- Thumbnail load scheduler ---
// A page of cards mounts dozens of <img> tags at once, and the browser only
// opens six parallel connections per origin (in dev, thumbnails are proxied
// through the same origin as the API). A burst of on-demand thumbnail
// generations therefore eats the whole connection pool and API calls — the
// click handlers and status polls — queue behind pending images. The
// scheduler grants src to at most THUMB_LOAD_CONCURRENCY images at a time;
// already-decoded thumbnails bypass the queue because the browser serves
// them from memory without touching the network.
const THUMB_LOAD_CONCURRENCY = 4
let thumbLoadsInFlight = 0
const thumbLoadWaiters: Array<() => void> = []

function acquireThumbLoadSlot(): Promise<void> {
  if (thumbLoadsInFlight < THUMB_LOAD_CONCURRENCY) {
    thumbLoadsInFlight++
    return Promise.resolve()
  }
  return new Promise(resolve => {
    thumbLoadWaiters.push(() => { thumbLoadsInFlight++; resolve() })
  })
}

function releaseThumbLoadSlot(): void {
  const next = thumbLoadWaiters.shift()
  if (next) next() // hands the slot straight to the waiter, count unchanged
  else thumbLoadsInFlight = Math.max(0, thumbLoadsInFlight - 1)
}

function preloadShot(url: string): Promise<void> {
  return new Promise(resolve => {
    const img = new Image()
    img.onload = () => resolve()
    img.onerror = () => resolve()
    img.src = url
  })
}

export const Thumbnail = memo(function Thumbnail({ videoId, coverVersion, className }: { videoId: string; coverVersion?: number; className?: string }) {
  // An action-only subscription: thumbnails render by the dozen, and the
  // stable actions context means a store data change never re-renders them.
  const { registerVisibleDuplicateVideo } = useStoreActions()
  const thumbnailUrl = getThumbnailUrl(videoId, coverVersion)
  const [loaded, setLoaded] = useState(() => loadedThumbUrls.has(thumbnailUrl))
  const [failed, setFailed] = useState(() => failedThumbUrls.has(thumbnailUrl))
  // The image GET is read-only now, so a cold cache answers 404. The host
  // machine then asks the POST generation route and retries the same URL with
  // a cache-busting token; a LAN client just shows the placeholder.
  const [retryToken, setRetryToken] = useState(0)
  const thumbGenerationTried = useRef(false)
  const imageUrl = retryToken === 0
    ? thumbnailUrl
    : `${thumbnailUrl}${thumbnailUrl.includes('?') ? '&' : '?'}retry=${retryToken}`
  // The img's src waits for a scheduler slot; cached thumbnails mount at once.
  const [granted, setGranted] = useState(() => loadedThumbUrls.has(thumbnailUrl))
  const releaseSlotRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    releaseSlotRef.current = null
    // Known-failed URLs render the placeholder without an img, so they never
    // occupy a slot either.
    if (failedThumbUrls.has(thumbnailUrl)) return
    if (loadedThumbUrls.has(thumbnailUrl)) {
      setGranted(true)
      return
    }
    let disposed = false
    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseSlotRef.current = null
      releaseThumbLoadSlot()
    }
    void acquireThumbLoadSlot().then(() => {
      if (disposed) {
        release()
        return
      }
      releaseSlotRef.current = release
      setGranted(true)
    })
    return () => { disposed = true; release() }
  }, [thumbnailUrl, retryToken])

  // The slot is held until the bytes are in (load or error) — that window is
  // exactly the server-side on-demand generation this scheduler bounds.
  const settleThumb = (kind: 'loaded' | 'failed') => {
    releaseSlotRef.current?.()
    if (kind === 'loaded') {
      rememberThumbState(loadedThumbUrls, thumbnailUrl)
      setLoaded(true)
    } else {
      rememberThumbState(failedThumbUrls, thumbnailUrl)
      setFailed(true)
    }
  }

  const handleThumbError = () => {
    if (!isLocalClient || thumbGenerationTried.current) {
      settleThumb('failed')
      return
    }
    // Free the load slot while the generation POST runs; the retry re-acquires.
    thumbGenerationTried.current = true
    releaseSlotRef.current?.()
    api.generateThumbnail(videoId)
      .then(() => setRetryToken(token => token + 1))
      .catch(() => settleThumb('failed'))
  }

  const containerRef = useRef<HTMLDivElement>(null)
  // previewGen invalidates any in-flight loop on leave/unmount; the timer ref
  // is the one pending shot swap.
  const previewGen = useRef(0)
  const previewTimer = useRef<number | null>(null)
  const [preview, setPreview] = useState<{ url: string; idx: number; total: number } | null>(null)

  const clearPreviewTimer = () => {
    if (previewTimer.current !== null) {
      window.clearTimeout(previewTimer.current)
      previewTimer.current = null
    }
  }

  const stopPreview = () => {
    previewGen.current++
    clearPreviewTimer()
    setPreview(null)
  }

  const startPreview = async () => {
    const gen = previewGen.current
    let shots = knownShotsList(videoId)
    if (shots === undefined) {
      // Read-only on purpose: a hover shows what exists and never asks the
      // host to run a capture pass — opening the video does that.
      let fetched: VideoShotsResult
      try {
        fetched = await api.peekVideoShots(videoId)
      } catch {
        // Not generated yet, offline or refused: nothing to preview.
        return
      }
      // A pass another request started is not a list yet, and a miss is not
      // remembered: the next hover reads again instead of staying blank for
      // the whole session.
      if (fetched.pending) return
      shots = fetched.shots.length > 0 ? fetched.shots : null
      rememberShotsList(videoId, shots)
    }
    if (!shots || previewGen.current !== gen) return
    await preloadShot(shots[0].url)
    if (previewGen.current !== gen) return
    setPreview({ url: shots[0].url, idx: 0, total: shots.length })
    let idx = 0
    const tick = () => {
      idx = (idx + 1) % shots!.length
      void preloadShot(shots![idx].url).then(() => {
        if (previewGen.current !== gen) return
        setPreview({ url: shots![idx].url, idx, total: shots!.length })
        previewTimer.current = window.setTimeout(tick, PREVIEW_STEP_MS)
      })
    }
    previewTimer.current = window.setTimeout(tick, PREVIEW_STEP_MS)
  }

  const handleMouseEnter = () => {
    if (failed) return
    previewTimer.current = window.setTimeout(() => { void startPreview() }, PREVIEW_HOVER_DELAY_MS)
  }

  // Unmount or a failed thumbnail must not leave a loop running.
  useEffect(() => () => {
    previewGen.current++
    clearPreviewTimer()
  }, [])
  useEffect(() => {
    if (failed) stopPreview()
  }, [failed])

  // Check actual visibility even for failed images; without an observer, require manual checks.
  useEffect(() => {
    const el = containerRef.current
    if (!el || !('IntersectionObserver' in window)) return
    let unregister: (() => void) | undefined
    let disposed = false
    const observer = new IntersectionObserver(([entry]) => {
      if (disposed) return
      if (entry.isIntersecting && entry.intersectionRatio > 0) {
        if (!unregister) unregister = registerVisibleDuplicateVideo(videoId)
      } else {
        unregister?.()
        unregister = undefined
      }
    }, { rootMargin: '0px', threshold: [0, 0.001] })
    observer.observe(el)
    return () => {
      disposed = true
      observer.disconnect()
      unregister?.()
    }
  }, [videoId, registerVisibleDuplicateVideo])

  if (failed) {
    return (
      <div ref={containerRef} className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-surface to-background">
        <FileVideo className="h-10 w-10 text-muted-foreground/30" />
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={stopPreview}
      className={cn(
        "absolute inset-0 flex items-center justify-center bg-gradient-to-br from-surface to-background",
        preview && "preview-active",
      )}
    >
      <img
        src={granted ? imageUrl : undefined}
        alt=""
        decoding="async"
        onLoad={() => settleThumb('loaded')}
        onError={handleThumbError}
        className={cn(
          // Only transform/opacity may transition here: a blanket `transition:
          // all` turns any incidental property change into a 0.25s animation,
          // and transform transitions on a non-composited img re-rasterize
          // every frame — together that reads as the thumbnails flickering
          // while the pointer sweeps the grid.
          "absolute inset-0 h-full w-full object-cover transform-gpu transition-[transform,opacity] duration-200 ease-out",
          loaded ? "opacity-100" : "opacity-0",
          className,
        )}
      />
      {preview && (
        <img
          key={preview.url}
          src={preview.url}
          alt=""
          decoding="async"
          className={cn("absolute inset-0 h-full w-full object-cover", className)}
        />
      )}
      {preview && (
        <div className="absolute inset-x-0 bottom-0 z-20 h-[3px] bg-black/40">
          <div className="h-full bg-amber-400" style={{ width: `${((preview.idx + 1) / preview.total) * 100}%` }} />
        </div>
      )}
      {!loaded && <div className="h-6 w-6 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />}
    </div>
  )
})
