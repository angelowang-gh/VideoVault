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

// --- Chunked offline storage ---
// New downloads split the file into fixed chunks under /offline-stream/<id>,
// with a small JSON index (`?index=1`) holding the geometry. Two reasons:
// a multi-GiB Cache API entry can fail to commit as one put, and playback
// through the service worker can answer Range requests by reading only the
// chunks that overlap the requested window. The legacy whole-file key above
// stays readable so copies saved by older builds keep playing.
export const OFFLINE_CHUNK_BYTES = 8 * 1024 * 1024

// The player points <video> at this URL when a chunked copy exists; the
// service worker (public/sw.js) answers it from the cache, including 206s.
export function offlineStreamUrlFor(videoId: string): string {
  return `/offline-stream/${encodeURIComponent(videoId)}`
}

export function offlineChunkUrl(videoId: string, index: number): string {
  return `${offlineStreamUrlFor(videoId)}?chunk=${index}`
}

export function offlineIndexUrl(videoId: string): string {
  return `${offlineStreamUrlFor(videoId)}?index=1`
}

export interface OfflineChunkIndex {
  videoId: string
  name: string
  totalBytes: number
  chunkSize: number
  chunkCount: number
  contentType: string
  /** False while a download is incomplete (chunks are kept for resume). */
  complete: boolean
  savedAt: number
}

// Chunk geometry. The last chunk is short (or zero-length for an empty file,
// which never reaches here — a video always has bytes).
export function offlineChunkCount(totalBytes: number, chunkSize = OFFLINE_CHUNK_BYTES): number {
  if (totalBytes <= 0) return 0
  return Math.ceil(totalBytes / chunkSize)
}

export function offlineChunkRange(index: number, totalBytes: number, chunkSize = OFFLINE_CHUNK_BYTES): { start: number; end: number } {
  const start = index * chunkSize
  return { start, end: Math.min(totalBytes - 1, start + chunkSize - 1) }
}

// Parses the single-range `Content-Range: bytes a-b/total` the server emits.
// Multi-range and `*` totals are not produced by our own endpoints.
export function parseContentRange(header: string | null): { start: number; end: number; total: number } | null {
  if (!header) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (![start, end, total].every(Number.isSafeInteger)) return null
  if (start > end || total <= 0 || end >= total) return null
  return { start, end, total }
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

async function readChunkIndex(videoId: string, cache?: Cache): Promise<OfflineChunkIndex | null> {
  if (!cache && typeof caches === 'undefined') return null
  try {
    const opened = cache ?? await caches.open(OFFLINE_CACHE_NAME)
    const match = await opened.match(offlineIndexUrl(videoId))
    if (!match) return null
    const parsed = JSON.parse(await match.text()) as OfflineChunkIndex
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.totalBytes !== 'number' || typeof parsed.chunkSize !== 'number'
      || typeof parsed.chunkCount !== 'number' || parsed.chunkSize <= 0) return null
    return parsed
  } catch {
    return null
  }
}

async function writeChunkIndex(cache: Cache, index: OfflineChunkIndex): Promise<void> {
  await cache.put(offlineIndexUrl(index.videoId),
    new Response(JSON.stringify(index), { headers: { 'Content-Type': 'application/json' } }))
}

async function writeChunk(cache: Cache, videoId: string, index: number, bytes: Uint8Array): Promise<void> {
  await cache.put(offlineChunkUrl(videoId, index), new Response(bytes, {
    headers: { 'Content-Type': 'application/octet-stream', 'X-VV-Bytes': String(bytes.byteLength) },
  }))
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
  // Ask for the first chunk. A 206 means the server honours Range and the
  // file is stored chunk by chunk (resumable, memory-bounded); a 200 means an
  // engine/proxy ignored the header, so fall back to the whole-file put.
  const first = await fetch(url, {
    credentials: 'same-origin',
    headers: { Range: `bytes=0-${OFFLINE_CHUNK_BYTES - 1}` },
  })
  if (!first.ok) throw new Error(`Download failed (HTTP ${first.status})`)
  if (first.status === 206) {
    await downloadOriginalChunked(cache, video, url, first, events)
    return
  }
  if (first.status !== 200) throw new Error('The server answered an unexpected status for a range request')
  const size = await saveResponseToCache(cache, url, first, {
    contentType: first.headers.get('Content-Type') ?? 'application/octet-stream',
    name: video.name,
    onProgress: downloaded => events.onProgress?.(downloaded, video.size),
  })
  upsertRegistry({ videoId: video.id, name: video.name, size, savedAt: Date.now() })
}

