import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { useProgressReporter } from './use-progress-reporter'

// The playback clock is the one writer every watcher trusts: three save paths
// (periodic, pause, pagehide keepalive) share one resume guard, and the
// listeners must re-bind to the element each decode retry / quality switch
// remounts it.

const api = vi.hoisted(() => ({ saveProgressKeepalive: vi.fn() }))
vi.mock('@/lib/api', () => ({ api }))

const saveProgress = vi.fn().mockResolvedValue(undefined)

function makeElement() {
  return {
    currentTime: 30,
    duration: 100,
    paused: false,
    ended: false,
    listeners: new Map<string, (e?: unknown) => void>(),
    addEventListener(name: string, handler: (e?: unknown) => void) { this.listeners.set(name, handler) },
    removeEventListener(name: string) { this.listeners.delete(name) },
  }
}

type Element = ReturnType<typeof makeElement>
const probe: { current: { element: Element | null } | null } = { current: null }

function Harness({ videoId, decodeRetry, resumePending }: {
  videoId?: string
  decodeRetry?: number
  resumePending?: boolean
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const resumePendingRef = useRef<boolean>(resumePending ?? false)
  resumePendingRef.current = resumePending ?? false
  const sessionRef = useRef('session-1')
  const nextSeq = useRef(0)
  const element = makeElement()
  // jsdom has no media element internals; the hook only reads fields and
  // binds listeners, so a plain object with the same surface is the seam.
  Object.defineProperty(videoRef, 'current', { value: element as unknown as HTMLVideoElement, configurable: true })
  probe.current = { element }
  useProgressReporter({
    videoRef, videoId, decodeRetry: decodeRetry ?? 0, hlsMode: false,
    resumePendingRef, saveProgress, sessionRef, nextSeq: () => ++nextSeq.current,
  })
  return null
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('useProgressReporter', () => {
  it('saves periodically while playing, with the shared session and a growing seq', async () => {
    render(<Harness videoId="v1" />)
    await vi.advanceTimersByTimeAsync(5000)

    expect(saveProgress).toHaveBeenCalledTimes(1)
    const [, position, duration, meta] = saveProgress.mock.calls[0]
    expect(position).toBe(30)
    expect(duration).toBe(100)
    expect(meta).toEqual({ session: 'session-1', seq: 1 })

    await vi.advanceTimersByTimeAsync(5000)
    expect(saveProgress.mock.calls[1][3]).toEqual({ session: 'session-1', seq: 2 })
  })

  it('a paused element saves nothing on the tick', async () => {
    render(<Harness videoId="v1" />)
    probe.current!.element!.paused = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(saveProgress).not.toHaveBeenCalled()
  })

  it('pause saves at once; pagehide goes out as a keepalive', async () => {
    render(<Harness videoId="v1" />)
    const element = probe.current!.element!

    element.listeners.get('pause')?.()
    expect(saveProgress).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('pagehide'))
    expect(api.saveProgressKeepalive).toHaveBeenCalledTimes(1)
    expect(api.saveProgressKeepalive.mock.calls[0][3]).toEqual({ session: 'session-1', seq: 2 })
  })

  it('a pending resume prompt blocks every write', async () => {
    render(<Harness videoId="v1" resumePending />)
    await vi.advanceTimersByTimeAsync(5000)
    probe.current!.element!.listeners.get('pause')?.()
    window.dispatchEvent(new Event('pagehide'))

    expect(saveProgress).not.toHaveBeenCalled()
    expect(api.saveProgressKeepalive).not.toHaveBeenCalled()
  })

  it('re-binds the listeners when the element is remounted', async () => {
    const { rerender } = render(<Harness videoId="v1" />)
    const first = probe.current!.element!
    expect(first.listeners.get('pause')).toBeTypeOf('function')

    rerender(<Harness videoId="v1" decodeRetry={1} />)
    // The old element's pause listener is gone with the detached element.
    expect(probe.current!.element).not.toBe(first)
    expect(first.listeners.get('pause')).toBeUndefined()
    expect(probe.current!.element!.listeners.get('pause')).toBeTypeOf('function')
  })
})
