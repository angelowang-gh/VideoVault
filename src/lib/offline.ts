import { isLegacyCodec } from './types'
import type { PlaybackTracks } from './types'

// Offline playback cache: streaming downloads into the Cache API, keyed
// separately from the playback URL (`?offline=1`) so the service worker's
// "never cache /video-stream" rule stays untouched and a cached copy can
// never answer a Range-based playback request. Storage caps keep the browser
// quota meaningful; the registry (localStorage) lets the UI answer "is this
// saved?" without opening every cache entry.

const OFFLINE_CACHE_NAME = 'vv-offline-videos-v1'
const REGISTRY_KEY = 'videovault-offline-registry'

// Per-file and total caps. Modern browsers expose a storage estimate, and
// admission is quota-based (see decideOfflineQuota) — these constants are the
// fallback for engines without one. The per-file cap is 4 GiB: a 1080p feature
// routinely exceeds the old 512 MiB, which made offline mode useless for
// exactly the content people take on a trip.
export const OFFLINE_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024
export const OFFLINE_MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024

// Meta entries (tracks JSON, subtitle VTTs, chapter times) share the video
// cache under namespaced keys, so offline playback gets its subtitles and
// chapters without ever touching the service worker's /api/ no-cache rule.
export function offlineMetaKey(videoId: string, kind: 'tracks' | 'chapters' | `sub-${string}`): string {
  return `vv-offline-meta:${encodeURIComponent(videoId)}:${kind}`
}

// The distinct URL the offline download fetches (and the cache key): the query
// parameter keeps it disjoint from every URL the player streams with, so the
// SW passthrough never meets it.
export function offlineUrlFor(videoId: string): string {
  return `/video-stream/${encodeURIComponent(videoId)}?offline=1`
}

export interface OfflineRegistryEntry {
  videoId: string
  name: string
  size: number
  savedAt: number
}

export function readRegistry(): OfflineRegistryEntry[] {
  try {
    const raw = localStorage.getItem(REGISTRY_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is OfflineRegistryEntry =>
      !!entry && typeof entry === 'object'
      && typeof (entry as OfflineRegistryEntry).videoId === 'string'
      && typeof (entry as OfflineRegistryEntry).size === 'number')
  } catch {
    return []
  }
}

function writeRegistry(entries: OfflineRegistryEntry[]): void {
  try { localStorage.setItem(REGISTRY_KEY, JSON.stringify(entries)) } catch { /* private mode */ }
}

export function registryHas(videoId: string): boolean {
  return readRegistry().some(entry => entry.videoId === videoId)
}

function upsertRegistry(entry: OfflineRegistryEntry): void {
  const next = readRegistry().filter(row => row.videoId !== entry.videoId)
  next.unshift(entry)
  writeRegistry(next)
}

function removeFromRegistry(videoId: string): void {
  writeRegistry(readRegistry().filter(row => row.videoId !== videoId))
}

// Streams the download straight into the Cache API: chunks flow through a
// ReadableStream into cache.put, so the browser spills them to its disk-backed
// storage as they arrive instead of accumulating every ArrayBuffer on the JS
// heap (this is what makes a multi-GiB offline copy viable). The old assembly
// also lost everything when the page closed mid-download; a failed or aborted
// put now leaves no partial entry behind to masquerade as a complete download.
//
// Engines without a streaming cache.put reject the put; the error surfaces to
// the user instead of silently buffering the whole file — the offline limit is
// chosen so a modern browser streams it rather than holding it in JS memory.
async function saveResponseToCache(
  cache: Cache,
  key: string,
  response: Response,
  options: {
    contentType: string
    name: string
    /** Hard stop while streaming: exceeding it errors the stream so nothing is stored. */
    maxBytes?: number
    onProgress?: (downloaded: number) => void
  },
): Promise<number> {
  const storedHeaders = () => {
    const headers = new Headers(response.headers)
    headers.set('Content-Type', options.contentType)
    headers.set('X-VV-Name', encodeURIComponent(options.name))
    headers.set('X-VV-Saved-At', String(Date.now()))
    return headers
  }
  if (!response.body) {
    // No streaming body (very old engines): fall back to buffering.
    const blob = await response.blob()
    await cache.put(key, new Response(blob, { headers: storedHeaders() }))
    return blob.size
  }
  const source = response.body.getReader()
  let downloaded = 0
  let streamError: unknown = null
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await source.read()
      if (done) {
        controller.close()
        return
      }
      if (value) {
        downloaded += value.byteLength
        if (options.maxBytes !== undefined && downloaded > options.maxBytes) {
          streamError = new Error(`The copy (${Math.round(downloaded / 1024 / 1024)} MB) exceeds the offline limit (${Math.round(options.maxBytes / 1024 / 1024)} MB)`)
          controller.error(streamError)
          return
        }
        options.onProgress?.(downloaded)
        controller.enqueue(value)
      }
    },
    async cancel(reason) {
      await source.cancel(reason).catch(() => { /* the download is gone either way */ })
    },
  })
  try {
    await cache.put(key, new Response(stream, { headers: storedHeaders() }))
  } catch (err) {
    await cache.delete(key).catch(() => { /* nothing to clean */ })
    throw streamError ?? err
  }
  return downloaded
}

