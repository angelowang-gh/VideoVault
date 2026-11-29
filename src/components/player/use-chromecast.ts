import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '@/lib/api'

// Chromecast sender for the player: lazily loads Google's Cast Web SDK
// (Chrome-only — every other browser simply never reports availability), uses
// the published Default Media Receiver app, and pushes the direct
// /video-stream URL as an absolute, device-reachable address (a Chromecast
// cannot resolve "localhost", so the media origin is the server's LAN IP).
// While a session is live the local element stays paused; navigating to
// another video re-loads the receiver, so casting survives auto-advance.

// Published application ID of Google's built-in Default Media Receiver.
const DEFAULT_MEDIA_RECEIVER_APP_ID = 'CC1AD845'
const CAST_SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1'

interface MediaInformationInstance {
  contentId: string
  streamType: string
  contentType: string
  metadata: unknown
  duration?: number
}

interface CastFramework {
  CastContext: {
    getInstance: () => {
      setOptions: (options: Record<string, unknown>) => void
      getCurrentSession: () => CastSession | null
      addEventListener: (type: string, handler: (event: { sessionState: string }) => void) => void
      requestSession: () => Promise<unknown>
    }
  }
  messages: {
    MediaInformation: new () => MediaInformationInstance
    GenericMediaMetadata: new () => { title?: string; images?: Array<{ url: string }> }
    LoadRequest: new (media: MediaInformationInstance) => Record<string, unknown>
  }
}

interface CastSession {
  getCastDevice: () => { friendlyName?: string } | null
  loadMedia: (request: Record<string, unknown>) => Promise<unknown>
  endSession: (reloadPage: boolean) => void
  // Null until loadMedia resolves; the receiver's own clock for the media.
  getMediaSession?: () => CastMediaSession | null
  addMediaListener?: (type: string, handler: () => void) => void
  removeMediaListener?: (type: string, handler: () => void) => void
}

// The receiver's view of the stream: what the Default Media Receiver reports
// for the loaded media. Only the fields the progress reporter reads are typed.
interface CastMediaSession {
  currentTime?: number
  duration?: number
  // 'IDLE' after the media ends or is stopped; anything else is live media.
  playerState?: string
  addListener?: (type: string, handler: () => void) => void
  removeListener?: (type: string, handler: () => void) => void
}

function framework(): CastFramework | null {
  const w = window as unknown as { cast?: { framework?: CastFramework } }
  return w.cast?.framework ?? null
}

export interface CastMediaInput {
  url: string
  contentType: string
  title: string
  artwork: string
  duration?: number
}

// What the hook reports about the receiver's playback. `session` and `seq`
// come from the player's own progress session, so the server's late-report
// guard treats the cast clock and the local clock as one session instead of
// two that could drag each other backwards.
export interface CastProgressReport {
  videoId: string
  position: number
  duration: number
  session: string
  seq: number
}

export interface CastProgressOptions {
  enabled: boolean
  // Called with a fresh seq on every report; the reporter owns the clock
  // and the dedupe, the player owns persistence and the session identity.
  report: (report: CastProgressReport) => void
  session: string
  nextSeq: () => number
}

export const CAST_PROGRESS_INTERVAL_MS = 5000
// Positions closer than this are the same frame as far as the library cares;
// reporting them would only be churn. Seeking past it is a real change.
const CAST_PROGRESS_MIN_DELTA = 1

