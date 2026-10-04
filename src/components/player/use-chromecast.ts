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
      SessionState: Record<string, string>
    }
  }
  messages: {
    MediaInformation: new () => MediaInformationInstance
    GenericMediaMetadata: new () => { title?: string; images?: Array<{ url: string }> }
    LoadRequest: new (media: MediaInformationInstance) => Record<string, unknown>
  }
  AutoJoinPolicy: Record<string, string>
}

interface CastSession {
  getCastDevice: () => { friendlyName?: string } | null
  loadMedia: (request: Record<string, unknown>) => Promise<unknown>
  endSession: (reloadPage: boolean) => void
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

export function useChromecast(video: { id: string; name: string } | null, mediaUrl: (lanOrigin: string) => CastMediaInput | null) {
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
    const context = f.CastContext.getInstance()
    context.setOptions({
      receiverApplicationId: DEFAULT_MEDIA_RECEIVER_APP_ID,
      autoJoinPolicy: f.AutoJoinPolicy.ORIGIN_SCOPED,
    })
    const onSessionState = (event: { sessionState: string }) => {
      const started = event.sessionState === f.CastContext.getInstance().SessionState.SESSION_STARTED
      const resumed = event.sessionState === f.CastContext.getInstance().SessionState.SESSION_RESUMED
      const ended = event.sessionState === f.CastContext.getInstance().SessionState.SESSION_ENDED
      if (started || resumed) {
        setConnected(true)
        setDeviceName(context.getCurrentSession()?.getCastDevice()?.friendlyName ?? 'Chromecast')
      } else if (ended) {
        setConnected(false)
        setDeviceName(null)
      }
    }
    context.addEventListener(f.CastContext.getInstance().SessionState.SESSION_STARTED, onSessionState)
    context.addEventListener(f.CastContext.getInstance().SessionState.SESSION_RESUMED, onSessionState)
    context.addEventListener(f.CastContext.getInstance().SessionState.SESSION_ENDED, onSessionState)
    if (context.getCurrentSession()) setConnected(true)
  }, [available])

  // Push the current video to the receiver whenever it changes mid-session.
  useEffect(() => {
    const f = framework()
    const session = f?.CastContext.getInstance().getCurrentSession()
    if (!connected || !session || !video) return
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

  const requestConnect = useCallback(() => {
    const f = framework()
    if (!f) return
    void f.CastContext.getInstance().requestSession().catch(() => { /* picker dismissed */ })
  }, [])

  const stop = useCallback(() => {
    const f = framework()
    const session = f?.CastContext.getInstance().getCurrentSession()
    try { session?.endSession(false) } catch { /* already gone */ }
  }, [])

  return { available, connected, deviceName, requestConnect, stop }
}
