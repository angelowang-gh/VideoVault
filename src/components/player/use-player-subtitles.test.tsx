import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { toast } from '../ui/toast'
import { usePlayerSubtitles } from './use-player-subtitles'
import type { OnlineSubtitleCandidate, OnlineSubtitleSearch, PlaybackTracks } from '@/lib/types'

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

  // The player page is not keyed by video: one hook instance keeps running
  // while the viewer moves on to the next episode. The online search and its
  // downloads are sent for the video that was open when they started, so
  // these tests hold the answers back until the viewer has switched.
  describe('across a video switch', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
      return { promise, resolve, reject }
    }

    const candidate: OnlineSubtitleCandidate = { fileId: 7, language: 'en', release: 'Sunrise', downloads: 100, hearingImpaired: false }
    const found: OnlineSubtitleSearch = { configured: true, results: [candidate], languages: [] }
    // Each video answers with a track named after itself, so a list that
    // belongs to the wrong video is visible in the assertion.
    const tracksOf = (videoId: string): PlaybackTracks => ({ subtitles: [track(`${videoId}-en`, 'en')], audio: [] })
    const onlyTrack = (videoId: string) => [expect.objectContaining({ id: `${videoId}-en` })]

    it('drops the previous video\'s candidates and error on the switch', async () => {
      api.searchOnlineSubtitles.mockResolvedValue(found)
      api.downloadOnlineSubtitle.mockRejectedValue(new Error('disk full'))
      const { rerender } = render(<Harness videoId="a" />)
      await act(async () => { await probe.current?.searchOnlineSubtitles() })
      await act(async () => { await probe.current?.downloadOnlineSubtitle(candidate) })
      expect(probe.current?.onlineResults).toEqual([candidate])
      expect(probe.current?.onlineError).toBe('disk full')

      rerender(<Harness videoId="b" />)

      expect(probe.current?.onlineResults).toBeNull()
      expect(probe.current?.onlineError).toBeNull()
    })

    it('a search that answers after the switch does not refill the menu', async () => {
      const late = deferred<OnlineSubtitleSearch>()
      api.searchOnlineSubtitles.mockReturnValue(late.promise)
      const { rerender } = render(<Harness videoId="a" />)
      let pending: Promise<void> | undefined
      act(() => { pending = probe.current?.searchOnlineSubtitles() })
      expect(probe.current?.onlineSearching).toBe(true)

      rerender(<Harness videoId="b" />)
      expect(probe.current?.onlineSearching).toBe(false)

      await act(async () => { late.resolve(found); await pending })

      expect(probe.current?.onlineResults).toBeNull()
      expect(probe.current?.onlineSearching).toBe(false)
    })

    it('a search that fails after the switch does not surface its error', async () => {
      const late = deferred<OnlineSubtitleSearch>()
      api.searchOnlineSubtitles.mockReturnValue(late.promise)
      const { rerender } = render(<Harness videoId="a" />)
      let pending: Promise<void> | undefined
      act(() => { pending = probe.current?.searchOnlineSubtitles() })

      rerender(<Harness videoId="b" />)

      await act(async () => { late.reject(new Error('opensubtitles down')); await pending })

      expect(probe.current?.onlineError).toBeNull()
      expect(probe.current?.onlineSearching).toBe(false)
    })

    it('the old search answering late does not switch off a new one\'s spinner', async () => {
      const late = deferred<OnlineSubtitleSearch>()
      const fresh = deferred<OnlineSubtitleSearch>()
      api.searchOnlineSubtitles.mockImplementation((videoId: string) => (videoId === 'a' ? late.promise : fresh.promise))
      const { rerender } = render(<Harness videoId="a" />)
      let old: Promise<void> | undefined
      act(() => { old = probe.current?.searchOnlineSubtitles() })

      rerender(<Harness videoId="b" />)
      let current: Promise<void> | undefined
      act(() => { current = probe.current?.searchOnlineSubtitles() })
      expect(probe.current?.onlineSearching).toBe(true)

      await act(async () => { late.resolve(found); await old })

      expect(probe.current?.onlineSearching).toBe(true)
      expect(probe.current?.onlineResults).toBeNull()

      await act(async () => { fresh.resolve({ ...found, results: [{ ...candidate, fileId: 9 }] }); await current })
      expect(probe.current?.onlineSearching).toBe(false)
      expect(probe.current?.onlineResults).toEqual([expect.objectContaining({ fileId: 9 })])
    })

    it('a download that finishes after the switch leaves the new video\'s tracks and pick alone', async () => {
      const late = deferred<{ filename: string; language: string }>()
      api.searchOnlineSubtitles.mockResolvedValue(found)
      api.downloadOnlineSubtitle.mockReturnValue(late.promise)
      api.getPlaybackTracks.mockImplementation((videoId: string) => Promise.resolve(tracksOf(videoId)))
      const { rerender } = render(<Harness videoId="a" />)
      await act(async () => { await probe.current?.searchOnlineSubtitles() })
      let pending: Promise<void> | undefined
      act(() => { pending = probe.current?.downloadOnlineSubtitle(candidate) })
      expect(probe.current?.onlineDownloading).toBe(7)

      rerender(<Harness videoId="b" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b')))
      await waitFor(() => expect(probe.current?.subtitleId).toBe('b-en'))
      expect(probe.current?.onlineDownloading).toBeNull()

      await act(async () => { late.resolve({ filename: 'a.en.srt', language: 'en' }); await pending })

      // The request named a, so the file did land next to a and the toast is
      // still true. The track list and the pick describe b, which never asked.
      expect(toast).toHaveBeenCalledWith('Subtitle saved as a.en.srt')
      expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b'))
      expect(probe.current?.subtitleId).toBe('b-en')
      expect(probe.current?.onlineResults).toBeNull()
      expect(probe.current?.onlineDownloading).toBeNull()
      expect(api.getPlaybackTracks.mock.calls.filter(([videoId]) => videoId === 'a')).toHaveLength(1)
      expect(localStorage.getItem('videovault-subtitle:b')).toBeNull()
    })

    it('an upload that finishes after the switch leaves the new video\'s track list alone', async () => {
      const late = deferred<{ filename: string }>()
      api.uploadSubtitle.mockReturnValue(late.promise)
      api.getPlaybackTracks.mockImplementation((videoId: string) => Promise.resolve(tracksOf(videoId)))
      const { rerender } = render(<Harness videoId="a" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('a')))
      let pending: Promise<void> | undefined
      act(() => { pending = probe.current?.uploadSubtitle(new File(['1'], 'a.srt')) })
      expect(probe.current?.uploadingSubtitle).toBe(true)

      rerender(<Harness videoId="b" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b')))
      // The new video's Upload button is not held by the previous video's upload.
      expect(probe.current?.uploadingSubtitle).toBe(false)

      await act(async () => { late.resolve({ filename: 'a.srt' }); await pending })

      // The file landed next to a and the toast is still true; b's list was
      // never replaced by a's, and a was not asked for its tracks a second time.
      expect(toast).toHaveBeenCalledWith('Subtitle saved as a.srt')
      expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b'))
      expect(api.getPlaybackTracks.mock.calls.filter(([videoId]) => videoId === 'a')).toHaveLength(1)
      expect(probe.current?.uploadingSubtitle).toBe(false)
    })

    it('an upload that fails after the switch reports the failure and nothing else', async () => {
      const late = deferred<{ filename: string }>()
      api.uploadSubtitle.mockReturnValue(late.promise)
      api.getPlaybackTracks.mockImplementation((videoId: string) => Promise.resolve(tracksOf(videoId)))
      const { rerender } = render(<Harness videoId="a" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('a')))
      let pending: Promise<void> | undefined
      act(() => { pending = probe.current?.uploadSubtitle(new File(['1'], 'a.srt')) })

      rerender(<Harness videoId="b" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b')))

      await act(async () => { late.reject(new Error('disk full')); await pending })

      expect(toast).toHaveBeenCalledWith('disk full', 'error')
      expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b'))
      expect(probe.current?.uploadingSubtitle).toBe(false)
    })

    it('a track refresh still in flight at the switch cannot overwrite the new video\'s list', async () => {
      const lateTracks = deferred<PlaybackTracks>()
      let asksForA = 0
      api.uploadSubtitle.mockResolvedValue({ filename: 'a.srt' })
      api.getPlaybackTracks.mockImplementation((videoId: string) => {
        if (videoId !== 'a') return Promise.resolve(tracksOf(videoId))
        asksForA += 1
        return asksForA === 1 ? Promise.resolve(tracksOf('a')) : lateTracks.promise
      })
      const { rerender } = render(<Harness videoId="a" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('a')))
      await act(async () => { await probe.current?.uploadSubtitle(new File(['1'], 'a.srt')) })
      // The upload finished while a was still open, so its refresh went out.
      expect(asksForA).toBe(2)
      expect(probe.current?.uploadingSubtitle).toBe(false)

      rerender(<Harness videoId="b" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b')))

      await act(async () => { lateTracks.resolve({ subtitles: [track('a-zh', 'zh-CN')], audio: [] }) })

      expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b'))
    })

    it('a stale upload finishing late does not switch off the new video\'s own upload button', async () => {
      const forA = deferred<{ filename: string }>()
      const forB = deferred<{ filename: string }>()
      api.uploadSubtitle.mockImplementation((_videoId: string, { filename }: { filename: string }) => (filename === 'a.srt' ? forA.promise : forB.promise))
      api.getPlaybackTracks.mockImplementation((videoId: string) => Promise.resolve(tracksOf(videoId)))
      const { rerender } = render(<Harness videoId="a" />)
      let uploadA: Promise<void> | undefined
      act(() => { uploadA = probe.current?.uploadSubtitle(new File(['1'], 'a.srt')) })

      rerender(<Harness videoId="b" />)
      let uploadB: Promise<void> | undefined
      act(() => { uploadB = probe.current?.uploadSubtitle(new File(['2'], 'b.srt')) })
      expect(probe.current?.uploadingSubtitle).toBe(true)

      await act(async () => { forA.resolve({ filename: 'a.srt' }); await uploadA })

      // b's upload is still running; a's ending says nothing about it.
      expect(probe.current?.uploadingSubtitle).toBe(true)

      await act(async () => { forB.resolve({ filename: 'b.srt' }); await uploadB })

      expect(probe.current?.uploadingSubtitle).toBe(false)
      expect(probe.current?.playbackTracks?.subtitles).toEqual(onlyTrack('b'))
    })
  })

  // The menu disables Search while one is running; these hold the hook to the
  // same contract on its own, without the button.
  describe('overlapping searches for one video', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
      return { promise, resolve, reject }
    }

    const candidate: OnlineSubtitleCandidate = { fileId: 7, language: 'en', release: 'Sunrise', downloads: 100, hearingImpaired: false }
    const older: OnlineSubtitleSearch = { configured: true, results: [candidate], languages: [] }
    const newer: OnlineSubtitleSearch = { ...older, results: [{ ...candidate, fileId: 9 }] }
    const newerResults = [expect.objectContaining({ fileId: 9 })]

    // Two searches back to back, each with its own held-back answer.
    function overlap() {
      const first = deferred<OnlineSubtitleSearch>()
      const second = deferred<OnlineSubtitleSearch>()
      api.searchOnlineSubtitles
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
      render(<Harness videoId="v1" />)
      let firstRun: Promise<void> | undefined
      let secondRun: Promise<void> | undefined
      act(() => { firstRun = probe.current?.searchOnlineSubtitles() })
      act(() => { secondRun = probe.current?.searchOnlineSubtitles() })
      return { first, second, firstRun, secondRun }
    }

    it('a superseded search that answers last does not overwrite the newer results', async () => {
      const { first, second, firstRun, secondRun } = overlap()

      await act(async () => { second.resolve(newer); await secondRun })
      expect(probe.current?.onlineResults).toEqual(newerResults)

      await act(async () => { first.resolve(older); await firstRun })

      expect(probe.current?.onlineResults).toEqual(newerResults)
      expect(probe.current?.onlineSearching).toBe(false)
    })

    it('a superseded search that answers mid-flight does not switch off the newer spinner', async () => {
      const { first, second, firstRun, secondRun } = overlap()

      await act(async () => { first.resolve(older); await firstRun })

      expect(probe.current?.onlineSearching).toBe(true)
      expect(probe.current?.onlineResults).toBeNull()

      await act(async () => { second.resolve(newer); await secondRun })
      expect(probe.current?.onlineResults).toEqual(newerResults)
      expect(probe.current?.onlineSearching).toBe(false)
    })

    it('a superseded search that fails mid-flight does not surface its error', async () => {
      const { first, second, firstRun, secondRun } = overlap()

      await act(async () => { first.reject(new Error('opensubtitles down')); await firstRun })

      expect(probe.current?.onlineError).toBeNull()
      expect(probe.current?.onlineSearching).toBe(true)

      await act(async () => { second.resolve(newer); await secondRun })
      expect(probe.current?.onlineResults).toEqual(newerResults)
    })

    it('a download only dismisses the results it was picked from', async () => {
      const late = deferred<{ filename: string; language: string }>()
      const rerun = deferred<OnlineSubtitleSearch>()
      api.searchOnlineSubtitles
        .mockResolvedValueOnce(older)
        .mockReturnValueOnce(rerun.promise)
      api.downloadOnlineSubtitle.mockReturnValue(late.promise)
      api.getPlaybackTracks
        .mockResolvedValueOnce({ subtitles: [], audio: [] })
        .mockResolvedValueOnce({ subtitles: [track('dl-en', 'en')], audio: [] })
      render(<Harness videoId="v1" />)
      await waitFor(() => expect(probe.current?.playbackTracks?.subtitles).toEqual([]))
      await act(async () => { await probe.current?.searchOnlineSubtitles() })
      let pending: Promise<void> | undefined
      act(() => { pending = probe.current?.downloadOnlineSubtitle(candidate) })
      // The viewer searches again while the download is still running.
      await act(async () => { rerun.resolve(newer); await probe.current?.searchOnlineSubtitles() })
      expect(probe.current?.onlineResults).toEqual(newerResults)

      await act(async () => { late.resolve({ filename: 'v1.en.srt', language: 'en' }); await pending })

      // The download still lands: the track list refreshes and picks the new
      // sidecar. The newer results stay — they are not the panel the
      // candidate came from.
      expect(toast).toHaveBeenCalledWith('Subtitle saved as v1.en.srt')
      expect(probe.current?.playbackTracks?.subtitles).toEqual([expect.objectContaining({ id: 'dl-en' })])
      expect(probe.current?.subtitleId).toBe('dl-en')
      expect(probe.current?.onlineResults).toEqual(newerResults)
    })
  })
})