// Downloads the original file one Range request at a time. Chunks already in
// the cache with the expected length are skipped, so an interrupted download
// resumes instead of restarting; each chunk is length-checked before it is
// stored, and the index only flips to complete after the final byte.
async function downloadOriginalChunked(
  cache: Cache,
  video: { id: string; name: string },
  url: string,
  first: Response,
  events: OfflineDownloadEvents,
): Promise<void> {
  const firstRange = parseContentRange(first.headers.get('Content-Range'))
  if (!firstRange || firstRange.start !== 0) throw new Error('The server did not report the file size')
  const totalBytes = firstRange.total
  if (totalBytes > OFFLINE_MAX_FILE_BYTES) {
    await first.body?.cancel().catch(() => { /* nothing stored */ })
    throw new Error(`This file (${Math.round(totalBytes / 1024 / 1024)} MB) exceeds the offline limit (${Math.round(OFFLINE_MAX_FILE_BYTES / 1024 / 1024)} MB)`)
  }
  const chunkCount = offlineChunkCount(totalBytes)
  const previous = await readChunkIndex(video.id, cache)
  const resumable = previous !== null && previous.totalBytes === totalBytes
    && previous.chunkSize === OFFLINE_CHUNK_BYTES && previous.chunkCount === chunkCount
  if (previous && !resumable) {
    for (let chunk = 0; chunk < previous.chunkCount; chunk++) {
      await cache.delete(offlineChunkUrl(video.id, chunk))
    }
  }
  const index: OfflineChunkIndex = {
    videoId: video.id,
    name: video.name,
    totalBytes,
    chunkSize: OFFLINE_CHUNK_BYTES,
    chunkCount,
    contentType: first.headers.get('Content-Type') ?? 'video/mp4',
    complete: false,
    savedAt: Date.now(),
  }
  await writeChunkIndex(cache, index)

  let downloaded = 0
  let firstUsed = false
  for (let chunk = 0; chunk < chunkCount; chunk++) {
    const { start, end } = offlineChunkRange(chunk, totalBytes)
    const expected = end - start + 1
    if (resumable) {
      const existing = await cache.match(offlineChunkUrl(video.id, chunk))
      if (existing && (await existing.blob()).size === expected) {
        downloaded += expected
        events.onProgress?.(downloaded, totalBytes)
        continue
      }
    }
    let bytes: Uint8Array
    if (chunk === 0 && !firstUsed) {
      firstUsed = true
      bytes = new Uint8Array(await first.arrayBuffer())
    } else {
      const response = await fetch(url, {
        credentials: 'same-origin',
        headers: { Range: `bytes=${start}-${end}` },
      })
      if (response.status !== 206) throw new Error(`Chunk ${chunk} download failed (HTTP ${response.status})`)
      const range = parseContentRange(response.headers.get('Content-Range'))
      if (!range || range.start !== start) throw new Error(`Chunk ${chunk} came back out of range`)
      bytes = new Uint8Array(await response.arrayBuffer())
    }
    if (bytes.byteLength !== expected) {
      throw new Error(`Chunk ${chunk} is ${bytes.byteLength} bytes, expected ${expected}`)
    }
    await writeChunk(cache, video.id, chunk, bytes)
    downloaded += expected
    events.onProgress?.(downloaded, totalBytes)
  }
  // Chunk 0 was already cached: the initial response body is never read.
  if (!firstUsed) await first.body?.cancel().catch(() => { /* the cache copy wins */ })

  index.complete = true
  index.savedAt = Date.now()
  await writeChunkIndex(cache, index)
  upsertRegistry({ videoId: video.id, name: video.name, size: totalBytes, savedAt: Date.now() })
}

