import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useResume } from './use-resume'
import type { WatchState } from '@/lib/types'

// offerResume is what a member switch calls while a video is open: the record
// belongs to someone else from then on. The rule mirrors the one on open —
// a position mid-way and not finished is worth asking about — and it must not
// disturb playback when there is nothing to protect.
const midway: WatchState = { position: 60, duration: 600, watched: false, lastPlayedAt: 1 }

function setup() {
  const video = document.createElement('video')
  video.currentTime = 90
  // jsdom has no playback; a resolved promise is all the hook needs.
  video.play = vi.fn().mockResolvedValue(undefined)
  const pause = vi.spyOn(video, 'pause').mockImplementation(() => {})
  const hook = renderHook(() => useResume({ current: video }, 'v1', null))
  return { video, pause, ...hook }
}

describe('useResume.offerResume', () => {
  it('offers a position the new member left mid-way and winds the video to its start', () => {
    const { video, pause, result } = setup()

    let offered = false
    act(() => { offered = result.current.offerResume(midway) })
    expect(offered).toBe(true)

    expect(pause).toHaveBeenCalledTimes(1)
    // "Start from beginning" has to mean it even though the video was at 90 s.
    expect(video.currentTime).toBe(0)
    expect(result.current.resumePendingRef.current).toBe(true)
    expect(result.current.resumeInfo).toEqual({ position: 60, duration: 600 })
    expect(video.play).not.toHaveBeenCalled()
  })

  it('moves a prompt that is already up to the new member’s position', () => {
    const { result } = setup()
    act(() => { result.current.offerResume(midway) })

    act(() => { result.current.offerResume({ ...midway, position: 300 }) })

    expect(result.current.resumeInfo).toEqual({ position: 300, duration: 600 })
    expect(result.current.resumePendingRef.current).toBe(true)
  })

  it('takes the previous member’s prompt down when the new one has nothing to resume', () => {
    const { video, result } = setup()
    act(() => { result.current.offerResume(midway) })
    expect(result.current.resumeInfo).not.toBeNull()

    // The viewer was held at the start over a position that is no longer
    // anyone's to decide about: resuming it would write the previous member's
    // place into this member's record.
    act(() => { result.current.offerResume(null) })

    expect(result.current.resumeInfo).toBeNull()
    expect(result.current.resumePendingRef.current).toBe(false)
    expect(video.play).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['no record', null],
    ['barely started', { ...midway, position: 5 }],
    ['already finished', { ...midway, watched: true }],
  ])('leaves playback alone for %s', (_label, watch) => {
    const { video, pause, result } = setup()

    expect(result.current.offerResume(watch as WatchState | null)).toBe(false)

    expect(pause).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(90)
    expect(result.current.resumePendingRef.current).toBe(false)
    expect(result.current.resumeInfo).toBeNull()
  })
})
