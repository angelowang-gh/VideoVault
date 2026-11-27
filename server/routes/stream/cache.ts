import fs from 'fs'
import path from 'path'
import type { AppData } from '../../core/types'
import { loadData, resetCacheStatsMemo, readLibrarySnapshotRows, getRecentlyDeleted } from '../../core/data'
import { REMUX_DIR, HLS_DIR, SHOTS_DIR, THUMB_DIR, FACES_DIR } from '../../core/paths'

// Cross-module wiring (symbols moved with their owning state).
import { hlsDirTier, hlsJobs, hlsProgress } from './hls'
import { remuxProgress } from './remux'
import { shotJobs } from './shots'
// --- Derived-cache access tracking + capacity eviction ---
// data/hls, data/remuxed and data/shots only ever grow on their own: a
// finished transcode is a full VOD worth GBs, and every browsed video
// accumulates 36 shots plus a thumbnail. Every access to an eviction-managed
// entry (manifest, segment, remux serve, shot view) bumps its mtime, so the
// filesystem itself carries the last-access record the LRU eviction needs.
// Auto thumbnails used to share the budget, but at ~20 KB apiece they are
// only ~170 MB library-wide while each regeneration is an ffmpeg pass per
// browsed card — they are census-only now, never evicted. Face crops are
// likewise NOT managed here: their bytes come from the face pipeline's
// detection thumbs and have no cheap re-derivation path.

// Serves count as cache access; a vanished entry is harmless.
export function bumpCacheAccess(target: string): void {
  try {
    const now = new Date()
    fs.utimesSync(target, now, now)
  } catch { /* gone already — eviction will handle it */ }
}

export interface CacheEvictionResult { freedBytes: number; evicted: string[] }

// A failed eviction pass must never break the write that triggered it.
export function enforceCacheLimitQuietly(): void {
  void enforceDerivedCacheLimit().catch(err => console.error('[cache-evict]', err))
}

// Removes caches whose owning record no longer exists: auto thumbnails for
// videos that left the library and face crops for deleted faces. The library
// snapshot is the keep-list (it already carries entries for temporarily
// offline scan paths and for subfolders the last walk could not read, while
// pruning removed scan paths), and user-chosen covers (.cover.jpg) and
// recently deleted videos are never touched so a recycle-bin restore keeps
// working. Only root reachability gates the pass (a locked subfolder must not
// look like "every video disappeared"): the probe is asynchronous, so a dead
// network share cannot stall the event loop while this pass runs after startup.
export async function scanRootsReachable(scanPaths: string[]): Promise<boolean> {
  for (const scanPath of scanPaths) {
    try {
      const stat = await fs.promises.stat(scanPath)
      if (!stat.isDirectory()) return false
      const handle = await fs.promises.opendir(scanPath)
      await handle.close()
    } catch {
      return false
    }
  }
  return true
}

export async function evictOrphanCaches(data: AppData): Promise<{ freedBytes: number; evicted: string[] }> {
  if (!(await scanRootsReachable(data.scanPaths))) return { freedBytes: 0, evicted: [] }
  const snapshot = readLibrarySnapshotRows()
  // A fresh database (or one whose snapshot was just cleared) is not evidence
  // that every cached file is an orphan.
  if (Object.keys(snapshot).length === 0) return { freedBytes: 0, evicted: [] }
  return evictOrphanCachesNow(data, snapshot)
}

export async function evictOrphanCachesNow(
  data: AppData,
  snapshot: Record<string, unknown>,
): Promise<{ freedBytes: number; evicted: string[] }> {
  const keepVideos = new Set(Object.keys(snapshot))
  for (const record of getRecentlyDeleted()) keepVideos.add(record.videoId)
  const freed: string[] = []
  let freedBytes = 0
  const removeFile = async (filePath: string): Promise<void> => {
    try {
      const stat = await fs.promises.stat(filePath)
      await fs.promises.rm(filePath, { force: true })
      freedBytes += stat.size
      freed.push(path.basename(filePath))
    } catch { /* vanished or locked — retried next pass */ }
  }
  try {
    for (const name of await fs.promises.readdir(THUMB_DIR)) {
      // Only the automatic `<id>.jpg`; `<id>.cover.jpg` is a user choice.
      const match = /^(v_[a-z0-9]{1,16})\.jpg$/.exec(name)
      if (!match || keepVideos.has(match[1])) continue
      await removeFile(path.join(THUMB_DIR, name))
    }
  } catch { /* no thumbnails dir yet */ }
  const keepFaces = new Set(Object.keys(data.faces))
  try {
    for (const name of await fs.promises.readdir(FACES_DIR)) {
      if (!name.endsWith('.jpg')) continue
      if (keepFaces.has(name.slice(0, -'.jpg'.length))) continue
      await removeFile(path.join(FACES_DIR, name))
    }
  } catch { /* no faces dir yet */ }
  return { freedBytes, evicted: freed }
}

