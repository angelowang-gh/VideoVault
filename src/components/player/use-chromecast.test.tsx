import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { CAST_PROGRESS_INTERVAL_MS, useChromecast } from './use-chromecast'

// The Cast Web SDK is not loaded in jsdom; a minimal framework double is put
// on window before each case. Only the surface the sender touches is modelled:
// the context's session, loadMedia and the receiver's media clock.

type Listener = () => void

interface MediaDouble {
  currentTime: number
  duration: number
  playerState: string
  listeners: Map<string, Set<Listener>>
  addListener: (type: string, handler: Listener) => void
  removeListener: (type: string, handler: Listener) => void
}

function makeMedia(position = 0, duration = 100, playerState = 'PLAYING'): MediaDouble {
  const listeners = new Map<string, Set<Listener>>()
  return {
    currentTime: position,
    duration,
    playerState,
    listeners,
    addListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(handler)
    },
    removeListener(type, handler) {
      listeners.get(type)?.delete(handler)
    },
  }
}

function emit(media: MediaDouble, type: string) {
  for (const handler of [...(media.listeners.get(type) ?? [])]) handler()
}

const api = vi.hoisted(() => ({
  getLanAddresses: vi.fn(async () => ({ addresses: [] })),
  getCastToken: vi.fn(async () => ({ token: 't', expiresAt: 0 })),
}))

vi.mock('@/lib/api', () => ({ api }))

const video = { id: 'v_abc', name: 'Clip' }
const mediaUrl = () => ({ url: 'http://h/clip', contentType: 'video/mp4', title: 'Clip', artwork: 'http://h/a' })

let media: MediaDouble
let session: { getCastDevice: () => { friendlyName?: string }; loadMedia: () => Promise<unknown>; endSession: () => void; getMediaSession: () => MediaDouble }
let sessionHandlers: Array<(event: { sessionState: string }) => void>

function install() {
  sessionHandlers = []
  session = {
    getCastDevice: () => ({ friendlyName: 'Living room' }),
    loadMedia: vi.fn(async () => undefined),
    endSession: vi.fn(),
    getMediaSession: () => media,
  }
  const context = {
    setOptions: vi.fn(),
    getCurrentSession: () => session,
    addEventListener: vi.fn((_type: string, handler: (event: { sessionState: string }) => void) => sessionHandlers.push(handler)),
    requestSession: vi.fn(async () => undefined),
  }
  // The message constructors the sender instantiates for loadMedia; plain
  // classes so the load path runs as it does against the real SDK.
  const messages = {
    GenericMediaMetadata: class { title?: string; images?: Array<{ url: string }> },
    MediaInformation: class { contentId = ''; streamType = ''; contentType = ''; metadata: unknown; duration?: number },
    LoadRequest: class { media: unknown; constructor(media: unknown) { this.media = media } },
  }
  ;(window as unknown as { cast: unknown }).cast = { framework: { CastContext: { getInstance: () => context }, messages } }
  return context
}

function startSession() {
  act(() => { for (const handler of sessionHandlers) handler({ sessionState: 'session_started' }) })
}

function endSession() {
  act(() => { for (const handler of sessionHandlers) handler({ sessionState: 'session_ended' }) })
}

