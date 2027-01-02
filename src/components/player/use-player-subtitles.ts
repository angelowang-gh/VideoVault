import { useEffect, useRef, useState } from 'react'
import { api } from '@/lib/api'
import { toast } from '../ui/toast'
import { pickDefaultTrack } from './use-subtitle-settings'
import type { OnlineSubtitleCandidate, OnlineSubtitleLanguageOption, PlaybackTracks } from '@/lib/types'

// Subtitle capability of the player: track discovery (sidecar files + streams
// embedded in the container), the per-video remembered choice, the auto-pick
// chain, manual uploads and the opt-in OpenSubtitles search. The page keeps
// only the presentation preferences; everything that answers "which text
// track is showing, and where did it come from" lives here.

const SUBTITLE_STORAGE_PREFIX = 'videovault-subtitle:'

// Mirrors the server's OpenSubtitles language list so the picker is usable
// before the first search response arrives.
export const DEFAULT_ONLINE_LANGUAGES: OnlineSubtitleLanguageOption[] = [
  { code: 'zh-cn', label: '简体中文' },
  { code: 'zh-tw', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
]

export interface PlayerSubtitlesOptions {
  videoId: string | undefined
  // Offline playback swaps the network fetch for the cached track list; the
  // cached subtitle texts themselves become blob URLs in the page.
  offlineTracks: PlaybackTracks | null
  isOfflinePlayback: boolean
  defaultLanguage: string | null
}

export function usePlayerSubtitles({ videoId, offlineTracks, isOfflinePlayback, defaultLanguage }: PlayerSubtitlesOptions) {
  const [playbackTracks, setPlaybackTracks] = useState<PlaybackTracks | null>(null)
  const [subtitleId, setSubtitleId] = useState<string | null>(null)
  // A manual pick — including turning subtitles off — must outlive the auto-pick
  // effect below. localStorage records it, but private mode can refuse that write,
  // and then the effect would silently reset the viewer's choice on the next
  // render. null means "nobody picked yet", false means "manually switched off".
  const manualSubtitleRef = useRef<string | false | null>(null)

  useEffect(() => {
    setPlaybackTracks(null)
    if (!videoId) return
    // Offline playback: the cached tracks list replaces the network fetch.
    if (isOfflinePlayback) { setPlaybackTracks(offlineTracks); return }
    let cancelled = false
    api.getPlaybackTracks(videoId)
      .then(tracks => { if (!cancelled) setPlaybackTracks(tracks) })
      .catch(() => { /* playback does not depend on the track list */ })
    return () => { cancelled = true }
  }, [videoId, isOfflinePlayback, offlineTracks])

  // The chosen subtitle is remembered per video, so reopening an episode keeps
  // the language the viewer picked last time.
  useEffect(() => {
    manualSubtitleRef.current = null
    if (!videoId) { setSubtitleId(null); return }
    try { setSubtitleId(localStorage.getItem(SUBTITLE_STORAGE_PREFIX + videoId)) } catch { setSubtitleId(null) }
  }, [videoId])

  const selectSubtitle = (trackId: string | null) => {
    manualSubtitleRef.current = trackId ?? false
    setSubtitleId(trackId)
    if (!videoId) return
    try {
      if (trackId) localStorage.setItem(SUBTITLE_STORAGE_PREFIX + videoId, trackId)
      else localStorage.removeItem(SUBTITLE_STORAGE_PREFIX + videoId)
    } catch { /* private mode */ }
  }

  // A remembered id can point at a file that was deleted or a renamed stream.
  useEffect(() => {
    if (!playbackTracks || !subtitleId) return
    if (playbackTracks.subtitles.some(track => track.id === subtitleId)) return
    setSubtitleId(null)
    if (videoId) { try { localStorage.removeItem(SUBTITLE_STORAGE_PREFIX + videoId) } catch { /* private mode */ } }
  }, [playbackTracks, subtitleId, videoId])

  // When the video has no remembered track choice, pick one by preference:
  // the remembered default language, then Chinese, then English, then the
  // first track. The per-video choice (set once the user picks manually)
  // always wins over this chain.
  useEffect(() => {
    if (!playbackTracks) return
    // A viewer's own pick wins for the session, whether or not it could be
    // persisted; only a fresh page (or a new video) falls through to the chain.
    if (manualSubtitleRef.current !== null) return
    try { if (localStorage.getItem(SUBTITLE_STORAGE_PREFIX + videoId)) return } catch { return }
    const autoId = pickDefaultTrack(playbackTracks.subtitles, defaultLanguage)
    if (autoId && autoId !== subtitleId) setSubtitleId(autoId)
  }, [playbackTracks, videoId, defaultLanguage, subtitleId])

  // The player page outlives the video it shows: moving to the next episode
  // rerenders this hook instead of remounting it. Every upload and online
  // request is sent for the video that was open when it started, so each one
  // remembers this counter and drops its own answer once the video has moved
  // on — a late response for the previous video must neither refill the menu
  // nor overwrite the new video's track list. The effect below ticks it.
  const generationRef = useRef(0)

  const [uploadingSubtitle, setUploadingSubtitle] = useState(false)
  const subtitleUploadRef = useRef<HTMLInputElement>(null)
  const uploadSubtitle = async (file: File) => {
    if (!videoId) return
    const generation = generationRef.current
    const isCurrent = () => generation === generationRef.current
    setUploadingSubtitle(true)
    try {
      const contentBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1))
        reader.onerror = () => reject(new Error("Could not read the file"))
        reader.readAsDataURL(file)
      })
      const result = await api.uploadSubtitle(videoId, { filename: file.name, contentBase64 })
      // The request named the video it was started for, so the file landed
      // next to that video whatever is on screen by now and the toast below
      // stays true. The track list describes the current video, so an upload
      // that outlived its video only reports, nothing more.
      toast(`Subtitle saved as ${result.filename}`)
      if (!isCurrent()) return
      api.getPlaybackTracks(videoId).then(tracks => { if (isCurrent()) setPlaybackTracks(tracks) }).catch(() => {})
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Subtitle upload failed', 'error')
    } finally {
      // A new video starts with the button free (the effect below), and an
      // upload it is running itself keeps it busy: a stale upload must not
      // speak to either.
      if (isCurrent()) setUploadingSubtitle(false)
    }
  }

  // Online search is opt-in on the server (VIDEOVAULT_OPENSUBTITLES_API_KEY);
  // "not configured" is a normal answer, shown inside the menu rather than as
  // a failure toast. A downloaded file becomes an ordinary sidecar, so the
  // existing track list and persistence pick it up right away.
  const [onlineLanguage, setOnlineLanguage] = useState('zh-cn')
  const [onlineResults, setOnlineResults] = useState<OnlineSubtitleCandidate[] | null>(null)
  const [onlineSearching, setOnlineSearching] = useState(false)
  const [onlineError, setOnlineError] = useState<string | null>(null)
  const [onlineDownloading, setOnlineDownloading] = useState<number | null>(null)

  // Searches for one video can overlap — the menu disables the button while
  // one runs, but the hook does not lean on that. Only the latest search may
  // write the results panel, and each start ticks this counter. Downloads do
  // not tick it: Search stays clickable while one runs, and the download must
  // still refresh the track list when it finishes.
  const searchSeqRef = useRef(0)

  // A new video starts with a clean slate. The busy flags reset here rather
  // than in the operations' finally blocks alone, because those skip the reset
  // once their operation has gone stale.
  useEffect(() => {
    generationRef.current += 1
    setUploadingSubtitle(false)
    setOnlineResults(null)
    setOnlineSearching(false)
    setOnlineError(null)
    setOnlineDownloading(null)
  }, [videoId])

  const searchOnlineSubtitles = async () => {
    if (!videoId) return
    const generation = generationRef.current
    const search = ++searchSeqRef.current
    const isCurrent = () => generation === generationRef.current && search === searchSeqRef.current
    setOnlineSearching(true)
    setOnlineError(null)
    setOnlineResults(null)
    try {
      const data = await api.searchOnlineSubtitles(videoId, onlineLanguage)
      if (!isCurrent()) return
      if (!data.configured) {
        setOnlineError('Online subtitles are not configured. Set VIDEOVAULT_OPENSUBTITLES_API_KEY and restart the server.')
        setOnlineResults([])
        return
      }
      setOnlineResults(data.results)
    } catch (err) {
      if (!isCurrent()) return
      setOnlineError(err instanceof Error ? err.message : 'Online subtitle search failed')
    } finally {
      // A search started for the new video owns the spinner now.
      if (isCurrent()) setOnlineSearching(false)
    }
  }

  const downloadOnlineSubtitle = async (candidate: OnlineSubtitleCandidate) => {
    if (!videoId) return
    const generation = generationRef.current
    // The panel this candidate was picked from. A search started since owns
    // the panel now, and its results are not this download's to dismiss.
    const panel = searchSeqRef.current
    const isCurrent = () => generation === generationRef.current
    setOnlineDownloading(candidate.fileId)
    setOnlineError(null)
    try {
      const saved = await api.downloadOnlineSubtitle(videoId, candidate.fileId, onlineLanguage)
      // The request named the video it was started for, so the file landed
      // next to that video whatever is on screen by now and the toast below
      // stays true. The track list and the pick describe the current video, so
      // a download that outlived its video only reports, nothing more.
      if (isCurrent()) {
        const tracks = await api.getPlaybackTracks(videoId)
        if (isCurrent()) {
          setPlaybackTracks(tracks)
          const target = tracks.subtitles.find(track =>
            track.source === 'sidecar' && track.language?.toLowerCase() === saved.language.toLowerCase())
          if (target) selectSubtitle(target.id)
          if (panel === searchSeqRef.current) setOnlineResults(null)
        }
      }
      toast(`Subtitle saved as ${saved.filename}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Subtitle download failed'
      if (isCurrent()) setOnlineError(message)
      toast(message, 'error')
    } finally {
      if (isCurrent()) setOnlineDownloading(null)
    }
  }

  // The hidden file input the menu's Upload button clicks.
  return {
    playbackTracks,
    subtitleId,
    selectSubtitle,
    uploadingSubtitle,
    subtitleUploadRef,
    uploadSubtitle,
    onlineLanguage,
    setOnlineLanguage,
    onlineResults,
    onlineSearching,
    onlineError,
    onlineDownloading,
    searchOnlineSubtitles,
    downloadOnlineSubtitle,
  }
}