// Chunks an already-streaming response (the server-side prepared transcode,
// which is served whole). Resume is not possible on this path, so a failure
// removes every chunk it wrote instead of leaving a half copy behind.
async function saveResponseAsChunks(
  cache: Cache,
  videoId: string,
  name: string,
  response: Response,
  contentType: string,
  options: { maxBytes?: number; onProgress?: (downloaded: number) => void },
): Promise<number> {
  let written = 0
  let pending: Uint8Array[] = []
  let pendingBytes = 0
  let chunkCount = 0
  const flush = async () => {
    const merged = new Uint8Array(pendingBytes)
    let offset = 0
    for (const part of pending) {
      merged.set(part, offset)
      offset += part.byteLength
    }
    pending = []
    pendingBytes = 0
    await writeChunk(cache, videoId, chunkCount++, merged)
  }
  const reader = response.body?.getReader()
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (options.maxBytes !== undefined && buffer.byteLength > options.maxBytes) {
      throw new Error(`The copy (${Math.round(buffer.byteLength / 1024 / 1024)} MB) exceeds the offline limit (${Math.round(options.maxBytes / 1024 / 1024)} MB)`)
    }
    const count = offlineChunkCount(buffer.byteLength)
    for (let chunk = 0; chunk < count; chunk++) {
      const { start, end } = offlineChunkRange(chunk, buffer.byteLength)
      await writeChunk(cache, videoId, chunk, buffer.subarray(start, end + 1))
      written += end - start + 1
      options.onProgress?.(written)
    }
    chunkCount = count
  } else {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        written += value.byteLength
        if (options.maxBytes !== undefined && written > options.maxBytes) {
          throw new Error(`The copy (${Math.round(written / 1024 / 1024)} MB) exceeds the offline limit (${Math.round(options.maxBytes / 1024 / 1024)} MB)`)
        }
        options.onProgress?.(written)
        let view = value
        while (view.byteLength > 0) {
          const take = Math.min(OFFLINE_CHUNK_BYTES - pendingBytes, view.byteLength)
          pending.push(view.subarray(0, take))
          view = view.subarray(take)
          pendingBytes += take
          if (pendingBytes === OFFLINE_CHUNK_BYTES) await flush()
        }
      }
      if (pendingBytes > 0) await flush()
    } catch (err) {
      await reader.cancel().catch(() => { /* the download is gone either way */ })
      for (let chunk = 0; chunk < chunkCount; chunk++) {
        await cache.delete(offlineChunkUrl(videoId, chunk))
      }
      throw err
    }
  }
  await writeChunkIndex(cache, {
    videoId,
    name,
    totalBytes: written,
    chunkSize: OFFLINE_CHUNK_BYTES,
    chunkCount,
    contentType,
    complete: true,
    savedAt: Date.now(),
  })
  upsertRegistry({ videoId, name, size: written, savedAt: Date.now() })
  return written
}

export interface OfflineListEntry extends OfflineRegistryEntry {
  present: boolean
}

// Registry joined with the actual cache contents: a registry row whose cache
// entry was evicted (quota pressure) reports present=false. Chunked copies
// are present when the index says complete; legacy copies when the whole-file
// key still exists.
export async function listOfflineVideos(): Promise<OfflineListEntry[]> {
  const entries = readRegistry()
  if (typeof caches === 'undefined') return entries.map(entry => ({ ...entry, present: false }))
  const cache = await caches.open(OFFLINE_CACHE_NAME)
  const present: OfflineListEntry[] = []
  for (const entry of entries) {
    const index = await readChunkIndex(entry.videoId, cache)
    const available = index?.complete === true || Boolean(await cache.match(offlineUrlFor(entry.videoId)))
    present.push({ ...entry, present: available })
  }
  return present
}

export async function removeOfflineVideo(videoId: string): Promise<void> {
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(OFFLINE_CACHE_NAME)
    const index = await readChunkIndex(videoId, cache)
    // The index knows how many chunks exist; without one (legacy entry) the
    // loop is a no-op and only the whole-file key is deleted below.
    for (let chunk = 0; chunk < (index?.chunkCount ?? 0); chunk++) {
      await cache.delete(offlineChunkUrl(videoId, chunk))
    }
    await cache.delete(offlineIndexUrl(videoId))
    await cache.delete(offlineUrlFor(videoId))
  }
  removeFromRegistry(videoId)
}

export async function clearOfflineVideos(): Promise<void> {
  if (typeof caches !== 'undefined') await caches.delete(OFFLINE_CACHE_NAME)
  writeRegistry([])
}

// --- Browser capability: can a saved copy actually decode? ---
// Saving works everywhere the Cache API exists, but playback is a separate
// question. The player points <video> at /offline-stream/<id> and the service
// worker answers it with ranged 206s from the cache. Chromium routes a media
// element's fetches through the worker, so that URL decodes. WebKit does not:
// in Playwright's WebKit (the engine Safari uses) the same URL fails with
// MEDIA_ERR_SRC_NOT_SUPPORTED even though a plain fetch() of it returns a
// correct 206, and we have no evidence that real Safari differs. Until that is
// verified, the honest answer is "Chromium only" — this helper is the single
// place that decides it, so the button and the settings section can say so
// instead of silently saving a copy that will not play.
export type OfflinePlaybackSupport =
  | { supported: true }
  | { supported: false; reason: 'no-service-worker' | 'no-cache-api' | 'webkit-media' }