// Evicts least-recently-used cache entries per tier until each tier fits its
// own byte limit: hls tier dirs + remux twins under cacheLimitBytes, chapter
// shot dirs under shotsCacheLimitBytes. The split is the point — sharing one
// budget let a growing transcode cache evict nearly every shot while it
// hunted for bytes. User-chosen covers (.cover.jpg) are never touched, and
// entries for videos with a running live transcode or in-flight generation
// are skipped. 0 on a tier disables that tier's limit.
// `skipOrphans` exists for the boot pass: the orphan sweep probes every scan
// root, and even asynchronously it can wait out a dead network share's connect
// timeout before any cleanup happens. Once the server is listening the same
// sweep runs in the background.
// The walk is asynchronous on purpose: it used to run synchronously after
// every completed transcode, so a large cache meant a multi-second event-loop
// stall that froze unrelated requests (video streams included).
export function enforceDerivedCacheLimit(options: { skipOrphans?: boolean } = {}): Promise<CacheEvictionResult> {
  // Coalesce overlapping triggers (every finished transcode asks): run one
  // pass at a time and let every caller observe its result.
  if (cacheLimitPass) return cacheLimitPass
  cacheLimitPass = runCacheLimitPass(options).finally(() => { cacheLimitPass = null })
  return cacheLimitPass
}
export let cacheLimitPass: Promise<CacheEvictionResult> | null = null

// /api/health needs a cheap view of the resident progress maps: a size that
// keeps climbing across a long run is the earliest sign of a leak, and it was
// previously invisible from outside the process.
export function getTranscodeRuntimeStats(): {
  hlsProgress: number
  remuxProgress: number
  activeHlsJobs: number
  activeRemuxJobs: number
} {
  let activeRemuxJobs = 0
  for (const entry of remuxProgress.values()) if (entry.running) activeRemuxJobs += 1
  return {
    hlsProgress: hlsProgress.size,
    remuxProgress: remuxProgress.size,
    activeHlsJobs: hlsJobs.size,
    activeRemuxJobs,
  }
}

export async function runCacheLimitPass(options: { skipOrphans?: boolean }): Promise<CacheEvictionResult> {
  const data = loadData()
  const protectedVideos = new Set([...hlsJobs.values()].map(job => job.videoId))
  const isBusy = (videoId: string): boolean => protectedVideos.has(videoId)
    || shotJobs.has(videoId)

  const dirSize = async (dir: string): Promise<number> => {
    let bytes = 0
    const walk = async (d: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name)
        if (entry.isDirectory()) await walk(p)
        else { try { bytes += (await fs.promises.stat(p)).size } catch { /* vanished mid-walk */ } }
      }
    }
    try { await walk(dir) } catch { /* vanished mid-walk */ }
    return bytes
  }
  interface Candidate { path: string; bytes: number; mtime: number; videoId: string; hls: boolean }
  const transcodeCandidates: Candidate[] = []
  try {
    for (const entry of await fs.promises.readdir(HLS_DIR, { withFileTypes: true })) {
      const tier = entry.isDirectory() ? hlsDirTier(entry.name) : null
      if (!tier) continue
      const dir = path.join(HLS_DIR, entry.name)
      transcodeCandidates.push({ path: dir, bytes: await dirSize(dir), mtime: (await fs.promises.stat(dir)).mtimeMs, videoId: tier.videoId, hls: true })
    }
  } catch { /* no hls dir yet */ }
  try {
    for (const entry of await fs.promises.readdir(REMUX_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mp4')) continue
      const p = path.join(REMUX_DIR, entry.name)
      const stat = await fs.promises.stat(p)
      transcodeCandidates.push({ path: p, bytes: stat.size, mtime: stat.mtimeMs, videoId: entry.name.replace(/\.mp4$/, ''), hls: false })
    }
  } catch { /* no remux dir yet */ }
  const shotCandidates: Candidate[] = []
  try {
    for (const entry of await fs.promises.readdir(SHOTS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^v_[a-z0-9]{1,16}$/.test(entry.name)) continue
      const dir = path.join(SHOTS_DIR, entry.name)
      shotCandidates.push({ path: dir, bytes: await dirSize(dir), mtime: (await fs.promises.stat(dir)).mtimeMs, videoId: entry.name, hls: false })
    }
  } catch { /* no shots dir yet */ }

  const evictTier = async (candidates: Candidate[], limit: number): Promise<{ freedBytes: number; evicted: string[] }> => {
    const evicted: string[] = []
    let freedBytes = 0
    if (!(limit > 0)) return { freedBytes, evicted }
    let total = candidates.reduce((sum, c) => sum + c.bytes, 0)
    candidates.sort((a, b) => a.mtime - b.mtime)
    for (const candidate of candidates) {
      if (total <= limit) break
      if (isBusy(candidate.videoId)) continue
      try {
        await fs.promises.rm(candidate.path, { recursive: true, force: true })
      } catch { /* in use or gone — leave it for the next pass */ continue }
      total -= candidate.bytes
      freedBytes += candidate.bytes
      evicted.push(path.basename(candidate.path))
      if (candidate.hls) {
        for (const key of [...hlsProgress.keys()]) {
          if (key.startsWith(`${candidate.videoId}:`)) hlsProgress.delete(key)
        }
      }
    }
    return { freedBytes, evicted }
  }

  const transcode = await evictTier(transcodeCandidates, data.cacheLimitBytes ?? 0)
  const shots = await evictTier(shotCandidates, data.shotsCacheLimitBytes ?? 0)
  // Orphans are removed regardless of the byte limits: they belong to records
  // that no longer exist, so keeping them only grows the cache forever.
  const orphans = options.skipOrphans ? { freedBytes: 0, evicted: [] as string[] } : await evictOrphanCaches(data)
  const freedBytes = transcode.freedBytes + shots.freedBytes + orphans.freedBytes
  if (freedBytes > 0) resetCacheStatsMemo()
  return { freedBytes, evicted: [...transcode.evicted, ...shots.evicted, ...orphans.evicted] }
}