export function useChromecast(
  video: { id: string; name: string } | null,
  mediaUrl: (lanOrigin: string) => CastMediaInput | null,
  progress?: CastProgressOptions,
) {
  const [available, setAvailable] = useState(false)
  const [connected, setConnected] = useState(false)
  const [deviceName, setDeviceName] = useState<string | null>(null)
  const mediaUrlRef = useRef(mediaUrl)
  mediaUrlRef.current = mediaUrl

  // Load the SDK once; it calls __onGCastApiAvailable when ready (or never —
  // unsupported browsers stay silent and the button stays hidden).
  useEffect(() => {
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean, reason?: unknown) => void; cast?: { framework?: CastFramework } }
    if (w.cast?.framework) { setAvailable(true); return }
    w.__onGCastApiAvailable = loaded => { if (loaded) setAvailable(true) }
    const script = document.createElement('script')
    script.src = CAST_SDK_URL
    script.async = true
    document.head.appendChild(script)
    return () => { delete w.__onGCastApiAvailable }
  }, [])

  // Configure the receiver app and track the session once the SDK is up.
  useEffect(() => {
    const f = framework()
    if (!available || !f) return
    // The SDK assembles itself from gstatic in stages and can surface a
    // half-initialized framework — present, but missing its enums. Reading
    // one took the whole player page down once, so the documented string
    // literals replace the enum reads and any further SDK surprise degrades
    // to a dead cast button instead of unmounting the player.
    try {
      const context = f.CastContext.getInstance()
      context.setOptions({
        receiverApplicationId: DEFAULT_MEDIA_RECEIVER_APP_ID,
        autoJoinPolicy: 'origin_scoped',
      })
      const onSessionState = (event: { sessionState: string }) => {
        const state = event.sessionState
        if (state === 'session_started' || state === 'session_resumed') {
          setConnected(true)
          setDeviceName(context.getCurrentSession()?.getCastDevice()?.friendlyName ?? 'Chromecast')
        } else if (state === 'session_ended') {
          setConnected(false)
          setDeviceName(null)
        }
      }
      // 'sessionstatechanged' (CastContextEventType.SESSION_STATE_CHANGED) is
      // the one event type the SDK dispatches; the state strings compared in
      // onSessionState are payload values, not event names — registered as
      // types those listeners would never fire.
      context.addEventListener('sessionstatechanged', onSessionState)
      // Covers a session auto-joined before the listener above attached;
      // the normal path is the session_resumed event.
      const existing = context.getCurrentSession()
      if (existing) {
        setConnected(true)
        setDeviceName(existing.getCastDevice()?.friendlyName ?? 'Chromecast')
      }
    } catch { /* half-initialized SDK — cast stays unavailable */ }
  }, [available])

  // Push the current video to the receiver whenever it changes mid-session.
  useEffect(() => {
    const f = framework()
    if (!connected || !video || !f) return
    let session: CastSession | null
    try { session = f.CastContext.getInstance().getCurrentSession() } catch { return }
    if (!session) return
    void (async () => {
      let origin = window.location.origin
      if (/localhost|127\.0\.0\.1/.test(origin)) {
        try {
          const { addresses } = await api.getLanAddresses()
          if (addresses.length > 0) origin = `http://${addresses[0]}:${window.location.port || '80'}`
        } catch { /* fall back to page origin — cast may not reach it */ }
      }
      const media = mediaUrlRef.current(origin)
      if (!media || !f) return
      // The receiver fetches media itself and never carries the session cookie;
      // a token bound to this video keeps casting working behind a password.
      try {
        const { token } = await api.getCastToken(video.id)
        const withToken = (url: string) => `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
        media.url = withToken(media.url)
        media.artwork = withToken(media.artwork)
      } catch { /* older server or open LAN: the plain URL is still reachable */ }
      const metadata = new f.messages.GenericMediaMetadata()
      metadata.title = media.title
      metadata.images = [{ url: media.artwork }]
      const info = new f.messages.MediaInformation()
      info.contentId = media.url
      info.streamType = 'BUFFERED'
      info.contentType = media.contentType
      info.metadata = metadata
      if (media.duration && media.duration > 0) info.duration = media.duration
      await session.loadMedia(new f.messages.LoadRequest(info))
    })().catch(err => console.error('[cast] load failed:', err))
  }, [connected, video])

  // Write the receiver's playback position back to the library. The local
  // element is paused for the whole session, so its progress saver never
  // fires — without this loop a film watched on the TV left no resume point,
  // no history and no watched flag. The receiver is the only clock that
  // matters while casting, so it is read rather than inferred.
  const progressRef = useRef(progress)
  progressRef.current = progress
  useEffect(() => {
    const videoId = video?.id
    if (!connected || !videoId) return
    const options = progressRef.current
    if (!options?.enabled) return
    let lastPosition = -Infinity
    let timer: ReturnType<typeof setInterval> | null = null
    const read = (): CastMediaSession | null => {
      try {
        const session = framework()?.CastContext.getInstance().getCurrentSession()
        return session?.getMediaSession?.() ?? null
      } catch { return null }
    }
    const submit = (media: CastMediaSession) => {
      const position = media.currentTime
      if (typeof position !== 'number' || !Number.isFinite(position) || position <= 0) return
      const duration = typeof media.duration === 'number' && media.duration > 0 ? media.duration : 0
      // Same frame as the last report: nothing new for the library to store.
      if (Math.abs(position - lastPosition) < CAST_PROGRESS_MIN_DELTA) return
      lastPosition = position
      options.report({ videoId, position, duration, session: options.session, seq: options.nextSeq() })
    }
    const tick = () => {
      const media = read()
      if (!media) return
      // A paused receiver is still a position worth keeping — the viewer may
      // stop the TV and come back on a phone. An idle one means the media
      // ended or was replaced, and its currentTime is no longer meaningful.
      if (media.playerState === 'IDLE') return
      submit(media)
    }
    const flush = () => {
      const media = read()
      if (media && media.playerState !== 'IDLE') submit(media)
    }
    timer = setInterval(tick, CAST_PROGRESS_INTERVAL_MS)
    // The receiver signals the end of media itself; the poll may be up to one
    // interval late, which is the difference between "watched" and "99%".
    // MEDIA_STATUS fires on seek/pause/stop too, so a remote-side pause is
    // written immediately rather than at the next tick.
    const mediaListeners: Array<() => void> = []
    const media = read()
    if (media?.addListener) {
      const bindings: Array<[string, () => void]> = [['MEDIA_FINISHED', flush], ['MEDIA_STATUS', tick]]
      for (const [type, handler] of bindings) {
        try {
          media.addListener(type, handler)
          mediaListeners.push(() => media.removeListener?.(type, handler))
        } catch { /* an older receiver without that event — the poll covers it */ }
      }
    }
    // The session ending (user pressed stop, TV slept, Wi-Fi dropped) is the
    // last chance to record where the viewer got to.
    const onHide = () => flush()
    const onVisibility = () => { if (document.hidden) flush() }
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      if (timer) clearInterval(timer)
      for (const detach of mediaListeners) detach()
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onVisibility)
      flush()
    }
  }, [connected, video?.id])

  const requestConnect = useCallback(() => {
    try {
      void framework()?.CastContext.getInstance().requestSession().catch(() => { /* picker dismissed */ })
    } catch { /* SDK not ready — nothing to connect to */ }
  }, [])

  const stop = useCallback(() => {
    try {
      const session = framework()?.CastContext.getInstance().getCurrentSession() ?? null
      session?.endSession(false)
    } catch { /* already gone or SDK not ready */ }
  }, [])

  return { available, connected, deviceName, requestConnect, stop }
}
