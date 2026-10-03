import { pinyin } from 'pinyin-pro'
import type { VideoFile } from '../types'

// Deterministic Fisher-Yates: the same seed keeps one shuffle stable across
// re-renders, a new seed reshuffles ("shuffle again").
export function seededShuffle<T>(list: T[], seed: number): T[] {
  const arr = [...list]
  let s = seed >>> 0 || 1
  const rand = () => {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

export function yearOf(timestamp: number): string {
  const year = new Date(timestamp).getFullYear()
  return timestamp && Number.isFinite(year) ? String(year) : 'unknown'
}

// Mirrors the server rule: near the end counts as finished.
function isWatchIncomplete(position: number, duration: number): boolean {
  if (!(duration > 0)) return true
  return position / duration < 0.95 && duration - position > 5
}

// --- Pinyin search ---
// Chinese filenames become searchable by full pinyin ("nihao") and by initials
// ("nh"). Conversion runs once per distinct text and is cached for the session;
// non-Chinese text passes through unchanged, so the extra haystack never hurts.
const pinyinCache = new Map<string, { full: string; initials: string }>()

function getPinyinKeys(text: string): { full: string; initials: string } {
  const cached = pinyinCache.get(text)
  if (cached) return cached
  const options = { toneType: 'none', type: 'array', nonZh: 'consecutive' } as const
  const entry = {
    full: pinyin(text, options).join('').toLowerCase(),
    initials: pinyin(text, { ...options, pattern: 'first' }).join('').toLowerCase(),
  }
  pinyinCache.set(text, entry)
  return entry
}

export function isInProgress(video: VideoFile): boolean {
  const w = video.watch
  return !!w && !w.watched && w.position >= 15 && isWatchIncomplete(w.position, w.duration)
}

export { getPinyinKeys }