const options = () => {
  const calls: Array<{ videoId: string; position: number; duration: number; session: string; seq: number }> = []
  let seq = 0
  return {
    calls,
    progress: {
      enabled: true,
      session: 's1',
      nextSeq: () => ++seq,
      report: (report: { videoId: string; position: number; duration: number; session: string; seq: number }) => { calls.push(report) },
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  media = makeMedia()
  install()
})

afterEach(() => {
  vi.useRealTimers()
  delete (window as unknown as { cast?: unknown }).cast
})

describe('useChromecast progress reporting', () => {
  it('reports the receiver position every five seconds', async () => {
    const { calls, progress } = options()
    const { result } = renderHook(() => useChromecast(video, mediaUrl, progress))
    // The SDK reports availability through its own callback; the hook then
    // configures the context, whose listener list the test drives.
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    await act(async () => { await Promise.resolve() })

    expect(result.current.connected).toBe(true)
    act(() => { media.currentTime = 12; vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    act(() => { media.currentTime = 24; vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    expect(calls.map(call => call.position)).toEqual([12, 24])
    expect(calls[0]).toMatchObject({ videoId: 'v_abc', duration: 100, session: 's1', seq: 1 })
    expect(calls[1].seq).toBe(2)
  })

  it('does not report a position that has not moved', async () => {
    const { calls, progress } = options()
    renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    media.currentTime = 30
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    // 30.4s is the same frame for the library's purposes.
    media.currentTime = 30.4
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    expect(calls).toHaveLength(1)
  })

  it('ignores an idle receiver', async () => {
    const { calls, progress } = options()
    renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    media.currentTime = 99
    media.playerState = 'IDLE'
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    expect(calls).toHaveLength(0)
  })

  it('flushes the final position when the session ends', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    media.currentTime = 77
    endSession()
    expect(calls.map(call => call.position)).toEqual([77])
    // The listener is detached with the session; no further ticks reach it.
    act(() => { media.currentTime = 90; vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    expect(calls).toHaveLength(1)
    unmount()
  })

  it('writes the end position the moment the receiver finishes', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    media.currentTime = 100
    act(() => { emit(media, 'MEDIA_FINISHED') })
    expect(calls.map(call => call.position)).toEqual([100])
    unmount()
  })

  it('writes a remote seek at once instead of at the next tick', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    media.currentTime = 50
    act(() => { emit(media, 'MEDIA_STATUS') })
    expect(calls.map(call => call.position)).toEqual([50])
    unmount()
  })

  it('detaches the media listeners on unmount', async () => {
    const { progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    expect(media.listeners.get('MEDIA_FINISHED')?.size).toBe(1)
    expect(media.listeners.get('MEDIA_STATUS')?.size).toBe(1)
    unmount()
    expect(media.listeners.get('MEDIA_FINISHED')?.size ?? 0).toBe(0)
    expect(media.listeners.get('MEDIA_STATUS')?.size ?? 0).toBe(0)
  })

  it('reports nothing while the switch is off', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, { ...progress, enabled: false }))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    media.currentTime = 40
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    endSession()
    expect(calls).toHaveLength(0)
    expect(media.listeners.size).toBe(0)
    unmount()
  })

  it('reports nothing without a progress reporter', async () => {
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    media.currentTime = 40
    expect(() => act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })).not.toThrow()
    unmount()
  })

  it('ignores a receiver position of zero', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    expect(calls).toHaveLength(0)
    unmount()
  })

  it('tolerates a session whose media has not loaded yet', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    session.getMediaSession = () => null as unknown as MediaDouble
    startSession()
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    endSession()
    expect(calls).toHaveLength(0)
    unmount()
  })

  it('survives a framework that throws when asked for the session', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    startSession()
    ;(window as unknown as { cast: { framework: { CastContext: { getInstance: () => unknown } } } }).cast.framework.CastContext.getInstance = () => { throw new Error('gone') }
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    expect(calls).toHaveLength(0)
    unmount()
  })

  it('keeps polling when the receiver offers no media events', async () => {
    const { calls, progress } = options()
    const { unmount } = renderHook(() => useChromecast(video, mediaUrl, progress))
    const w = window as unknown as { __onGCastApiAvailable?: (loaded: boolean) => void }
    act(() => { w.__onGCastApiAvailable?.(true) })
    const bare = { currentTime: 10, duration: 100, playerState: 'PLAYING' }
    session.getMediaSession = () => bare as unknown as MediaDouble
    startSession()
    act(() => { vi.advanceTimersByTime(CAST_PROGRESS_INTERVAL_MS) })
    expect(calls.map(call => call.position)).toEqual([10])
    expect(() => unmount()).not.toThrow()
  })
})
