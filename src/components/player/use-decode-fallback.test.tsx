import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useDecodeFallback } from './use-decode-fallback'

// The escalation ladder — native element → one lossless remux → the fallback
// panel — is what stands between an HEVC library and a black screen. The
// subscription to the shared remux-progress multiplexer and the per-video
// reset are the parts most likely to regress silently.

const remux = vi.hoisted(() => ({
  subscribe: vi.fn(),
  handler: null as null | ((progress: { percent: number; speed: number | null }) => void),
}))
vi.mock('@/lib/remux-progress', () => ({ subscribeRemuxProgress: remux.subscribe }))

const probe: { current: ReturnType<typeof useDecodeFallback> | null } = { current: null }
function Harness({ videoId }: { videoId?: string }) {
  probe.current = useDecodeFallback({ videoId })
  return null
}

beforeEach(() => {
  vi.clearAllMocks()
  remux.handler = null
  remux.subscribe.mockImplementation((_videoId: string, handler: (progress: { percent: number; speed: number | null }) => void) => {
    remux.handler = handler
    return () => { remux.handler = null }
  })
})

afterEach(() => cleanup())

describe('useDecodeFallback', () => {
  it('a new video resets the ladder from the top', async () => {
    const { rerender } = render(<Harness videoId="v1" />)
    await act(async () => { probe.current?.markDecodeFailed() })
    expect(probe.current?.decodeFailed).toBe(true)
    expect(probe.current?.decodeFailedRef.current).toBe(true)

    await act(async () => { rerender(<Harness videoId="v2" />) })
    expect(probe.current?.decodeFailed).toBe(false)
    expect(probe.current?.decodeFailedRef.current).toBe(false)
    expect(probe.current?.decodeRetry).toBe(0)
    expect(probe.current?.useRemux).toBe(false)
  })

  it('the synchronous ref lets onError ignore a remounted element', async () => {
    render(<Harness videoId="v1" />)
    await act(async () => { probe.current?.markDecodeFailed() })
    // The state alone is not enough: the panel remounts the element, whose
    // error would restart a doomed remux. The ref is the synchronous guard.
    expect(probe.current?.decodeFailedRef.current).toBe(true)
    await act(async () => { probe.current?.clearDecodeFailed() })
    expect(probe.current?.decodeFailedRef.current).toBe(false)
  })

  it('reports remux progress only while a remux is in flight', async () => {
    render(<Harness videoId="v1" />)
    expect(remux.subscribe).not.toHaveBeenCalled()

    await act(async () => { probe.current?.setRemuxing(true) })
    expect(remux.subscribe).toHaveBeenCalledWith('v1', expect.any(Function))

    await act(async () => { remux.handler?.({ percent: 42, speed: 1.5 }) })
    expect(probe.current?.remuxStatus).toEqual({ percent: 42, speed: 1.5 })

    await act(async () => { probe.current?.setRemuxing(false) })
    expect(probe.current?.remuxStatus).toBeNull()
  })
})