export interface OfflineDownloadEvents {
  onProgress?: (downloaded: number, totalBytes: number) => void
  /** Fired when the transcoded path failed and the original file is used. */
  onTranscodeFallback?: (reason: string) => void
}

// Quota admission for one download. With a storage estimate the browser's own
// budget decides (10% headroom for the meta entries and other origins); the
// 2 GiB registry-based constant only applies when estimate is unavailable.
// Registry entries whose cache blob was evicted do not count — they occupy
// nothing.
export async function decideOfflineQuota(sizeBytes: number): Promise<{ allowed: boolean; reason: string | null }> {
  if (sizeBytes > OFFLINE_MAX_FILE_BYTES) {
    return { allowed: false, reason: `This file (${Math.round(sizeBytes / 1024 / 1024)} MB) exceeds the offline limit (${Math.round(OFFLINE_MAX_FILE_BYTES / 1024 / 1024)} MB)` }
  }
  const estimate = await offlineStorageEstimate()
  if (estimate && estimate.quotaBytes > 0) {
    const freeBytes = estimate.quotaBytes - estimate.usageBytes
    if (sizeBytes > freeBytes * 0.9) {
      return {
        allowed: false,
        reason: `Not enough browser storage: ${Math.round(freeBytes / 1024 / 1024)} MB free of a ${Math.round(estimate.quotaBytes / 1024 / 1024)} MB quota`,
      }
    }
    return { allowed: true, reason: null }
  }
  const alive = (await listOfflineVideos()).filter(entry => entry.present)
  const usedBytes = alive.reduce((sum, entry) => sum + entry.size, 0)
  if (usedBytes + sizeBytes > OFFLINE_MAX_TOTAL_BYTES) {
    return { allowed: false, reason: `The offline library is full (${Math.round(usedBytes / 1024 / 1024)} MB used). Remove a download first.` }
  }
  return { allowed: true, reason: null }
}

