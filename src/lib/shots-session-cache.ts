import type { VideoShot } from './types'

// One shots list per video per session, shared by the grid hover preview and
// the player's timeline: a set that lands while a video is open is what the
// next hover shows. null marks "no shots" so hovering a video without
// screenshots never re-requests. Shot bitmaps themselves are cached by the
// browser (server sends max-age=7d for /api/shots images).
const lists = new Map<string, VideoShot[] | null>()

// The cache lives for the whole tab session and would otherwise grow with
// every video ever seen; it is capped by insertion order (Map iterates
// oldest-first, so dropping the first key evicts the earliest entry).
// Eviction is harmless: a dropped list is re-fetched on the next hover.
const SHOTS_CACHE_LIMIT = 500

export function knownShotsList(videoId: string): VideoShot[] | null | undefined {
  return lists.get(videoId)
}

export function rememberShotsList(videoId: string, shots: VideoShot[] | null): void {
  if (lists.size >= SHOTS_CACHE_LIMIT && !lists.has(videoId)) {
    lists.delete(lists.keys().next().value!)
  }
  lists.set(videoId, shots)
}