// Chromium (Chrome, Edge, Opera, Brave…) all carry the `Chrome/` token. iOS
// Chrome/Firefox are WebKit under the hood and report the Safari token, so they
// correctly fail this check; Firefox on desktop reports `Firefox/` and does not
// claim Chromium support — its media path has not been verified here either.
function isChromiumEngine(userAgent: string): boolean {
  return /Chrome\//.test(userAgent)
}

export function detectOfflinePlaybackSupport(): OfflinePlaybackSupport {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') {
    return { supported: false, reason: 'no-service-worker' }
  }
  if (!('serviceWorker' in navigator)) return { supported: false, reason: 'no-service-worker' }
  if (typeof caches === 'undefined') return { supported: false, reason: 'no-cache-api' }
  if (!isChromiumEngine(navigator.userAgent ?? '')) return { supported: false, reason: 'webkit-media' }
  return { supported: true }
}

// One sentence a user can act on, shared by every surface that mentions the
// limitation so the wording cannot drift. The list is the set of engines where
// this was actually verified, not an attempt to enumerate every failing one.
// It says what the app does about it: the player and the history page offer
// no in-app copy off Chromium, and point at "Download to device" instead.
export const OFFLINE_PLAYBACK_UNSUPPORTED_HINT =
  'In-app offline copies are only verified to play in Chrome, Edge or another Chromium browser. Other engines — Safari among them — have not been shown to play a saved copy without the network, so VideoVault does not offer the feature there. "Download to device" hands over a plain file instead.'

// A saved copy plays back through the service worker's Range handler when the
// page is controlled, so seeking reads only the chunks it needs. Without a
// controller (first visit, no SW yet) a chunked copy is assembled into a blob;
// legacy whole-file copies always play as blobs.
export async function loadOfflinePlaybackUrl(videoId: string): Promise<string | null> {
  if (typeof caches === 'undefined') return null
  try {
    const cache = await caches.open(OFFLINE_CACHE_NAME)
    const index = await readChunkIndex(videoId, cache)
    if (index?.complete) {
      // A controlled page can hand <video> the worker URL — on Chromium. On a
      // WebKit engine that URL fetches fine but fails to decode, so the copy
      // takes the blob path instead: the same bytes, no worker in the loop.
      // Copies above the blob cap cannot be played there at all (returning
      // null lets the player show its decode-failure panel rather than a
      // black element).
      const controlled = typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller)
      if (controlled && detectOfflinePlaybackSupport().supported) return offlineStreamUrlFor(videoId)
      return await assembleChunkedBlobUrl(cache, index)
    }
    const match = await cache.match(offlineUrlFor(videoId))
    if (!match) return null
    const blob = await match.blob()
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

// Fallback only: joining every chunk into one Blob defeats the memory bound,
// so larger copies refuse rather than risk killing the tab.
async function assembleChunkedBlobUrl(cache: Cache, index: OfflineChunkIndex): Promise<string | null> {
  if (index.totalBytes > 1024 * 1024 * 1024) return null
  const parts: BlobPart[] = []
  for (let chunk = 0; chunk < index.chunkCount; chunk++) {
    const stored = await cache.match(offlineChunkUrl(index.videoId, chunk))
    if (!stored) return null
    parts.push(await stored.blob())
  }
  return URL.createObjectURL(new Blob(parts, { type: index.contentType }))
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
  // Both writes carry the client header the same-origin write gate reads when
  // a request arrives without an Origin (see server/core/access.ts); a
  // same-origin fetch sends Origin anyway, so this is belt and braces.
  const trustedWrite = { 'Content-Type': 'application/json', 'X-VideoVault-Client': '1' }
  const prepare = await fetch(`/api/videos/${id}/offline-prepare`, {
    method: 'POST',
    headers: trustedWrite,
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
  // stream, so nothing stays behind. The prepared file is served whole, so it
  // is chunked on arrival rather than fetched by Range.
  await saveResponseAsChunks(cache, video.id, video.name, response,
    response.headers.get('Content-Type') ?? 'video/mp4', {
      maxBytes: OFFLINE_MAX_FILE_BYTES,
      onProgress: downloaded => events.onProgress?.(downloaded, Math.max(1, video.size)),
    })
  // The server-side copy served its purpose once downloaded.
  await fetch(`/api/videos/${id}/offline-file`, {
    method: 'DELETE', headers: trustedWrite, credentials: 'same-origin',
  }).catch(() => {})
}