export async function downloadVideoOffline(
  video: { id: string; name: string; size: number; meta?: { codec?: string; undecodable?: boolean }; extension?: string },
  events: OfflineDownloadEvents = {},
): Promise<void> {
  if (typeof caches === 'undefined') throw new Error('This browser does not expose the Cache API needed for offline storage')
  const quota = await decideOfflineQuota(video.size)
  if (!quota.allowed) throw new Error(quota.reason ?? 'Download rejected by storage quota')
  // Undecodable sources transcode first; any prepare/poll/download failure
  // falls back to the original file (a bad-quality offline copy beats none —
  // the error text tells the user what happened).
  const strategy = decideOfflineStrategy({ codec: video.meta?.codec, undecodable: video.meta?.undecodable }, video.extension ?? '')
  if (strategy === 'transcode') {
    try {
      await downloadPreparedTranscode(video, events)
      return
    } catch (err) {
      events.onTranscodeFallback?.(err instanceof Error ? err.message : 'transcode failed')
    }
  }
  const cache = await caches.open(OFFLINE_CACHE_NAME)
  const url = offlineUrlFor(video.id)
  // Streaming fetch with the session cookie (same-origin default). The server
  // answers a plain 200 with the whole file when no Range header is present.
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status})`)
  if (response.status !== 200) throw new Error('The server answered a range request instead of the full file')
  const size = await saveResponseToCache(cache, url, response, {
    contentType: 'application/octet-stream',
    name: video.name,
    onProgress: downloaded => events.onProgress?.(downloaded, video.size),
  })
  upsertRegistry({ videoId: video.id, name: video.name, size, savedAt: Date.now() })
}

export interface OfflineListEntry extends OfflineRegistryEntry {
  present: boolean
}

// Registry joined with the actual cache contents: a registry row whose cache
// entry was evicted (quota pressure) reports present=false.
export async function listOfflineVideos(): Promise<OfflineListEntry[]> {
  const entries = readRegistry()
  if (typeof caches === 'undefined') return entries.map(entry => ({ ...entry, present: false }))
  const cache = await caches.open(OFFLINE_CACHE_NAME)
  const present: OfflineListEntry[] = []
  for (const entry of entries) {
    const match = await cache.match(offlineUrlFor(entry.videoId))
    if (match) present.push({ ...entry, present: true })
    else present.push({ ...entry, present: false })
  }
  return present
}

export async function removeOfflineVideo(videoId: string): Promise<void> {
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(OFFLINE_CACHE_NAME)
    await cache.delete(offlineUrlFor(videoId))
  }
  removeFromRegistry(videoId)
}

export async function clearOfflineVideos(): Promise<void> {
  if (typeof caches !== 'undefined') await caches.delete(OFFLINE_CACHE_NAME)
  writeRegistry([])
}

// A saved copy plays back as a blob URL — fully local, seekable, no network.
export async function loadOfflinePlaybackUrl(videoId: string): Promise<string | null> {
  if (typeof caches === 'undefined') return null
  try {
    const cache = await caches.open(OFFLINE_CACHE_NAME)
    const match = await cache.match(offlineUrlFor(videoId))
    if (!match) return null
    const blob = await match.blob()
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

export async function offlineStorageEstimate(): Promise<{ usageBytes: number; quotaBytes: number } | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null
    const estimate = await navigator.storage.estimate()
    return { usageBytes: estimate.usage ?? 0, quotaBytes: estimate.quota ?? 0 }
  } catch {
    return null
  }
}

// Pure helper for the tests: the progress fraction a UI should show.
export function progressFraction(downloaded: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0
  return Math.min(1, downloaded / totalBytes)
}

// --- Offline playback metadata (subtitles + chapters) ---
// Cached best-effort right after the video lands: the tracks list, one VTT
// text per subtitle track, and the chapter times extracted from the shots
// listing. Everything is optional — a failure only costs that capability
// offline, never the download itself.

export interface OfflinePlaybackMeta {
  tracks: PlaybackTracks | null
  chapters: number[] | null
  /** trackId → VTT text; the player turns these into blob URLs for <track>. */
  trackTexts: Record<string, string>
}

export async function downloadOfflineExtras(videoId: string): Promise<void> {
  if (typeof caches === 'undefined') return
  const cache = await caches.open(OFFLINE_CACHE_NAME)
  const id = encodeURIComponent(videoId)
  // Tracks list + one VTT per track.
  try {
    const tracksResponse = await fetch(`/api/videos/${id}/tracks`, { credentials: 'same-origin' })
    if (tracksResponse.ok) {
      const tracksText = await tracksResponse.text()
      await cache.put(offlineMetaKey(videoId, 'tracks'),
        new Response(tracksText, { headers: { 'Content-Type': 'application/json' } }))
      const parsed = JSON.parse(tracksText) as { subtitles?: Array<{ id: string }> }
      for (const track of parsed.subtitles ?? []) {
        try {
          const vtt = await fetch(`/api/videos/${id}/subtitles/${encodeURIComponent(track.id)}.vtt`, { credentials: 'same-origin' })
          if (vtt.ok) {
            await cache.put(offlineMetaKey(videoId, `sub-${track.id}`),
              new Response(await vtt.text(), { headers: { 'Content-Type': 'text/vtt; charset=utf-8' } }))
          }
        } catch { /* best effort per track */ }
      }
    }
  } catch { /* best effort */ }
  // Chapter times (from the shots listing; images are not cached — offline
  // hover previews are the one capability that stays behind).
  try {
    const shotsResponse = await fetch(`/api/videos/${id}/shots`, { credentials: 'same-origin' })
    if (shotsResponse.ok) {
      const data = await shotsResponse.json() as { shots?: Array<{ time?: number }> }
      const times = (data.shots ?? [])
        .map(shot => shot.time)
        .filter((time): time is number => typeof time === 'number' && Number.isFinite(time))
        .sort((a, b) => a - b)
      if (times.length > 0) {
        await cache.put(offlineMetaKey(videoId, 'chapters'),
          new Response(JSON.stringify(times), { headers: { 'Content-Type': 'application/json' } }))
      }
    }
  } catch { /* best effort */ }
}

export async function loadOfflineMeta(videoId: string): Promise<OfflinePlaybackMeta | null> {
  if (typeof caches === 'undefined') return null
  try {
    const cache = await caches.open(OFFLINE_CACHE_NAME)
    const tracksMatch = await cache.match(offlineMetaKey(videoId, 'tracks'))
    if (!tracksMatch) return null
    const tracks = JSON.parse(await tracksMatch.text()) as PlaybackTracks
    const trackTexts: Record<string, string> = {}
    for (const track of tracks.subtitles ?? []) {
      const sub = await cache.match(offlineMetaKey(videoId, `sub-${track.id}`))
      if (sub) trackTexts[track.id] = await sub.text()
    }
    const chaptersMatch = await cache.match(offlineMetaKey(videoId, 'chapters'))
    const chapters = chaptersMatch ? JSON.parse(await chaptersMatch.text()) as number[] : null
    return { tracks, chapters, trackTexts }
  } catch {
    return null
  }
}


// --- Source strategy: original download vs server-side friendly transcode ---
// A blob of an undecodable source plays nowhere: HEVC/legacy codecs and
// unfriendly containers (avi/ts/wmv...) need the server to produce an
// H.264 MP4 first (routes/stream.ts offline-prepare, reusing the convert
// queue). An unprobed codec is trusted — the player's own fallback chain
// is the arbiter for those.
const UNDECODABLE_CODECS = new Set(['hevc', 'h265', 'vc1', 'mpeg4', 'mpeg2video', 'mpegvideo', 'wmv3', 'vp6', 'vp6f', 'flv1'])
const FRIENDLY_CONTAINERS = new Set(['mp4', 'mov', 'm4v', 'webm', 'mkv'])

export function decideOfflineStrategy(
  meta: { codec?: string; undecodable?: boolean },
  extension: string,
): 'original' | 'transcode' {
  if (meta.undecodable === true) return 'transcode'
  const codec = (meta.codec ?? '').toLowerCase()
  if (codec === '') return 'original'
  if (isLegacyCodec(codec) || UNDECODABLE_CODECS.has(codec)) return 'transcode'
  if (!FRIENDLY_CONTAINERS.has(extension.toLowerCase())) return 'transcode'
  return 'original'
}

// Prepares (transcodes), waits for readiness and downloads the prepared copy.
async function downloadPreparedTranscode(
  video: { id: string; name: string; size: number },
  events: OfflineDownloadEvents,
): Promise<void> {
  const id = encodeURIComponent(video.id)
  const prepare = await fetch(`/api/videos/${id}/offline-prepare`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    credentials: 'same-origin',
  })
  if (!prepare.ok) throw new Error(prepare.status === 403 ? 'Offline transcoding requires signing in with the manager password' : `Transcode prepare failed (HTTP ${prepare.status})`)
  // Poll readiness; a big file transcodes for a while, so the budget is generous.
  const deadline = Date.now() + 30 * 60 * 1000
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 2000))
    const statusResponse = await fetch(`/api/videos/${id}/offline-status`, { credentials: 'same-origin' })
    if (!statusResponse.ok) throw new Error(`Transcode status failed (HTTP ${statusResponse.status})`)
    const status = JSON.parse(await statusResponse.text()) as { data: { ready: boolean; percent: number | null; error: string | null; queued: boolean } }["data"]
    if (status.ready) break
    if (status.error) throw new Error(`Transcode failed: ${status.error}`)
    if (status.percent !== null && status.percent > 0) events.onProgress?.(status.percent / 100 * Math.max(1, video.size), video.size)
    if (Date.now() > deadline) throw new Error('Transcode timed out')
  }
  const cache = await caches.open(OFFLINE_CACHE_NAME)
  const response = await fetch(`/api/videos/${id}/offline-file`, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`Offline copy download failed (HTTP ${response.status})`)
  // The size cap is enforced while streaming: an over-limit copy errors the
  // stream, so cache.put rejects and stores nothing.
  const size = await saveResponseToCache(cache, offlineUrlFor(video.id), response, {
    contentType: 'video/mp4',
    name: video.name,
    maxBytes: OFFLINE_MAX_FILE_BYTES,
    onProgress: downloaded => events.onProgress?.(downloaded, Math.max(1, video.size)),
  })
  upsertRegistry({ videoId: video.id, name: video.name, size, savedAt: Date.now() })
  // The server-side copy served its purpose once downloaded.
  await fetch(`/api/videos/${id}/offline-file`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {})
}
