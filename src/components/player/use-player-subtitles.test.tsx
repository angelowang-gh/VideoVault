import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { usePlayerSubtitles } from './use-player-subtitles'
import type { PlaybackTracks } from '@/lib/types'

// The subtitle capability is the player's most stateful side quest: discovery,
// a per-video remembered pick, an auto-pick chain, uploads and the online
// search. The API is the seam; localStorage is real (the jsdom store).

const api = vi.hoisted(() => ({
  getPlaybackTracks: vi.fn(),
  uploadSubtitle: vi.fn(),
  searchOnlineSubtitles: vi.fn(),
  downloadOnlineSubtitle: vi.fn(),
}))

vi.mock('@/lib/api', () => ({ api }))

vi.mock('../ui/toast', () => ({ toast: vi.fn() }))

function track(id: string, language: string | null): PlaybackTracks['subtitles'][number] {
  return { id, language, label: language ?? id, source: 'sidecar' } as PlaybackTracks['subtitles'][number]
}

const probe: { current: ReturnType<typeof usePlayerSubtitles> | null } = { current: null }
function Harness({ videoId, offlineTracks, isOfflinePlayback, defaultLanguage }: {
  videoId?: string
  offlineTracks?: PlaybackTracks | null
  isOfflinePlayback?: boolean
  defaultLanguage?: string | null
}) {
  probe.current = usePlayerSubtitles({
    videoId,
    offlineTracks: offlineTracks ?? null,
    isOfflinePlayback: isOfflinePlayback ?? false,
    defaultLanguage: defaultLanguage ?? null,
  })
  return null
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  api.getPlaybackTracks.mockResolvedValue({ subtitles: [track('en', 'en'), track('zh', 'zh-CN')], audio: [] })
})

afterEach(() => cleanup())

describe('usePlayerSubtitles', () => {
  it('fetches the track list over the network for an online video', async () => {
    render(<Harness videoId="v1" />)
    await waitFor(() => expect(api.getPlaybackTracks).toHaveBeenCalledWith('v1'))
    await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toHaveLength(2))
  })

  it('an offline video reads the cached list and never touches the network', async () => {
    const cached: PlaybackTracks = { subtitles: [track('cached', 'zh')], audio: [] }
    render(<Harness videoId="v1" isOfflinePlayback offlineTracks={cached} />)
    await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual([expect.objectContaining({ id: 'cached' })]))
    expect(api.getPlaybackTracks).not.toHaveBeenCalled()
  })

  it('drops a remembered pick that no longer exists and falls through to auto-pick', async () => {
    localStorage.setItem('videovault-subtitle:v1', 'gone')
    render(<Harness videoId="v1" />)
    await waitFor(() => expect(api.getPlaybackTracks).toHaveBeenCalled())
    // The stale id is dropped, and because nobody has picked manually yet the
    // auto-pick chain takes over (zh before en). It does not persist itself.
    await waitFor(() => expect(probe.current?.subtitleId).toBe('zh'))
    expect(localStorage.getItem('videovault-subtitle:v1')).toBeNull()

    localStorage.setItem('videovault-subtitle:v1', 'en')
    probe.current = null
    render(<Harness videoId="v1" />)
    await waitFor(() => expect(probe.current?.subtitleId).toBe('en'))
  })

  it('auto-picks by the remembered language when nobody has chosen yet', async () => {
    render(<Harness videoId="v1" defaultLanguage="en" />)
    await waitFor(() => expect(probe.current?.subtitleId).toBe('en'))

    // A manual pick — including switching off — wins for the session.
    await act(async () => { probe.current?.selectSubtitle(null) })
    expect(probe.current?.subtitleId).toBeNull()
    expect(localStorage.getItem('videovault-subtitle:v1')).toBeNull()
  })

  it('an upload refreshes the track list', async () => {
    api.uploadSubtitle.mockResolvedValue({ filename: 'movie.srt' })
    api.getPlaybackTracks
      .mockResolvedValueOnce({ subtitles: [], audio: [] })
      .mockResolvedValueOnce({ subtitles: [track('sidecar', 'en')], audio: [] })
    render(<Harness videoId="v1" />)
    await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual([]))

    await act(async () => { await probe.current?.uploadSubtitle(new File(['1'], 'movie.srt')) })

    expect(api.uploadSubtitle).toHaveBeenCalledWith('v1', expect.objectContaining({ filename: 'movie.srt' }))
    await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toHaveLength(1))
  })

  it('an unconfigured online search is a normal answer, not a thrown error', async () => {
    api.searchOnlineSubtitles.mockResolvedValue({ configured: false, results: [] })
    render(<Harness videoId="v1" />)
    await act(async () => { await probe.current?.searchOnlineSubtitles() })

    expect(probe.current?.onlineError).toContain('VIDEOVAULT_OPENSUBTITLES_API_KEY')
    expect(probe.current?.onlineResults).toEqual([])
    expect(probe.current?.onlineSearching).toBe(false)
  })
})
