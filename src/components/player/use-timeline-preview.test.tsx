import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { useTimelinePreview } from './use-timeline-preview'
import { knownShotsList } from '@/lib/shots-session-cache'

// Chapters ride on the scene-cut shot times. The hover bubble needs shot
// images; the chapter menu and the jump navigation work offline from the
// cached chapter list alone. These tests cover both derivations and the
// jump arithmetic — "next" skips a cut you are sitting on, "previous" lands
// at the start before the first cut — plus how an open video waits for a set
// that the host is still capturing.

// The api module is mocked whole; the session list cache it shares with the
// grid hover preview is the real one.
const api = vi.hoisted(() => ({ getVideoShots: vi.fn() }))
vi.mock('@/lib/api', () => ({ api }))

const probe: { current: ReturnType<typeof useTimelinePreview> | null } = { current: null }

function Harness({ videoId, offlineChapters, element }: {
  videoId?: string
  offlineChapters?: number[] | null
  element?: HTMLVideoElement
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  if (element) {
    Object.defineProperty(videoRef, 'current', { value: element, configurable: true })
  }
  probe.current = useTimelinePreview(videoId, videoRef, offlineChapters)
  return null
}

function makeElement(currentTime: number): HTMLVideoElement {
  return { currentTime, duration: 600 } as unknown as HTMLVideoElement
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getVideoShots.mockResolvedValue({ shots: [] })
})

afterEach(() => cleanup())

describe('useTimelinePreview chapters', () => {
  it('derives sorted chapter times from the video shots', async () => {
    api.getVideoShots.mockResolvedValue({
      shots: [{ time: 42, url: 's2' }, { time: 7, url: 's1' }, { time: 300, url: 's3' }],
    })
    render(<Harness videoId="v1" element={makeElement(0)} />)
    await vi.waitFor(() => expect(probe.current?.chapterTimes).toEqual([7, 42, 300]))
  })

  it('offline playback uses the cached chapter list instead of the shots fetch', async () => {
    render(<Harness videoId="v1" offlineChapters={[300, 30]} element={makeElement(0)} />)
    await vi.waitFor(() => expect(probe.current?.chapterTimes).toEqual([30, 300]))
    expect(api.getVideoShots).not.toHaveBeenCalled()
  })

  it('opens without the screenshots and shows the chapters when the set lands', async () => {
    // Opening the video no longer waits for the capture pass: the page is up
    // while getVideoShots is still pending, and nothing is asked twice.
    let land: (value: { shots: Array<{ time: number; url: string }> }) => void = () => {}
    api.getVideoShots.mockReturnValue(new Promise(resolve => { land = resolve }))
    render(<Harness videoId="pending" element={makeElement(0)} />)

    await vi.waitFor(() => expect(api.getVideoShots).toHaveBeenCalledTimes(1))
    expect(probe.current?.chapterTimes).toEqual([])
    expect(probe.current?.hoverShot).toBeNull()

    await act(async () => { land({ shots: [{ time: 12, url: 's1' }, { time: 48, url: 's2' }] }) })
    expect(probe.current?.chapterTimes).toEqual([12, 48])
    expect(api.getVideoShots).toHaveBeenCalledTimes(1)
  })

  it('hands its list to the hover preview, so a set that landed is what the next hover shows', async () => {
    const shots = [{ time: 42, url: 's2' }, { time: 7, url: 's1' }]
    expect(knownShotsList('shared')).toBeUndefined()
    api.getVideoShots.mockResolvedValue({ shots })
    render(<Harness videoId="shared" element={makeElement(0)} />)
    await vi.waitFor(() => expect(probe.current?.chapterTimes).toEqual([7, 42]))
    expect(knownShotsList('shared')).toEqual(shots)
  })

  it('forgets a load that produced nothing, so reopening the video asks again', async () => {
    api.getVideoShots.mockRejectedValueOnce(new Error('Screenshots could not be generated'))
    const first = render(<Harness videoId="retry" element={makeElement(0)} />)
    await vi.waitFor(() => expect(api.getVideoShots).toHaveBeenCalledTimes(1))
    // Let the failed load settle, then leave the page…
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(knownShotsList('retry')).toBeUndefined()
    first.unmount()

    // …and come back: the pass may have succeeded since, so it is asked again.
    api.getVideoShots.mockResolvedValue({ shots: [{ time: 30, url: 's1' }] })
    render(<Harness videoId="retry" element={makeElement(0)} />)
    await vi.waitFor(() => expect(probe.current?.chapterTimes).toEqual([30]))
    expect(api.getVideoShots).toHaveBeenCalledTimes(2)
  })

  it('jumping forward skips the cut the playhead is sitting on', async () => {
    const element = makeElement(42)
    render(<Harness videoId="v1" offlineChapters={[10, 42, 100]} element={element} />)
    await vi.waitFor(() => expect(probe.current?.chapterTimes).toEqual([10, 42, 100]))

    await act(async () => { probe.current?.jumpChapter(1) })
    expect(element.currentTime).toBe(100)
  })

  it('jumping back before the first cut rewinds to the start', async () => {
    const element = makeElement(4)
    render(<Harness videoId="v1" offlineChapters={[10, 100]} element={element} />)
    await vi.waitFor(() => expect(probe.current?.chapterTimes).toEqual([10, 100]))

    await act(async () => { probe.current?.jumpChapter(-1) })
    expect(element.currentTime).toBe(0)
  })

  it('seeking still lands when the element refuses the write once', async () => {
    const element = makeElement(0)
    let refused = true
    Object.defineProperty(element, 'currentTime', {
      get: () => 0,
      set() {
        if (refused) { refused = false; throw new TypeError('metadata not ready') }
      },
      configurable: true,
    })
    render(<Harness videoId="v1" offlineChapters={[50]} element={element} />)
    await vi.waitFor(() => expect(probe.current?.chapterTimes).toEqual([50]))

    // The try/catch around the write is the point: a throw must not escalate.
    expect(() => probe.current?.seekToTime(50)).not.toThrow()
    expect(refused).toBe(false)
  })
})
