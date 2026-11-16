// Offline playback cache: streaming downloads into the Cache API, keyed
// separately from the playback URL (`?offline=1`) so the service worker's
// "never cache /video-stream" rule stays untouched and a cached copy can
// never answer a Range-based playback request. Storage caps keep the browser
// quota meaningful; the registry (localStorage) lets the UI answer "is this
// saved?" without opening every cache entry.

const OFFLINE_CACHE_NAME = 'vv-offline-videos-v1'
const REGISTRY_KEY = 'videovault-offline-registry'

// Per-file and total caps. A 2 GiB library slice fits comfortably inside the
// typical origin quota browsers grant for Cache API storage.
export const OFFLINE_MAX_FILE_BYTES = 512 * 1024 * 1024
export const OFFLINE_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024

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

// Assembles the downloaded stream into one Blob. Chunks accumulate as an
// array and join into a single Blob at the end — the browser may spill Blob
// backing storage to disk, which is what keeps this viable for large files.
async function collectBlob(response: Response, onProgress?: (downloaded: number) => void): Promise<Blob> {
  if (!response.body) return response.blob()
  const reader = response.body.getReader()
  const chunks: BlobPart[] = []
  let downloaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      downloaded += value.byteLength
      onProgress?.(downloaded)
    }
  }
  return new Blob(chunks)
}

export interface OfflineDownloadEvents {
  onProgress?: (downloaded: number, totalBytes: number) => void
}

export async function downloadVideoOffline(
  video: { id: string; name: string; size: number },
  events: OfflineDownloadEvents = {},
): Promise<void> {
  if (typeof caches === 'undefined') throw new Error('This browser does not expose the Cache API needed for offline storage')
  if (video.size > OFFLINE_MAX_FILE_BYTES) {
    throw new Error(`This file (${Math.round(video.size / 1024 / 1024)} MB) exceeds the offline limit (${Math.round(OFFLINE_MAX_FILE_BYTES / 1024 / 1024)} MB)`)
  }
  const existing = readRegistry()
  const usedBytes = existing.reduce((sum, entry) => sum + entry.size, 0)
  if (usedBytes + video.size > OFFLINE_MAX_TOTAL_BYTES) {
    throw new Error(`The offline library is full (${Math.round(usedBytes / 1024 / 1024)} MB used). Remove a download first.`)
  }
  const cache = await caches.open(OFFLINE_CACHE_NAME)
  const url = offlineUrlFor(video.id)
  // Streaming fetch with the session cookie (same-origin default). The server
  // answers a plain 200 with the whole file when no Range header is present.
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status})`)
  if (response.status !== 200) throw new Error('The server answered a range request instead of the full file')
  const blob = await collectBlob(response, downloaded => events.onProgress?.(downloaded, video.size))
  const stored = new Response(blob, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(blob.size),
      'X-VV-Name': encodeURIComponent(video.name),
      'X-VV-Saved-At': String(Date.now()),
    },
  })
  await cache.put(url, stored)
  upsertRegistry({ videoId: video.id, name: video.name, size: blob.size, savedAt: Date.now() })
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
