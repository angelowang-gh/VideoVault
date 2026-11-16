import { useCallback, useEffect, useState } from 'react'

// Subtitle presentation preferences, remembered globally (like playback
// speed): every video reuses the last-used offset, text size, background and
// default language. The per-video "which track" choice stays separate — it is
// a per-file decision, not a preference.

export type SubtitleFontSize = 'sm' | 'md' | 'lg'

export const SUBTITLE_OFFSET_LIMIT_S = 30
export const SUBTITLE_OFFSET_STEP_S = 0.5

const OFFSET_KEY = 'videovault-sub-offset'
const SIZE_KEY = 'videovault-sub-size'
const BG_KEY = 'videovault-sub-bg'
const LANG_KEY = 'videovault-sub-lang'

function readNumber(key: string): number {
  try {
    const value = Number(localStorage.getItem(key))
    return Number.isFinite(value) ? value : 0
  } catch {
    return 0
  }
}

function readString(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export interface SubtitleSettings {
  /** Timeline shift in seconds; positive delays the cues. */
  offset: number
  setSize: SubtitleFontSize
  backgroundOn: boolean
  /** Preferred language code (e.g. 'zh-CN'); null = no remembered default. */
  defaultLanguage: string | null
}

export function useSubtitleSettings() {
  const [offset, setOffsetState] = useState(() => clampOffset(readNumber(OFFSET_KEY)))
  const [setSize, setSetSizeState] = useState<SubtitleFontSize>(() => {
    const stored = readString(SIZE_KEY)
    return stored === 'sm' || stored === 'lg' ? stored : 'md'
  })
  const [backgroundOn, setBackgroundOnState] = useState(() => readString(BG_KEY) !== 'off')
  const [defaultLanguage, setDefaultLanguageState] = useState<string | null>(() => readString(LANG_KEY))

  const setOffset = useCallback((value: number) => {
    const clamped = clampOffset(value)
    setOffsetState(clamped)
    try { localStorage.setItem(OFFSET_KEY, String(clamped)) } catch { /* private mode */ }
  }, [])

  const nudgeOffset = useCallback((delta: number) => {
    setOffsetState(current => {
      const clamped = clampOffset(current + delta)
      try { localStorage.setItem(OFFSET_KEY, String(clamped)) } catch { /* private mode */ }
      return clamped
    })
  }, [])

  const setSetSize = useCallback((size: SubtitleFontSize) => {
    setSetSizeState(size)
    try { localStorage.setItem(SIZE_KEY, size) } catch { /* private mode */ }
  }, [])

  const setBackgroundOn = useCallback((on: boolean) => {
    setBackgroundOnState(on)
    try { localStorage.setItem(BG_KEY, on ? 'on' : 'off') } catch { /* private mode */ }
  }, [])

  const setDefaultLanguage = useCallback((code: string | null) => {
    setDefaultLanguageState(code)
    try {
      if (code) localStorage.setItem(LANG_KEY, code)
      else localStorage.removeItem(LANG_KEY)
    } catch { /* private mode */ }
  }, [])

  return { offset, setOffset, nudgeOffset, setSize, setSetSize, backgroundOn, setBackgroundOn, defaultLanguage, setDefaultLanguage }
}

function clampOffset(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(SUBTITLE_OFFSET_LIMIT_S, Math.max(-SUBTITLE_OFFSET_LIMIT_S, Math.round(value * 10) / 10))
}

// Cue shifting mutates VTTCue times directly. The baseline map remembers every
// cue's original times so re-applying a new offset is absolute, never
// cumulative. Baselines grow lazily: cues load asynchronously, and a track
// that grew between applications simply extends the baseline for the new cues.
const cueBaselines = new WeakMap<TextTrack, Map<VTTCue, [number, number]>>()

export function applySubtitleOffset(el: HTMLVideoElement | null, offsetSeconds: number): void {
  // offsetSeconds === 0 must still run: it is the "restore the baseline" pass
  // after the user resets a non-zero offset.
  if (!el) return
  for (const track of Array.from(el.textTracks)) {
    if (track.kind !== 'subtitles' || track.cues === null) continue
    let baseline = cueBaselines.get(track)
    if (!baseline) {
      baseline = new Map()
      cueBaselines.set(track, baseline)
    }
    const cues = track.cues
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i] as VTTCue
      if (!baseline.has(cue)) baseline.set(cue, [cue.startTime, cue.endTime])
      const [start, end] = baseline.get(cue)!
      cue.startTime = Math.max(0, start + offsetSeconds)
      cue.endTime = Math.max(0.1, end + offsetSeconds)
    }
  }
}

// Injects the single ::cue rule the preference controls. A dynamic style tag
// (instead of CSS variables) is deliberate: ::cue's property support is
// limited and var() inside it is unreliable across browsers.
export function applyCueStyle(setSize: SubtitleFontSize, backgroundOn: boolean): void {
  const id = 'vv-cue-style'
  let style = document.getElementById(id) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = id
    document.head.appendChild(style)
  }
  const size = setSize === 'sm' ? '0.85em' : setSize === 'lg' ? '1.5em' : '1.1em'
  const background = backgroundOn ? 'rgba(0, 0, 0, 0.6)' : 'transparent'
  style.textContent = `video::cue { font-size: ${size}; background: ${background}; }`
}

// Auto-selection chain for "which track when the video has no remembered
// choice": the remembered default language, then any Chinese, then English,
// then the first track. Exported for tests.
export function pickDefaultTrack<L extends { language: string | null; id: string }>(
  tracks: L[], defaultLanguage: string | null,
): string | null {
  if (tracks.length === 0) return null
  if (defaultLanguage) {
    const exact = tracks.find(track => track.language === defaultLanguage)
    if (exact) return exact.id
    const primary = defaultLanguage.split('-')[0]
    const loose = tracks.find(track => track.language?.split('-')[0] === primary)
    if (loose) return loose.id
  }
  const zh = tracks.find(track => track.language?.startsWith('zh'))
  if (zh) return zh.id
  const en = tracks.find(track => track.language === 'en')
  if (en) return en.id
  return tracks[0].id
}

export function useSubtitlePreferenceEffects(
  el: HTMLVideoElement | null,
  offset: number,
  setSize: SubtitleFontSize,
  backgroundOn: boolean,
): void {
  useEffect(() => { applyCueStyle(setSize, backgroundOn) }, [setSize, backgroundOn])
  // The <video> element is remounted per video / decode retry / HLS switch;
  // the offset rides those identity changes too. A delayed re-apply catches
  // tracks whose cues finish loading after the first pass.
  useEffect(() => {
    applySubtitleOffset(el, offset)
    const timer = setTimeout(() => applySubtitleOffset(el, offset), 1200)
    return () => clearTimeout(timer)
  }, [el, offset])
}
