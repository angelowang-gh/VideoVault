import fs from 'fs'
import path from 'path'
import type { AppData, Collection, ScanPathDefault, VideoInfo, VideoMeta } from '../core/types'
import { spawn } from 'child_process'
import express from 'express'
import { app } from '../app'
import {
  loadData, stashDeletedVideo, persistSetting, persistVideoMeta, deleteSnapshotRow, queueBackupScrub,
  getRecentlyDeleted, readLibrarySnapshotRows, saveLibrarySnapshot,
  persistVideoMigration, defaultMeta, collectCacheStats, persistSettingScalar, withDbTransaction, purgeScanSnapshot,
  reloadData, resetCacheStatsMemo, searchFtsVideoIds,
  getWatchState, getProfileMeta, effectiveMeta, watchKey, parseWatchKey,
  hasProfileRowsForVideo, getSettingValue, DEFAULT_PROFILE_ID, DB_FILE, DATA_DIR,
} from '../core/data'
import { LEGACY_DATA_FILE, LEGACY_SNAPSHOT_FILE } from '../core/paths'
import {
  getLibraryVersion, getScanFreshnessStamp, noteLibraryStructureChanged, syncLibraryWatchers, invalidateScanCache,
  scanDirectoryRaw, scanDirectory, scheduleScanRevalidate, isProductionListening,
  purgeVideoData, moveVideoFile, hlsHook, restoreScanSnapshots,
  classifyDuration, findVideo, generateVideoId, pathFingerprint, scanPathsHealthAsync, scanPathsHealthCached, isScanComplete,
  scanUnreadableDirPaths,
  seedScanPathDefaults, applyScanPathDefaults, lookupVideoRaw,
  startScanJob, cancelScanJob, getScanJobs,
} from '../core/scan'
import type { RawVideoEntry, ScanPathHealth } from '../core/scan'
import { THUMB_DIR, METADATA_DIR, REMUX_DIR, SHOTS_DIR, HLS_DIR, getThumbPath, getRemuxPath, getAllHlsDirs, getSubtitleDir, toExternalPath } from '../core/paths'
import { captureProbeMeta, probeVideoInfoCached, isDecodeFailureCached } from '../core/media'
import { getVideoMetaDeltaSince, getMetaVersion, getFacetVersion, getCollectionsVersion, getFaceVersion } from '../core/library-version'
import { getMetaBackfillStatus, setMetaBackfillPaused } from '../core/meta-backfill'
import { clearJob, journalJob, readJob } from '../core/job-journal'
import { previewToken, verifyPreviewToken } from '../core/preview-token'
import { isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { hasPassword, hasManagerPassword } from '../core/auth'
import { shouldBindLoopback, isLanTrusted } from '../core/exposure'
import { requestCapability } from '../core/capability'
import { resolveProfileId } from '../core/profiles'
import { parseSearchQuery } from '../../src/lib/search-query'
import { parseSeriesInfo } from '../../src/lib/series'
import { getPinyinKeys, warmPinyin } from '../../src/lib/pinyin'
import { ensureThumbnail, ensureShots, enforceDerivedCacheLimit } from './stream'
import { startDlna, stopDlna } from './dlna'
import { journalBatchDelete, clearBatchDelete, journalBatchMove, clearBatchMove, readBatchDeleteJournals, readBatchMoveJournals } from './batch-ops'
import { restoreFromRecycleBin } from './trash'
import { deleteToRecycleBin, getRecycleBinQuotas, verifyInRecycleBinBatch, type RecycleBinQuota } from '../core/recycle'
import { syncDuplicatePaths, isInsideVideoRoot, videoStatKey, scanPathsKey, validateDuplicateFile } from './duplicates'

// The query path is synchronous, so the dictionary must already be in memory
// when the first Chinese query arrives: warm it once at import instead of
// per request.
void warmPinyin()

app.get('/api/library-version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  // `local` is the server's own verdict on host-only capability. The client used
  // to guess it from window.location.hostname, which hid host-only controls from
  // the host itself whenever it browsed through its LAN address. `capability`
  // drives the wider viewer/manager matrix: read-only clients hide every
  // library-organizing control instead of tripping 403s. The security fields
  // feed the settings-page status card and the first-run banner: an open
  // (password-less) instance listening on every interface is the one
  // configuration the UI must surface loudly.
  res.json({
    success: true,
    data: {
      ...getLibraryVersion(),
      local: isLocalControlRequest(req),
      capability: requestCapability(req),
      managerPasswordEnabled: hasManagerPassword(),
      hasPassword: hasPassword(),
      dlnaEnabled: loadData().dlnaEnabled !== false,
      // The *policy* verdict, not a probe of the current socket: after a change
      // the listener is moved within a few hundred milliseconds, and the UI
      // renders from this before that happens.
      bindLoopback: shouldBindLoopback(hasPassword()),
      lanTrusted: isLanTrusted(),
    },
  })
})
// Registered before /api/videos/:videoId/* so "meta-delta" cannot be captured
// as an id parameter.
app.get('/api/videos/meta-delta', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const sinceParam = req.query.since
  if (typeof sinceParam !== 'string' || !/^\d+$/.test(sinceParam)) {
    res.status(400).json({ success: false, error: 'since must be a non-negative integer metaVersion' })
    return
  }
  const delta = getVideoMetaDeltaSince(Number(sinceParam))
  if (delta.reset) {
    // The client's position fell outside the retained log (server restart or
    // overflow); it must fall back to a full refresh.
    res.json({ success: true, data: { reset: true, metaVersion: delta.currentVersion, videos: [] } })
    return
  }
  const data = loadData()
  const profileId = resolveProfileId(req)
  const videos: Array<{ id: string; meta: VideoMeta; tagIds: string[] }> = []
  for (const videoId of delta.videoIds) {
    const meta = data.videoMeta[videoId]
    if (!meta) continue
    // The requesting profile's rating/favorite overlay, same as /api/videos:
    // the delta fires on any member's edit, but each client sees its own slice.
    const effective = effectiveMeta(meta, getProfileMeta(data, profileId, videoId))
    // Same transient CORRUPT badge stamping as /api/videos.
    videos.push({
      id: videoId,
      meta: isDecodeFailureCached(videoId) ? { ...effective, undecodable: true } : effective,
      // Tag membership travels with the entry: a tag edit in another tab
      // patches the card badges without a full library reload.
      tagIds: data.videoTags[videoId] ?? [],
    })
  }
  res.json({ success: true, data: { reset: false, metaVersion: delta.currentVersion, videos } })
})
app.post('/api/videos/:videoId/reveal', async (req, res) => {
  // CORS alone does not prevent a foreign page from launching a local application.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Reveal is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoId } = req.params
  const body = req.body === undefined ? {} : req.body
  if (!/^v_[a-z0-9]{1,16}$/.test(videoId) || !body || typeof body !== 'object'
    || Array.isArray(body) || Object.keys(body).length > 0) {
    res.status(400).json({ success: false, error: 'Provide a valid video id and an empty JSON object, not a file path' })
    return
  }
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video) {
      res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
      return
    }
    const absolutePath = path.resolve(video.path)
    const root = data.scanPaths.map(scanPath => path.resolve(scanPath)).find(scanPath => isInsideVideoRoot(absolutePath, scanPath))
    try {
      if (!root) throw new Error('Inactive video')
      const stat = await fs.promises.lstat(absolutePath, { bigint: true })
      await validateDuplicateFile({ id: videoId, path: absolutePath, root, size: Number(stat.size), key: videoStatKey(absolutePath, stat) })
      if (scanPathsKey(loadData(true).scanPaths) !== scanPathsKey(data.scanPaths)) throw new Error('Loaded folders changed')
    } catch {
      res.status(404).json({ success: false, error: 'Video is missing, changed, or outside loaded folders' })
      return
    }
    // Explorer is not long-path aware: past MAX_PATH it silently fails to
    // locate the file, so say so instead of spawning a child that does nothing.
    if (process.platform === 'win32' && toExternalPath(absolutePath) !== absolutePath) {
      res.status(400).json({ success: false, error: 'The path is too long for Windows Explorer to locate' })
      return
    }
    // Explorer needs literal quotes after /select, for filenames containing
    // commas. Finder selects the file with -R; Linux file managers have no
    // portable "select" verb, so the containing folder is the best we can do.
    const windows = process.platform === 'win32'
    const command = windows ? 'C:\\Windows\\explorer.exe'
      : process.platform === 'darwin' ? 'open'
      : 'xdg-open'
    const args = windows ? [`/select,"${absolutePath}"`]
      : process.platform === 'darwin' ? ['-R', absolutePath]
      : [path.dirname(absolutePath)]
    const child = spawn(command, args, {
      shell: false, windowsVerbatimArguments: windows, stdio: 'ignore', detached: true,
    })
    child.once('error', () => {
      if (!res.headersSent) res.status(500).json({ success: false, error: 'The file manager could not be started' })
    })
    child.once('spawn', () => {
      child.unref()
      res.json({ success: true, data: null })
    })
  } catch {
    res.status(500).json({ success: false, error: 'The file manager could not be started' })
  }
})

// Get all scanned videos. Without query parameters the full library is
// returned (legacy clients and tests); `cursor` + `limit` page through the
// same order — lastModified DESC, id ASC — so scrolling fetches one window at
// a time and `nextCursor` points at the row after the page.
const VIDEO_PAGE_MAX = 500
// 500 rows of projected metadata made the first page heavier than the whole
// visible viewport needed; 200 halves the per-request JSON and projection cost
// while the cursor keeps "load more" seamless.
const VIDEO_PAGE_DEFAULT = 200

// Library-wide counters for the sidebar facets and the overview panel. They
// are derived from the full scan result, not from the page the client happens
// to hold: once the grid became cursor-paged, every count computed in the
// browser described only the first 500 rows ("All Videos 500" out of 3,800).
function monthKeyOf(timestamp: number): string {
  const date = new Date(timestamp)
  if (!timestamp || !Number.isFinite(timestamp) || Number.isNaN(date.getTime())) return 'unknown'
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

function yearKeyOf(timestamp: number): string {
  const year = new Date(timestamp).getFullYear()
  return timestamp && Number.isFinite(year) ? String(year) : 'unknown'
}

function isWatchComplete(position: number, duration: number): boolean {
  return position / duration >= 0.95 || duration - position <= 5
}

// The census is per profile: watched/continue/recent/favorite/rating counts
// describe the requesting member's slice, while every shared fact (probe
// results, tags, paths) is identical for all members.
function buildLibraryCounts(rows: RawVideoEntry[], data: AppData, scanPaths: string[], collections: Collection[], profileId: string) {
  const resolutionCounts: Record<string, number> = {}
  const orientationCounts: Record<string, number> = {}
  const ratingCounts: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  const durationCounts: Record<string, number> = {}
  const countryCounts: Record<string, number> = {}
  const sceneCounts: Record<string, number> = {}
  const personCounts: Record<string, number> = {}
  const tagCounts: Record<string, number> = {}
  const pathCounts: Record<string, number> = {}
  const yearCounts: Record<string, number> = {}
  const monthCounts: Record<string, number> = {}
  const codecCounts: Record<string, number> = {}
  let totalBytes = 0
  let totalDuration = 0
  let unknownDuration = 0
  let probedResolution = 0
  let probedCodec = 0
  let watched = 0
  let inProgress = 0
  let continueCount = 0
  let recentCount = 0
  let favoriteCount = 0

  for (const entry of rows) {
    const meta = data.videoMeta[entry.id] || defaultMeta
    const override = getProfileMeta(data, profileId, entry.id)
    const watch = getWatchState(data, profileId, entry.id)
    totalBytes += entry.size
    if (meta.duration && meta.duration > 0) totalDuration += meta.duration
    else unknownDuration++
    const year = yearKeyOf(entry.lastModified)
    yearCounts[year] = (yearCounts[year] || 0) + 1
    const month = monthKeyOf(entry.lastModified)
    monthCounts[month] = (monthCounts[month] || 0) + 1
    if (meta.resolution) { resolutionCounts[meta.resolution] = (resolutionCounts[meta.resolution] || 0) + 1; probedResolution++ }
    if (meta.orientation) orientationCounts[meta.orientation] = (orientationCounts[meta.orientation] || 0) + 1
    ratingCounts[override?.rating ?? meta.rating] = (ratingCounts[override?.rating ?? meta.rating] || 0) + 1
    if (meta.durationCategory) durationCounts[meta.durationCategory] = (durationCounts[meta.durationCategory] || 0) + 1
    if (meta.country) countryCounts[meta.country] = (countryCounts[meta.country] || 0) + 1
    if (meta.scene) sceneCounts[meta.scene] = (sceneCounts[meta.scene] || 0) + 1
    if (meta.person) personCounts[meta.person] = (personCounts[meta.person] || 0) + 1
    for (const tagId of data.videoTags[entry.id] || []) tagCounts[tagId] = (tagCounts[tagId] || 0) + 1
    if (meta.codec) { codecCounts[meta.codec] = (codecCounts[meta.codec] || 0) + 1; probedCodec++ }
    if (override?.favorite ?? meta.favorite) favoriteCount++
    for (const scanPath of scanPaths) {
      if (entry.path.startsWith(scanPath)) {
        pathCounts[scanPath] = (pathCounts[scanPath] || 0) + 1
        break
      }
    }
    if (watch) {
      recentCount++
      if (watch.watched) {
        watched++
      } else {
        if (watch.position > 0) inProgress++
        const incomplete = !(watch.duration > 0)
          || !isWatchComplete(watch.position, watch.duration)
        if (watch.position >= 15 && incomplete) continueCount++
      }
    }
  }

  const collectionCounts: Record<string, number> = {}
  for (const collection of collections) collectionCounts[collection.id] = collection.items.length

  // Sidebar series navigation must describe the whole library in query mode
  // too (the grid window only holds matching rows). Same rule as the client's
  // buildSeriesIndex: shows with at least two parsed episodes become groups.
  const seriesGroupsAcc = new Map<string, { key: string; name: string; count: number }>()
  for (const entry of rows) {
    const info = parseSeriesInfo(entry.name, entry.path)
    if (!info) continue
    const group = seriesGroupsAcc.get(info.key)
    if (group) group.count++
    else seriesGroupsAcc.set(info.key, { key: info.key, name: info.name, count: 1 })
  }
  const seriesCounts = [...seriesGroupsAcc.values()].filter(group => group.count >= 2)
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  return {
    total: rows.length,
    totalBytes,
    totalDuration,
    unknownDuration,
    // Probe coverage per fact: rows.length minus these is how many videos the
    // overview aggregates cannot speak about yet.
    probed: {
      duration: rows.length - unknownDuration,
      resolution: probedResolution,
      codec: probedCodec,
    },
    watched,
    inProgress,
    continueCount,
    recentCount,
    favoriteCount,
    resolutionCounts,
    orientationCounts,
    ratingCounts,
    durationCounts,
    countryCounts,
    sceneCounts,
    personCounts,
    tagCounts,
    pathCounts,
    yearCounts,
    monthCounts,
    codecCounts,
    collectionCounts,
    seriesCounts,
  }
}

interface VideoMigrationReport { videoId: string; oldId: string; name: string }
// A pairing that was deliberately refused: the same-size file appeared in a
// folder the snapshot already knew, which is indistinguishable from the NAS
// two-end sync trap. The labels stay on the vanished identity, so the report
// must say so — otherwise the data looks silently lost.
interface MigrationRejectionReport { path: string; name: string; oldPath: string }

// Only raw rows are cached; mutable metadata and whole-library counts stay live.
interface LibraryRowsMemo {
  key: string
  sourceData: AppData
  rows: RawVideoEntry[]
  migrations: VideoMigrationReport[]
  migrationRejections: MigrationRejectionReport[]
}
let libraryRowsMemo: LibraryRowsMemo | null = null

// Query pages arrive in bursts rather than one at a time: the client re-reads
// its loaded window (up to 40 pages) after a probe write-back bumps the meta
// version, and every page used to repeat the identical full filter+sort over
// the whole library. This short-lived memo collapses a burst into one
// computation. The key carries every version the filter reads (meta, facets,
// collections, faces) plus the query itself, so a real change invalidates
// immediately; the TTL only covers facets that bump no counter (a tag rename),
// and it is shorter than any user-visible edit round trip.
const QUERY_ORDER_MEMO_TTL_MS = 2_000
const QUERY_ORDER_MEMO_LIMIT = 16
interface QueryOrderMemo {
  at: number
  ordered: RawVideoEntry[]
  cursorKeyOf: (entry: RawVideoEntry) => number
  cursorDir: 'asc' | 'desc'
}
const queryOrderMemo = new Map<string, QueryOrderMemo>()

function getQueryOrder(rows: RawVideoEntry[], data: AppData, query: VideoQuery, rowsKey: string): QueryOrderMemo {
  const key = JSON.stringify([
    rowsKey, getMetaVersion(), getFacetVersion(), getCollectionsVersion(), getFaceVersion(), query,
  ])
  const cached = queryOrderMemo.get(key)
  if (cached && Date.now() - cached.at < QUERY_ORDER_MEMO_TTL_MS) return cached
  const activeIds = new Set(rows.map(entry => entry.id))
  const filtered = filterRowsForQuery(rows, data, query, activeIds)
  const entry = { at: Date.now(), ...orderRowsForQuery(filtered, data, query) }
  if (queryOrderMemo.size >= QUERY_ORDER_MEMO_LIMIT) {
    const oldest = queryOrderMemo.keys().next().value
    if (oldest !== undefined) queryOrderMemo.delete(oldest)
  }
  queryOrderMemo.set(key, entry)
  return entry
}

// The ordered array is total and monotonic in the cursor's key order (ties are
// broken by id in the same direction), so the cursor position is a binary
// search instead of the linear findIndex this used to run on every page.
function findCursorIndex(
  ordered: RawVideoEntry[],
  cursorKeyOf: (entry: RawVideoEntry) => number,
  cursorDir: 'asc' | 'desc',
  cursorKey: number,
  cursorId: string,
): number {
  let lo = 0
  let hi = ordered.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const entry = ordered[mid]
    const key = cursorKeyOf(entry)
    const after = cursorDir === 'asc'
      ? key > cursorKey || (key === cursorKey && entry.id > cursorId)
      : key < cursorKey || (key === cursorKey && entry.id > cursorId)
    if (after) hi = mid
    else lo = mid + 1
  }
  return lo
}

// Every /api/videos response carries the full-library facet census, and in
// query mode the 200ms search debounce amplifies request frequency — so the
// census is memoized against the rows memo's freshness key (the census
// describes exactly those rows) plus meta (videoMeta) and facets (watch state,
// collection and tag membership) versions. The rows key — not structureVersion
// alone — is load-bearing: registering a scan path bumps no version, yet the
// rebuilt rows include the new folder, and a stale census hit there is the
// user-visible "sidebar counts don't include the folder I just added" bug. A
// probe write bumps metaVersion and costs one recompute; idle browsing serves
// every request from the memo.
let libraryCountsMemo: { key: string; counts: ReturnType<typeof buildLibraryCounts> } | null = null
let libraryCountsComputations = 0
// The census describes one profile's slice, so the profile id rides in the
// memo key: switching members recomputes once and then serves from the memo.
function buildLibraryCountsCached(rows: RawVideoEntry[], data: AppData, rowsKey: string, profileId: string): ReturnType<typeof buildLibraryCounts> {
  const key = `${rowsKey}:${getMetaVersion()}:${getFacetVersion()}:${profileId}`
  if (libraryCountsMemo?.key === key) return libraryCountsMemo.counts
  const counts = buildLibraryCounts(rows, data, data.scanPaths, data.collections, profileId)
  libraryCountsMemo = { key, counts }
  libraryCountsComputations++
  return counts
}
// Test seam: the memo is transparent by design, so its hit rate is observed
// through how often the census actually recomputed.
export function __countsComputationsForTests(): number {
  return libraryCountsComputations
}

// The wire shape of one video: the shared base meta with the requesting
// profile's rating/favorite overlaid and that profile's watch row attached.
function projectRawVideo(entry: RawVideoEntry, data: AppData, profileId: string): VideoInfo {
  return {
    id: entry.id,
    name: entry.name,
    path: entry.path,
    size: entry.size,
    extension: entry.extension,
    lastModified: entry.lastModified,
    tagIds: data.videoTags[entry.id] || [],
    meta: effectiveMeta(data.videoMeta[entry.id], getProfileMeta(data, profileId, entry.id)),
    watch: getWatchState(data, profileId, entry.id),
  }
}

function buildLibraryRowsMemo(data: AppData, health: ScanPathHealth[]): LibraryRowsMemo {
  const all: RawVideoEntry[] = []
  for (const { path: scanPath, status } of health) {
    if (status !== 'online') continue
    // New videos pick up the folder's default country/scene/year/rating (and
    // a filename year) here, before the per-request projection reads meta.
    seedScanPathDefaults(data, scanPath)
    all.push(...scanDirectoryRaw(scanPath))
  }

  const seen = new Set<string>()
  const rows = all.filter(entry => {
    if (seen.has(entry.id)) return false
    seen.add(entry.id)
    return true
  })

  // A folder that is offline — or a subfolder the walk could not enumerate —
  // makes the row set partial: its videos must neither be migrated away by a
  // false match nor dropped from the snapshot, or their thumbnails, shots and
  // face crops would read as orphans. Locked subfolders are carried forward
  // exactly like an offline root, which is what lets orphan cleanup keep
  // running instead of waiting for a never-arriving perfect scan.
  const offlinePaths = [
    ...health.filter(entry => entry.status !== 'online').map(entry => path.resolve(entry.path)),
    ...health.flatMap(entry => entry.status === 'online'
      ? scanUnreadableDirPaths(entry.path).map(dir => path.resolve(dir))
      : []),
  ]
  const { migrations, rejections } = reconcileLibrary(data, rows, offlinePaths.length > 0 ? offlinePaths : undefined)

  // The id tiebreak keeps the order total, so a cursor can never straddle a
  // lastModified tie differently between two requests.
  rows.sort((a, b) => b.lastModified - a.lastModified
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { key: '', sourceData: data, rows, migrations, migrationRejections: rejections }
}

// --- Query mode: filters, search and sort evaluated server-side ---
//
// The authoritative rows already live in server memory (libraryRowsMemo), so
// the query path filters and sorts those rows and hands the client only the
// matching window — no full-library download, no client-side pinyin
// conversion on the UI thread. Semantics mirror the client's filterVideos
// (derive-view.ts) predicate by predicate; parseSearchQuery/parseSeriesInfo/
// getPinyinKeys are the same shared modules the client imports, so the two
// sides cannot drift. `counts` stays the whole-library census (sidebar
// semantics); `total` becomes the filtered count.

interface VideoQuery {
  searchQuery?: string
  selectedTagIds: string[]
  tagMatch: 'any' | 'all'
  selectedPath?: string
  year?: number
  resolution?: string
  orientation?: string
  rating?: number
  duration?: string
  country?: string
  scene?: string
  person?: string
  codec?: string
  favorite?: boolean
  faceClusterId?: string
  collectionId?: string
  seriesKey?: string
  watchFilter?: 'continue' | 'recent' | 'watched'
  sort?: 'duration' | 'size' | 'date' | 'rating'
  // Random order seed (unsigned 32-bit). When present the rows are ordered by
  // a deterministic hash of the seed and the video id, so the shuffle covers
  // the whole filtered scope — not just the page the client has loaded — and
  // the same seed always yields the same order.
  shuffle?: number
  collectionOrder?: boolean
  seriesOrder?: boolean
  dir: 'asc' | 'desc'
  // Not a client parameter: injected after parsing from the request's profile
  // cookie. It rides in the query object so the order memo key (a JSON dump of
  // the query) invalidates when a different member asks, because the rating,
  // favorite and watch-filter predicates are per profile.
  profileId?: string
}

const QUERY_RESOLUTIONS = ['4K', '2K', '1080p', '720p', '480p', 'other']
const QUERY_ORIENTATIONS = ['landscape', 'portrait', 'square']
const QUERY_DURATIONS = ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min']
const QUERY_SORTS = ['duration', 'size', 'date', 'rating']

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

// Parses /api/videos query parameters. Returns null when no criterion is
// present (plain cursor paging / legacy full download). Invalid values are a
// 400: the client only ever sends canonical values, so anything else is a bug
// or a hand-built URL that should fail loudly instead of silently matching
// everything.
export function parseVideoQuery(search: Record<string, unknown>): VideoQuery | null {
  const query: VideoQuery = { selectedTagIds: [], tagMatch: 'any', dir: 'desc' }
  query.searchQuery = optionalString(search.searchQuery)
  if (typeof search.selectedTagIds === 'string' && search.selectedTagIds !== '') {
    query.selectedTagIds = search.selectedTagIds.split(',').filter(id => id !== '')
  }
  if (search.tagMatch !== undefined) {
    if (search.tagMatch !== 'any' && search.tagMatch !== 'all') throw new Error('tagMatch must be "any" or "all"')
    query.tagMatch = search.tagMatch
  }
  query.selectedPath = optionalString(search.selectedPath)
  if (search.year !== undefined) {
    const year = Number(search.year)
    if (!Number.isInteger(year) || year < 1900 || year > 2100) throw new Error('year must be an integer between 1900 and 2100')
    query.year = year
  }
  if (search.resolution !== undefined) {
    if (typeof search.resolution !== 'string' || !QUERY_RESOLUTIONS.includes(search.resolution)) throw new Error('invalid resolution')
    query.resolution = search.resolution
  }
  if (search.orientation !== undefined) {
    if (typeof search.orientation !== 'string' || !QUERY_ORIENTATIONS.includes(search.orientation)) throw new Error('invalid orientation')
    query.orientation = search.orientation
  }
  if (search.rating !== undefined) {
    const rating = Number(search.rating)
    if (!Number.isInteger(rating) || rating < 0 || rating > 5) throw new Error('rating must be an integer between 0 and 5')
    query.rating = rating
  }
  if (search.duration !== undefined) {
    if (typeof search.duration !== 'string' || !QUERY_DURATIONS.includes(search.duration)) throw new Error('invalid duration')
    query.duration = search.duration
  }
  query.country = optionalString(search.country)
  query.scene = optionalString(search.scene)
  query.person = optionalString(search.person)
  query.codec = optionalString(search.codec)
  if (search.favorite !== undefined) {
    if (search.favorite !== '1' && search.favorite !== '0') throw new Error('favorite must be "1" or "0"')
    query.favorite = search.favorite === '1'
  }
  query.faceClusterId = optionalString(search.faceClusterId)
  query.collectionId = optionalString(search.collectionId)
  query.seriesKey = optionalString(search.seriesKey)
  if (search.watchFilter !== undefined) {
    if (search.watchFilter !== 'continue' && search.watchFilter !== 'recent' && search.watchFilter !== 'watched') {
      throw new Error('watchFilter must be "continue", "recent" or "watched"')
    }
    query.watchFilter = search.watchFilter
  }
  if (search.sort !== undefined) {
    if (typeof search.sort !== 'string' || !QUERY_SORTS.includes(search.sort)) throw new Error('invalid sort')
    query.sort = search.sort as VideoQuery['sort']
  }
  if (search.shuffle !== undefined) {
    const seed = Number(search.shuffle)
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('invalid shuffle seed')
    query.shuffle = seed
  }
  // Without an explicit sort, collection and series views keep their stored /
  // episode order (mirrors computeView's ordering rules).
  if (query.sort === undefined && query.collectionId) query.collectionOrder = true
  if (query.sort === undefined && query.seriesKey) query.seriesOrder = true
  if (search.dir !== undefined) {
    if (search.dir !== 'asc' && search.dir !== 'desc') throw new Error('dir must be "asc" or "desc"')
    query.dir = search.dir
  }
  const hasCriteria = query.searchQuery !== undefined || query.selectedTagIds.length > 0
    || query.selectedPath !== undefined || query.year !== undefined || query.resolution !== undefined
    || query.orientation !== undefined || query.rating !== undefined || query.duration !== undefined
    || query.country !== undefined || query.scene !== undefined || query.person !== undefined
    || query.codec !== undefined || query.favorite !== undefined || query.faceClusterId !== undefined
    || query.collectionId !== undefined || query.seriesKey !== undefined || query.watchFilter !== undefined
    || query.sort !== undefined || query.shuffle !== undefined
  return hasCriteria ? query : null
}

// Same haystack as filterVideos: name, title, year, tag names, person,
// country, scene, device, cast, studio, synopsis. The haystack used to be
// rebuilt for every row on every query (array spread + join + toLowerCase) —
// on a 50k library that is tens of megabytes of transient strings per keystroke
// round-trip. The rows array is memo-held, so both caches hang off the row
// objects and live as long as the memo:
// - `_search` re-derives when the meta version moved (title/synopsis/cast
//   edits). Tag names stay OUT of the cached text and join in per query — a
//   tag rename must change results instantly, without invalidating anything.
// - `_pinyin` keys reuse by field-string identity: name/title/person rarely
//   change, and the pinyin conversion is the expensive part.
interface RowSearchCache { metaVersion: number; text: string }
interface RowPinyinCache { name: string; title: string | null; person: string | null; keys: Array<{ full: string; initials: string }> }
type SearchableRow = RawVideoEntry & { _search?: RowSearchCache; _pinyin?: RowPinyinCache }

function rowSearchText(entry: SearchableRow, data: AppData, meta: VideoMeta, tagNamesById: Record<string, string>): string {
  const metaVersion = getMetaVersion()
  if (entry._search?.metaVersion !== metaVersion) {
    entry._search = {
      metaVersion,
      text: [
        entry.name,
        meta.title ?? '',
        meta.year ? String(meta.year) : '',
        ...(meta.cast ?? []),
        meta.studio ?? '',
        meta.synopsis ?? '',
        meta.person, meta.country, meta.scene, meta.device,
      ].filter(Boolean).join('\n').toLowerCase(),
    }
  }
  const tagNames = entryTagNames(data, entry, tagNamesById)
  if (tagNames.length === 0) return entry._search.text
  return `${entry._search.text}\n${tagNames.map(name => name.toLowerCase()).join('\n')}`
}

function rowPinyinKeys(entry: SearchableRow, meta: VideoMeta): Array<{ full: string; initials: string }> {
  const name = entry.name
  const title = meta.title ?? null
  const person = meta.person || null
  const cached = entry._pinyin
  if (cached && cached.name === name && cached.title === title && cached.person === person) return cached.keys
  const keys = [getPinyinKeys(name)]
  if (person) keys.push(getPinyinKeys(person))
  if (title) keys.push(getPinyinKeys(title))
  entry._pinyin = { name, title, person, keys }
  return keys
}

function filterRowsForQuery(rows: RawVideoEntry[], data: AppData, query: VideoQuery, activeIds: Set<string>): RawVideoEntry[] {
  const profileId = query.profileId ?? DEFAULT_PROFILE_ID
  const tagNamesById: Record<string, string> = {}
  for (const tag of data.tags) tagNamesById[tag.id] = tag.name
  const predicates = query.searchQuery !== undefined ? parseSearchQuery(query.searchQuery) : null
  // One FTS lookup narrows the row set before the per-row haystack/pinyin
  // checks; null means the query cannot use the index and every row keeps the
  // old path. The checks below still run on the survivors, so a hit here can
  // never invent a result.
  const ftsCandidates = predicates && predicates.freeText.length > 0
    ? searchFtsVideoIds(predicates.freeText)
    : null
  const collectionMembership = query.collectionId
    ? new Set((data.collections.find(c => c.id === query.collectionId)?.items ?? []).map(item => item.videoId))
    : null
  let clusterVideoIds: Set<string> | null = null
  if (query.faceClusterId) {
    clusterVideoIds = new Set<string>()
    const cluster = data.faceClusters[query.faceClusterId]
    if (cluster) {
      for (const faceId of cluster.faceIds) {
        const face = data.faces[faceId]
        if (face && activeIds.has(face.videoId)) clusterVideoIds.add(face.videoId)
      }
    }
  }

  return rows.filter(entry => {
    if (ftsCandidates && !ftsCandidates.has(entry.id)) return false
    const row = entry as SearchableRow
    const meta = data.videoMeta[entry.id] || defaultMeta
    if (predicates) {
      const freeTerms = predicates.freeText
      if (freeTerms.length > 0) {
        const haystack = rowSearchText(row, data, meta, tagNamesById)
        const textHit = (term: string) => haystack.includes(term)
        const pinyinKeys = rowPinyinKeys(row, meta)
        const pinyinHit = (term: string) => pinyinKeys.some(keys =>
          keys.full.includes(term) || keys.initials.includes(term))
        if (!freeTerms.every(term => textHit(term) || pinyinHit(term))) return false
      }
      if (predicates.resolutions.length > 0 && !predicates.resolutions.includes(meta.resolution ?? '')) return false
      if (predicates.durations.length > 0 && !predicates.durations.includes(meta.durationCategory ?? '')) return false
      if (predicates.ratings.length > 0 && !predicates.ratings.some(rating =>
        ratingMatchesValue(getProfileMeta(data, profileId, entry.id)?.rating ?? meta.rating, rating))) return false
      if (predicates.years.length > 0 && !predicates.years.includes(meta.year ?? -1)) return false
      if (predicates.countries.length > 0 && !predicates.countries.some(country => (meta.country || '').toLowerCase().includes(country))) return false
      if (predicates.scenes.length > 0 && !predicates.scenes.some(scene => (meta.scene || '').toLowerCase().includes(scene))) return false
      if (predicates.persons.length > 0 && !predicates.persons.some(person => (meta.person || '').toLowerCase().includes(person))) return false
      if (predicates.tagNames.length > 0 && !predicates.tagNames.every(tagName =>
        (data.videoTags[entry.id] || []).some(tid => (tagNamesById[tid] || '').toLowerCase().includes(tagName)))) return false
    }
    if (query.selectedTagIds.length > 0) {
      const tags = data.videoTags[entry.id] || []
      const matched = query.tagMatch === 'all'
        ? query.selectedTagIds.every(tid => tags.includes(tid))
        : query.selectedTagIds.some(tid => tags.includes(tid))
      if (!matched) return false
    }
    if (query.selectedPath !== undefined && !entry.path.startsWith(query.selectedPath)) return false
    if (query.year !== undefined && yearKeyOf(entry.lastModified) !== String(query.year)) return false
    if (query.resolution !== undefined && meta.resolution !== query.resolution) return false
    if (query.orientation !== undefined && meta.orientation !== query.orientation) return false
    // Rating and favorite match the requesting profile's effective values, not
    // the shared base: a member filters by their own stars and favorites.
    const effectiveRating = getProfileMeta(data, profileId, entry.id)?.rating ?? meta.rating
    if (query.rating !== undefined && effectiveRating !== query.rating) return false
    if (query.duration !== undefined && meta.durationCategory !== query.duration) return false
    if (query.country !== undefined && meta.country !== query.country) return false
    if (query.scene !== undefined && meta.scene !== query.scene) return false
    if (query.person !== undefined && meta.person !== query.person) return false
    if (query.codec !== undefined && meta.codec !== query.codec) return false
    if (query.favorite !== undefined && !!(getProfileMeta(data, profileId, entry.id)?.favorite ?? meta.favorite) !== query.favorite) return false
    if (clusterVideoIds && !clusterVideoIds.has(entry.id)) return false
    if (collectionMembership && !collectionMembership.has(entry.id)) return false
    if (query.seriesKey !== undefined && parseSeriesInfo(entry.name, entry.path)?.key !== query.seriesKey) return false
    if (query.watchFilter !== undefined) {
      const watch = getWatchState(data, profileId, entry.id)
      if (query.watchFilter === 'watched') {
        // The cleanup view: finished and still on disk, i.e. a recycle
        // candidate. A partially watched clip is "Continue Watching" instead.
        if (!watch?.watched) return false
      } else if (query.watchFilter === 'recent') {
        if (!watch) return false
      } else {
        // Same continue rule as buildLibraryCounts: started (>=15s) and not
        // finished (95% or within 5s of the end; unknown duration counts as
        // unfinished).
        if (!watch || watch.watched) return false
        const incomplete = !(watch.duration > 0) || !isWatchComplete(watch.position, watch.duration)
        if (!(watch.position >= 15 && incomplete)) return false
      }
    }
    return true
  })
}

function entryTagNames(data: AppData, entry: RawVideoEntry, tagNamesById: Record<string, string>): string[] {
  return (data.videoTags[entry.id] || []).map(tid => tagNamesById[tid])
}

// ratingMatches works on VideoFile ({ meta: { rating } }); a tiny structural
// twin keeps the server filter allocation-free per row. The rating predicate
// compares the profile-effective value, so the caller passes it in directly.
function ratingMatchesValue(value: number, rating: ReturnType<typeof parseSearchQuery>['ratings'][number]): boolean {
  switch (rating.op) {
    case '>=': return value >= rating.exact
    case '<=': return value <= rating.exact
    case '>': return value > rating.exact
    case '<': return value < rating.exact
    default: return value === rating.exact
  }
}

// Deterministic 32-bit hash (FNV-1a plus an avalanche step) of the shuffle
// seed and the video id. The same seed always produces the same order — on
// every request, in every page and after every restart — and neighbouring
// ids do not produce neighbouring keys, so the order looks random.
function shuffleKey(seed: number, id: string): number {
  let hash = (0x811c9dc5 ^ (seed >>> 0)) >>> 0
  for (let i = 0; i < id.length; i++) {
    hash = (hash ^ id.charCodeAt(i)) >>> 0
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x7feb352d) >>> 0
  hash ^= hash >>> 15
  hash = Math.imul(hash, 0x846ca68b) >>> 0
  hash ^= hash >>> 16
  return hash >>> 0
}

// Orders the filtered rows. Shuffle > explicit sort > collection position
// order > series episode order > library order (lastModified DESC, id ASC).
// Ties are broken by id ascending in every mode, keeping the order total so
// the keyset cursor can never straddle a tie differently between requests.
// cursorDir tells the cursor which way the key grows, which is what makes a
// hash-ordered (ascending) page work with the same keyset format.
function orderRowsForQuery(filtered: RawVideoEntry[], data: AppData, query: VideoQuery): { ordered: RawVideoEntry[]; cursorKeyOf: (entry: RawVideoEntry) => number; cursorDir: 'asc' | 'desc' } {
  if (query.shuffle !== undefined) {
    const seed = query.shuffle >>> 0
    // Keys are materialized once per row and then reused by the sort, the
    // cursor lookup and the next cursor — recomputing the FNV-1a hash inside
    // the comparator cost O(n log n) passes over every id.
    const decorated = filtered.map(entry => ({ entry, key: shuffleKey(seed, entry.id) }))
    decorated.sort((a, b) => a.key - b.key
      || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
    const keyById = new Map(decorated.map(item => [item.entry.id, item.key]))
    const keyOf = (entry: RawVideoEntry): number => keyById.get(entry.id) ?? shuffleKey(seed, entry.id)
    return { ordered: decorated.map(item => item.entry), cursorKeyOf: keyOf, cursorDir: 'asc' }
  }
  if (query.sort) {
    const dir = query.dir === 'asc' ? 1 : -1
    const profileId = query.profileId ?? DEFAULT_PROFILE_ID
    const rawKeyOf = (entry: RawVideoEntry): number => {
      const meta = data.videoMeta[entry.id] || defaultMeta
      switch (query.sort) {
        case 'duration': return meta.duration || 0
        case 'size': return entry.size
        case 'date': return entry.lastModified
        // Sorting by stars follows the requesting profile's effective rating.
        case 'rating': return getProfileMeta(data, profileId, entry.id)?.rating ?? meta.rating
        default: return entry.lastModified
      }
    }
    // Same materialization as the shuffle branch: one key read per row.
    const decorated = filtered.map(entry => ({ entry, key: rawKeyOf(entry) }))
    decorated.sort((a, b) => dir * (a.key - b.key)
      || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
    const keyById = new Map(decorated.map(item => [item.entry.id, item.key]))
    return {
      ordered: decorated.map(item => item.entry),
      cursorKeyOf: entry => keyById.get(entry.id) ?? rawKeyOf(entry),
      cursorDir: query.dir,
    }
  }
  if (query.collectionOrder && query.collectionId) {
    const order = new Map<string, number>()
    ;(data.collections.find(c => c.id === query.collectionId)?.items ?? []).forEach((item, index) => {
      if (!order.has(item.videoId)) order.set(item.videoId, index)
    })
    const keyOf = (entry: RawVideoEntry): number => order.get(entry.id) ?? Number.MAX_SAFE_INTEGER
    const ordered = [...filtered].sort((a, b) => {
      const cmp = keyOf(a) - keyOf(b)
      return cmp !== 0 ? cmp : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    })
    // The stored position order grows with the index, so the cursor advances
    // upwards — the request direction does not describe this order.
    return { ordered, cursorKeyOf: keyOf, cursorDir: 'asc' }
  }
  if (query.seriesOrder && query.seriesKey) {
    const keyOf = (entry: RawVideoEntry): number => {
      const info = parseSeriesInfo(entry.name, entry.path)
      return (info ? info.season * 1_000_000 + info.episode : Number.MAX_SAFE_INTEGER)
    }
    const ordered = [...filtered].sort((a, b) => {
      const cmp = keyOf(a) - keyOf(b)
      return cmp !== 0 ? cmp : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    })
    // Episode order grows with the episode number: same as the stored order.
    return { ordered, cursorKeyOf: keyOf, cursorDir: 'asc' }
  }
  // Library order: rows are already sorted (lastModified DESC, id ASC); the
  // cursor key is the lastModified, matching the existing page format. The
  // order always descends, whatever `dir` says — the library order ignores it.
  return { ordered: filtered, cursorKeyOf: entry => entry.lastModified, cursorDir: 'desc' }
}

function serveVideoQuery(res: express.Response, rows: RawVideoEntry[], data: AppData, query: VideoQuery, cursorParam: unknown, limit: number, migrations: LibraryRowsMemo['migrations'], rejections: LibraryRowsMemo['migrationRejections'], rowsKey: string, profileId: string) {
  const { ordered, cursorKeyOf, cursorDir } = getQueryOrder(rows, data, query, rowsKey)

  let startIndex = 0
  if (cursorParam !== undefined) {
    if (typeof cursorParam !== 'string') {
      res.status(400).json({ success: false, error: 'cursor must be "<sortKey>:<videoId>"' })
      return
    }
    const sep = cursorParam.indexOf(':')
    const cursorKey = sep > 0 ? Number(cursorParam.slice(0, sep)) : NaN
    const cursorId = sep > 0 ? cursorParam.slice(sep + 1) : ''
    if (!Number.isFinite(cursorKey) || !cursorId) {
      res.status(400).json({ success: false, error: 'cursor must be "<sortKey>:<videoId>"' })
      return
    }
    // Rows sorting strictly after the cursor position in the array order:
    // smaller keys first when descending, larger keys first when ascending,
    // id ascending inside a tie. cursorDir is the direction the ORDER BY
    // actually grows in — the shuffle order is ascending by hash even though
    // the default direction is 'desc'.
    startIndex = findCursorIndex(ordered, cursorKeyOf, cursorDir, cursorKey, cursorId)
  }

  const pageRows = ordered.slice(startIndex, startIndex + limit)
  const last = pageRows[pageRows.length - 1]
  const nextCursor = last && startIndex + pageRows.length < ordered.length
    ? `${cursorKeyOf(last)}:${last.id}` : null
  const page = pageRows.map(entry => projectRawVideo(entry, data, profileId))
  stampDecodeFailuresForPage(page)
  res.json({ success: true, data: { videos: page, nextCursor, total: ordered.length, counts: buildLibraryCountsCached(rows, data, rowsKey, profileId), migrations, migrationRejections: rejections } })
}

// The undecodable mark is derived from the in-memory decode-failure cache,
// never stored: stamp it onto a copy of each marked video's meta so cards can
// badge sources ffmpeg cannot read. Copying keeps the shared meta object
// clean, so a later persist can never write the transient flag.
function stampDecodeFailuresForPage(videos: VideoInfo[]) {
  for (const video of videos) {
    if (isDecodeFailureCached(video.id)) {
      video.meta = { ...video.meta, undecodable: true }
    }
  }
}

// Shared rows access for every route that needs the whole library in memory
// (the paged grid, similarity recommendations). Builds the memo on demand
// and reuses it while the scan freshness key is unchanged.
function ensureLibraryRows(data: AppData): LibraryRowsMemo {
  // 'online' for a not-yet-probed folder: the row builder walks it (the walk
  // records unreadable roots itself), while the destructive gates keep the
  // fail-closed default. A provisional 'offline' here would blank the whole
  // listing on the first request after boot.
  const health = scanPathsHealthCached(data.scanPaths, 'online')
  const keyOf = () => JSON.stringify([
    getScanFreshnessStamp(data.scanPaths),
    health.map(entry => [entry.path, entry.status]),
    data.scanPathDefaults,
  ])
  let memo = libraryRowsMemo
  if (!memo || memo.sourceData !== data || memo.key !== keyOf()) {
    memo = buildLibraryRowsMemo(data, health)
    // Cold fills change the generation, so retain the post-build stamp.
    memo.key = keyOf()
    libraryRowsMemo = memo
  }
  return memo
}

// --- Similarity recommendations (whole library, not the loaded window) ---
// Mirrors the client fallback's weights exactly (shared tag +4, same person
// +4, shared face cluster +2, same folder +2, country +1, scene +1,
// unwatched +3) but ranks every row server-side, so a 10k-row library
// recommends beyond the 500-row window the client holds. The unwatched
// boost follows the requesting profile, like every other per-profile view.
app.get('/api/videos/:videoId/recommendations', (req, res) => {
  const data = loadData()
  const profileId = resolveProfileId(req)
  const current = lookupVideoRaw(req.params.videoId)
  if (!current) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const limitParam = Number(req.query.limit)
  const limit = Number.isInteger(limitParam) && limitParam >= 1 && limitParam <= 30 ? limitParam : 15

  const rows = ensureLibraryRows(data).rows
  // Face clusters by video: the client builds the same reverse index.
  const clusterIdsByVideo = new Map<string, string[]>()
  for (const face of Object.values(data.faces)) {
    if (!face) continue
    const list = clusterIdsByVideo.get(face.videoId) ?? []
    if (!list.includes(face.clusterId)) list.push(face.clusterId)
    clusterIdsByVideo.set(face.videoId, list)
  }
  const folderOf = (filePath: string) => {
    const dir = path.dirname(filePath)
    return process.platform === 'win32' ? dir.toLowerCase() : dir
  }
  const currentFolder = folderOf(current.path)
  const currentClusters = clusterIdsByVideo.get(current.id) ?? []

  const scored: Array<{ entry: RawVideoEntry; score: number }> = []
  for (const entry of rows) {
    if (entry.id === current.id) continue
    const meta = data.videoMeta[entry.id] || defaultMeta
    const currentMeta = data.videoMeta[current.id] || defaultMeta
    let score = 0
    const entryTags = new Set(data.videoTags[entry.id] ?? [])
    for (const tagId of data.videoTags[current.id] ?? []) {
      if (entryTags.has(tagId)) score += 4
    }
    if (meta.person && meta.person === currentMeta.person) score += 4
    for (const clusterId of clusterIdsByVideo.get(entry.id) ?? []) {
      if (currentClusters.includes(clusterId)) score += 2
    }
    if (folderOf(entry.path) === currentFolder) score += 2
    if (meta.country && meta.country === currentMeta.country) score += 1
    if (meta.scene && meta.scene === currentMeta.scene) score += 1
    if (!getWatchState(data, profileId, entry.id)?.watched) score += 3
    if (score <= 0) continue
    scored.push({ entry, score })
  }
  scored.sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
  const page = scored.slice(0, limit).map(item => projectRawVideo(item.entry, data, profileId))
  stampDecodeFailuresForPage(page)
  res.json({ success: true, data: { recommendations: page } })
})

app.get('/api/videos', (req, res) => {
  const data = loadData()
  // Reads stay read-shaped: watcher sync lives in the routes that change scan
  // paths (and in POST /api/library/refresh for import/restore follow-ups),
  // and the path-health verdict — statSync + readdirSync per scan root, which
  // a slow or offline network drive turns into an event-loop stall on EVERY
  // page request — is served from a short production-only cache. The
  // remaining side effect is the throttled, fully asynchronous revalidation
  // walk below: a "pure read" there would strand externally renamed files on
  // their old ids until the next restart, and it costs nothing but a schedule.
  const memo = ensureLibraryRows(data)
  const rows = memo.rows
  // Consume migration notifications once, even when later pages reuse the rows.
  const migrations = memo.migrations
  memo.migrations = []
  const migrationRejections = memo.migrationRejections
  memo.migrationRejections = []
  // Memo hits must still revalidate paths beyond the watcher's reach.
  if (isProductionListening()) {
    for (const entry of scanPathsHealthCached(data.scanPaths)) {
      if (entry.status === 'online') scheduleScanRevalidate(entry.path)
    }
  }

  // The undecodable badge is stamped by stampDecodeFailuresForPage (module
  // scope, shared with the query path below).

  const cursorParam = req.query.cursor
  const limitParam = req.query.limit

  let limit = VIDEO_PAGE_DEFAULT
  if (limitParam !== undefined) {
    const parsed = Number(limitParam)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > VIDEO_PAGE_MAX) {
      res.status(400).json({ success: false, error: `limit must be an integer between 1 and ${VIDEO_PAGE_MAX}` })
      return
    }
    limit = parsed
  }

  // The requesting member's slice: watch rows, rating/favorite overrides and
  // the census all follow the profile cookie.
  const profileId = resolveProfileId(req)

  // Query mode: any filter/search/sort criterion routes through the server-side
  // filter+sort+keyset path; `total` is the filtered count, `counts` stays the
  // whole-library census. Evaluated before the legacy branches so a search
  // without cursor/limit gets the paged query shape instead of a full download.
  try {
    const query = parseVideoQuery(req.query as Record<string, unknown>)
    if (query) {
      query.profileId = profileId
      serveVideoQuery(res, rows, data, query, cursorParam, limit, migrations, migrationRejections, memo.key, profileId)
      return
    }
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message })
    return
  }

  if (cursorParam === undefined && limitParam === undefined) {
    // The legacy unpaginated download — a multi-megabyte JSON document — is a
    // host-machine affordance only now. The SPA has been windowed
    // (limit/cursor) for a long time, so the only clients without params are
    // old tabs and scripts; letting any LAN device assemble and zip the whole
    // library with one GET was an easy amplification target. Everyone else
    // pages like the client does.
    if (!isLocalControlRequest(req)) {
      res.status(400).json({ success: false, error: 'Unpaginated /api/videos is only served to the host machine — pass limit (and cursor)' })
      return
    }
    const videos = rows.map(entry => projectRawVideo(entry, data, profileId))
    stampDecodeFailuresForPage(videos)
    res.json({ success: true, data: { videos, total: rows.length, counts: buildLibraryCountsCached(rows, data, memo.key, profileId), migrations, migrationRejections } })
    return
  }

  let startIndex = 0
  if (cursorParam !== undefined) {
    if (typeof cursorParam !== 'string') {
      res.status(400).json({ success: false, error: 'cursor must be "<lastModified>:<videoId>"' })
      return
    }
    const sep = cursorParam.indexOf(':')
    const cursorModified = sep > 0 ? Number(cursorParam.slice(0, sep)) : NaN
    const cursorId = sep > 0 ? cursorParam.slice(sep + 1) : ''
    if (!Number.isFinite(cursorModified) || !cursorId) {
      res.status(400).json({ success: false, error: 'cursor must be "<lastModified>:<videoId>"' })
      return
    }
    // After "<lm>:<id>" come the rows sorting later: older files, or files at
    // the same moment with a larger id.
    startIndex = findCursorIndex(rows, entry => entry.lastModified, 'desc', cursorModified, cursorId)
  }

  const pageRows = rows.slice(startIndex, startIndex + limit)
  const last = pageRows[pageRows.length - 1]
  const nextCursor = last && startIndex + pageRows.length < rows.length
    ? `${last.lastModified}:${last.id}` : null
  const page = pageRows.map(entry => projectRawVideo(entry, data, profileId))
  stampDecodeFailuresForPage(page)
  res.json({ success: true, data: { videos: page, nextCursor, total: rows.length, counts: buildLibraryCountsCached(rows, data, memo.key, profileId), migrations, migrationRejections } })
})

// Batch lookup by id. The player's navigation chain — a collection's stored
// order, a series' episode order — reaches far beyond the 500-row window the
// grid holds, so the player asks for the exact ids it needs instead of
// rebuilding the order from whatever happens to be loaded. Registered before
// /api/videos/:videoId so the literal path wins over the id parameter.
const VIDEO_IDS_MAX = 200
app.get('/api/videos/ids', (req, res) => {
  const raw = typeof req.query.ids === 'string' ? req.query.ids : ''
  const ids = raw.split(',').map(id => id.trim()).filter(Boolean).slice(0, VIDEO_IDS_MAX)
  if (ids.length === 0) {
    res.status(400).json({ success: false, error: 'ids must be a comma-separated list of video ids' })
    return
  }
  const data = loadData()
  const profileId = resolveProfileId(req)
  const videos: VideoInfo[] = []
  // The answer keeps the requested order — the caller asked for a chain, not
  // for a set.
  for (const id of ids) {
    const entry = lookupVideoRaw(id)
    if (!entry) continue
    videos.push(projectRawVideo(entry, data, profileId))
  }
  stampDecodeFailuresForPage(videos)
  res.json({ success: true, data: videos })
})

// --- Scan paths ---
app.get('/api/scan-paths', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scanPaths })
})

// Folder-level default metadata (country/scene/year/rating), keyed by scan
// path. Editing the template is a host decision like adding the folder itself;
// writes must be JSON so a form post cannot smuggle one through.
function validateScanPathDefault(value: unknown): ScanPathDefault | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const accepted: ScanPathDefault = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'country' || key === 'scene') {
      if (typeof entry !== 'string' || entry.length > 60) return null
      if (entry) accepted[key] = entry
    } else if (key === 'year') {
      if (entry === null || entry === undefined || entry === '') continue
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1900 || entry > 2100) return null
      accepted.year = entry
    } else if (key === 'rating') {
      if (entry === null || entry === undefined || entry === '') continue
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0 || entry > 5) return null
      if (entry > 0) accepted.rating = entry
    } else {
      return null
    }
  }
  return accepted
}

app.get('/api/scan-paths/defaults', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scanPathDefaults ?? {} })
})

app.put('/api/scan-paths/defaults', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { path: scanPath, defaults } = req.body ?? {}
  if (!scanPath || typeof scanPath !== 'string') {
    res.status(400).json({ success: false, error: 'Path is required' })
    return
  }
  const data = loadData()
  if (!data.scanPaths.includes(scanPath)) {
    res.status(404).json({ success: false, error: 'Path is not a loaded scan path' })
    return
  }
  // null clears the template; an object replaces it wholesale.
  let next: ScanPathDefault | null = null
  if (defaults !== null && defaults !== undefined) {
    next = validateScanPathDefault(defaults)
    if (!next) {
      res.status(400).json({ success: false, error: 'defaults must be an object of country/scene/year/rating' })
      return
    }
  }
  if (next && Object.keys(next).length > 0) {
    data.scanPathDefaults = { ...(data.scanPathDefaults ?? {}), [scanPath]: next }
  } else {
    const rest = { ...(data.scanPathDefaults ?? {}) }
    delete rest[scanPath]
    data.scanPathDefaults = rest
  }
  persistSetting('scanPathDefaults')
  res.json({ success: true, data: { path: scanPath, defaults: data.scanPathDefaults[scanPath] ?? null } })
})

// Backfill the template (plus filename years) onto every video under a scan
// path, filling blanks only. Works with no template at all, in which case it
// is a pure filename-year backfill.
app.post('/api/scan-paths/apply-defaults', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { path: scanPath } = req.body ?? {}
  const data = loadData()
  if (!scanPath || typeof scanPath !== 'string' || !data.scanPaths.includes(scanPath)) {
    res.status(404).json({ success: false, error: 'Path is not a loaded scan path' })
    return
  }
  const result = applyScanPathDefaults(data, scanPath)
  res.json({ success: true, data: result })
})

// Directory listing for the folder picker: Windows drives at the root,
// subdirectories below. Read-only companion to POST /api/scan-paths so a new
// user never has to type a path by hand — one typo'd character silently
// scanned nothing. Enumerating arbitrary paths (and drives) is a host-only
// capability: a LAN client must not walk the server's filesystem.
app.get('/api/browse-dir', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Folder browsing is only available to local clients' })
    return
  }
  const raw = typeof req.query.path === 'string' ? req.query.path.trim() : ''
  if (!raw) {
    const drives: Array<{ name: string; path: string }> = []
    for (let code = 65; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`
      try { if (fs.statSync(drive).isDirectory()) drives.push({ name: drive, path: drive }) } catch { /* no such drive */ }
    }
    res.json({ success: true, data: { current: null, parent: null, entries: drives } })
    return
  }
  const current = path.resolve(raw)
  let stat: fs.Stats
  try { stat = fs.statSync(current) } catch {
    res.status(400).json({ success: false, error: 'Path does not exist' })
    return
  }
  if (!stat.isDirectory()) {
    res.status(400).json({ success: false, error: 'Path is not a folder' })
    return
  }
  const entries: Array<{ name: string; path: string }> = []
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    // Windows system folders are never scan candidates and often throw.
    if (entry.name.startsWith('$') || entry.name === 'System Volume Information') continue
    const entryPath = path.join(current, entry.name)
    try { if (fs.statSync(entryPath).isDirectory()) entries.push({ name: entry.name, path: entryPath }) } catch { /* inaccessible */ }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const parent = current === path.parse(current).root ? null : path.dirname(current)
  res.json({ success: true, data: { current, parent, entries } })
})

// --- Virtual directory tree over the library snapshot ---
// The scan roots are a flat list; this endpoint exposes the subfolder
// hierarchy that actually contains videos, aggregated in memory from the
// snapshot (no filesystem walk, so it is safe to serve to every reader).
// `path` empty lists the roots; a subpath must sit inside a loaded root,
// which keeps the endpoint from probing arbitrary filesystem locations.
function pathUnderRoot(childPath: string, rootPath: string): boolean {
  const child = path.resolve(childPath)
  const root = path.resolve(rootPath)
  const fold = (value: string) => (process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value)
  const normalizedRoot = fold(root.endsWith(path.sep) ? root : root + path.sep)
  return fold(child).startsWith(normalizedRoot)
}

app.get('/api/library/dirs', (req, res) => {
  const data = loadData(true)
  const snapshot = readLibrarySnapshotRows()
  const entries = Object.values(snapshot)
  const raw = typeof req.query.path === 'string' ? req.query.path.trim() : ''
  const dirName = (value: string) => value.split(/[\\/]/).filter(Boolean).pop() ?? value
  if (!raw) {
    const children = data.scanPaths.map(scanPath => ({
      name: dirName(scanPath),
      path: scanPath,
      count: entries.filter(entry => pathUnderRoot(entry.path, scanPath)).length,
    })).sort((a, b) => a.name.localeCompare(b.name))
    res.json({ success: true, data: { parent: null, children } })
    return
  }
  const requested = path.resolve(raw)
  const root = data.scanPaths.find(scanPath =>
    pathUnderRoot(requested, scanPath) || path.resolve(scanPath) === requested)
  if (!root) {
    res.status(400).json({ success: false, error: 'Path is not inside the loaded folders' })
    return
  }
  const prefix = requested.endsWith(path.sep) ? requested : requested + path.sep
  const childDirs = new Map<string, number>()
  let ownCount = 0
  for (const entry of entries) {
    if (!pathUnderRoot(entry.path, requested)) continue
    ownCount++
    const relative = entry.path.slice(prefix.length)
    // The tree expands one level at a time: only the FIRST segment of the
    // relative path is a child here (deeper levels come from expanding that
    // child). A single-segment relative path is a file sitting directly in
    // this folder — it contributes to the count but has no child node.
    const segments = relative.split(/[\\/]/)
    if (segments.length > 1 && segments[0]) {
      childDirs.set(segments[0], (childDirs.get(segments[0]) ?? 0) + 1)
    }
  }
  const children = [...childDirs.entries()].map(([segment, count]) => ({
    name: segment,
    path: path.join(requested, segment),
    count,
  })).sort((a, b) => a.name.localeCompare(b.name))
  const parent = path.resolve(requested) === path.resolve(root)
    ? null
    : path.dirname(requested)
  res.json({ success: true, data: { parent, children, count: ownCount } })
})

// Adding or removing scan paths decides which local folders the server reads
// and watches — a host decision, not something a LAN client may make.
// Windows and macOS volumes are case-insensitive: C:\Videos and c:\videos are
// the same folder, but path.resolve preserves the case it was given. Comparing
// raw strings let both roots coexist, and since the video id hashes the path
// string the same file then appeared twice, each with its own thumbnail,
// tags and progress.
function scanPathKey(scanPath: string): string {
  const resolved = path.resolve(scanPath)
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
}

app.post('/api/scan-paths', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  const { path: scanPath } = req.body
  if (!scanPath || typeof scanPath !== 'string') {
    res.status(400).json({ success: false, error: 'Path is required' })
    return
  }
  const normalizedPath = path.resolve(scanPath)
  if (!fs.existsSync(normalizedPath)) {
    res.status(400).json({ success: false, error: 'Path does not exist' })
    return
  }
  const data = loadData()
  const alreadyPresent = data.scanPaths.some(existing => scanPathKey(existing) === scanPathKey(normalizedPath))
  if (!alreadyPresent) {
    data.scanPaths.push(normalizedPath)
    persistSetting('scanPaths')
    syncDuplicatePaths(data.scanPaths)
    syncLibraryWatchers(data.scanPaths)
    // First scan runs as an observable background job: the client polls the
    // progress endpoint and can cancel instead of staring at a spinner while a
    // large folder is walked synchronously inside the list request.
    if (isProductionListening()) startScanJob(normalizedPath)
  }
  res.json({ success: true, data: data.scanPaths })
})

// --- Explicit, cancellable scan (progress + ETA for the first big folder) ---
app.get('/api/library/scan-progress', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan progress is only available to local clients' })
    return
  }
  res.json({ success: true, data: { jobs: getScanJobs(loadData().scanPaths) } })
})

app.post('/api/library/scan', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scanning is only available to local clients' })
    return
  }
  const scanPaths = loadData().scanPaths
  const started = scanPaths.filter(scanPath => startScanJob(scanPath)?.state === 'scanning').length
  res.json({ success: true, data: { started, jobs: getScanJobs(scanPaths) } })
})

app.post('/api/library/scan/cancel', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scanning is only available to local clients' })
    return
  }
  const body = req.body ?? {}
  const scanPath = typeof body.scanPath === 'string' ? body.scanPath : undefined
  res.json({ success: true, data: { cancelled: cancelScanJob(scanPath) } })
})

app.delete('/api/scan-paths', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  const { path: scanPath } = req.body
  const data = loadData()
  data.scanPaths = data.scanPaths.filter(p => scanPathKey(p) !== scanPathKey(scanPath))
  persistSetting('scanPaths')
  // Files under a removed path stay on disk unlisted; they must not pose as
  // "vanished" candidates when identical files show up elsewhere later.
  pruneLibrarySnapshot(path.resolve(scanPath))
  // The removed folder must not keep serving cached entries.
  invalidateScanCache(path.resolve(scanPath))
  purgeScanSnapshot(path.resolve(scanPath))
  syncDuplicatePaths(data.scanPaths)
  syncLibraryWatchers(data.scanPaths)
  res.json({ success: true, data: data.scanPaths })
})

// --- Scan path prefix remap ---
// Renaming a root folder, moving the library to another drive, or restoring a
// machine onto a new disk changes every absolute path — and because video ids
// hash the full path, a plain rescan re-ids the whole library: tags, ratings,
// progress, faces, collections and watch history all detach, and the orphan
// cleanup (which also scrubs the daily backups) would then destroy them for
// good. This endpoint remaps the old prefix to the new one BEFORE any rescan:
// every snapshot row under the old prefix whose file exists at the new
// location migrates its id with the same machinery a batch move uses, so
// nothing detaches at all. Video files themselves are not touched — only ids,
// the snapshot, the configured scan paths and the per-id disk caches move.
interface ScanPathRemapJob {
  state: 'planning' | 'migrating' | 'done' | 'failed'
  total: number
  migratedCount: number
  current: string | null
  unmatched: Array<{ path: string; name: string }>
  error: string | null
  finishedAt: number | null
}
const scanPathRemapJobs = new Map<string, ScanPathRemapJob>()
const SCAN_PATH_REMAP_JOB_TTL_MS = 5 * 60 * 1000
function pruneScanPathRemapJobs(): void {
  const now = Date.now()
  for (const [id, job] of scanPathRemapJobs) {
    if (job.finishedAt !== null && now - job.finishedAt > SCAN_PATH_REMAP_JOB_TTL_MS) scanPathRemapJobs.delete(id)
  }
}

app.post('/api/scan-paths/remap', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { oldPrefix, newPrefix } = req.body ?? {}
  if (typeof oldPrefix !== 'string' || !oldPrefix.trim() || typeof newPrefix !== 'string' || !newPrefix.trim()) {
    res.status(400).json({ success: false, error: 'An oldPrefix and a newPrefix are required' })
    return
  }
  const resolvedOld = path.resolve(oldPrefix.trim())
  const resolvedNew = path.resolve(newPrefix.trim())
  // Byte equality only: a case-only rename (Media → media) changes every id
  // just like a drive change does — the ids hash the path string verbatim —
  // so the lowercase comparison scanPathKey uses elsewhere must not reject it.
  if (resolvedOld === resolvedNew) {
    res.status(400).json({ success: false, error: 'The new path must differ from the old one' })
    return
  }
  if (!fs.existsSync(resolvedNew) || !fs.statSync(resolvedNew).isDirectory()) {
    res.status(400).json({ success: false, error: 'The new path does not exist' })
    return
  }
  pruneScanPathRemapJobs()
  if ([...scanPathRemapJobs.values()].some(job => job.finishedAt === null)) {
    res.status(409).json({ success: false, error: 'A remap is already running — poll its progress first' })
    return
  }
  // Planning is pure string work over the in-memory snapshot: every row under
  // the old prefix (case-insensitive on Windows) is a candidate. Whether the
  // file actually exists at the new location is checked in the job — thousands
  // of stats must not run on the request thread.
  const oldKey = scanPathKey(resolvedOld)
  const prefixKey = oldKey.endsWith(path.sep) ? oldKey : oldKey + path.sep
  const snapshot = loadLibrarySnapshot()
  const candidates: Array<{ oldId: string; name: string; rel: string }> = []
  for (const [id, entry] of Object.entries(snapshot)) {
    const entryKey = scanPathKey(entry.path)
    // scanPathKey resolves+lowercases; the entry path is already resolved, so
    // the lowercase form matches the prefix key while the slice below stays on
    // the original strings. Strictly-under-the-prefix only: a row exactly at
    // the prefix path itself cannot exist (the prefix is a directory).
    if (!entryKey.startsWith(prefixKey)) continue
    candidates.push({ oldId: id, name: entry.name, rel: entry.path.slice(resolvedOld.length) })
  }
  if (candidates.length === 0) {
    res.status(404).json({ success: false, error: 'No library entries are recorded under that path' })
    return
  }
  const jobId = `remap-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const job: ScanPathRemapJob = {
    state: 'planning', total: candidates.length, migratedCount: 0, current: null,
    unmatched: [], error: null, finishedAt: null,
  }
  scanPathRemapJobs.set(jobId, job)
  pumpScanPathRemap(job, resolvedOld, resolvedNew, candidates)
  res.status(202).json({ success: true, data: { started: true, jobId, total: candidates.length } })
})

function pumpScanPathRemap(
  job: ScanPathRemapJob,
  resolvedOld: string,
  resolvedNew: string,
  candidates: Array<{ oldId: string; name: string; rel: string }>,
): void {
  void (async () => {
    const data = loadData()
    try {
      // Which files actually made it to the new location? Anything missing
      // stays untouched and is reported, never guessed at.
      const matched: Array<{ oldId: string; newPath: string; name: string }> = []
      for (const candidate of candidates) {
        job.current = candidate.name
        const newPath = resolvedNew + candidate.rel
        if (fs.existsSync(newPath)) {
          matched.push({ oldId: candidate.oldId, newPath, name: candidate.name })
        } else {
          job.unmatched.push({ path: resolvedOld + candidate.rel, name: candidate.name })
        }
      }
      // Plain ids go to the lexicographically first path, matching how a
      // scanner resolves hash collisions; anything already claimed takes the
      // fingerprint-derived id, exactly like disambiguateIds.
      matched.sort((a, b) => (a.newPath < b.newPath ? -1 : a.newPath > b.newPath ? 1 : 0))
      const snapshot = loadLibrarySnapshot()
      const remappedOldIds = new Set(matched.map(entry => entry.oldId))
      const claimedIds = new Set(Object.keys(snapshot).filter(id => !remappedOldIds.has(id)))
      const idFor = (newPath: string): string => {
        const plain = generateVideoId(newPath)
        if (!claimedIds.has(plain)) {
          claimedIds.add(plain)
          return plain
        }
        const derived = plain + pathFingerprint(newPath)
        claimedIds.add(derived)
        return derived
      }
      // The old scan path values must be captured before the swap: the per-path
      // scan snapshot rows (videos + state) are keyed by exactly those strings.
      const oldKey = scanPathKey(resolvedOld)
      const oldPrefixKey = oldKey.endsWith(path.sep) ? oldKey : oldKey + path.sep
      const oldScanPathRows = data.scanPaths.filter(scanPath => {
        const key = scanPathKey(scanPath)
        return key === oldKey || key.startsWith(oldPrefixKey)
      })
      job.state = 'migrating'
      withDbTransaction(() => {
        for (const entry of matched) {
          job.current = entry.name
          const newId = idFor(entry.newPath)
          migrateVideoData(data, entry.oldId, newId)
          delete snapshot[entry.oldId]
          snapshot[newId] = {
            path: entry.newPath,
            name: entry.name,
            size: fs.statSync(entry.newPath).size,
          }
          job.migratedCount++
        }
        // Scan path rows under the old prefix move with the tree, so the next
        // scan walks the new location and finds files whose ids already match.
        data.scanPaths = data.scanPaths.map(scanPath => {
          const key = scanPathKey(scanPath)
          if (key !== oldKey && !key.startsWith(oldPrefixKey)) return scanPath
          return resolvedNew + scanPath.slice(resolvedOld.length)
        })
        persistSetting('scanPaths')
        for (const oldRow of oldScanPathRows) purgeScanSnapshot(oldRow)
        saveLibrarySnapshot(snapshot)
      })
      syncDuplicatePaths(data.scanPaths)
      syncLibraryWatchers(data.scanPaths)
      // The old subtree must not keep serving cached entries.
      invalidateScanCache(resolvedOld)
      job.state = 'done'
    } catch (err) {
      // The transaction rolled back; reload so a later persist cannot write the
      // half-migrated in-memory shape back. Cache dirs already renamed under
      // new ids regenerate on demand — they are caches, not records.
      reloadData()
      job.state = 'failed'
      job.error = err instanceof Error ? err.message : 'Scan path remap failed'
    } finally {
      job.current = null
      job.finishedAt = Date.now()
    }
  })()
}

app.get('/api/scan-paths/remap/progress', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Scan path changes are only available to local clients' })
    return
  }
  pruneScanPathRemapJobs()
  const jobId = typeof req.query.jobId === 'string' ? req.query.jobId : ''
  const job = scanPathRemapJobs.get(jobId)
  if (!job) {
    res.status(404).json({ success: false, error: 'Unknown remap job id — it never started or its result expired' })
    return
  }
  res.json({ success: true, data: {
    state: job.state,
    total: job.total,
    migratedCount: job.migratedCount,
    current: job.current,
    unmatched: job.unmatched,
    error: job.error,
  } })
})

// Explicit refresh: re-syncs the folder watchers against the current scan
// paths and answers live (uncached) path health. The routes above change scan
// paths and sync inline, an app-data import / backup restore syncs after the
// swap; this endpoint covers everything else — including a manual "the
// library looks stale" click — without the read endpoints having to carry the
// side effects (and the synchronous stat/readdir cost) themselves.
app.post('/api/library/refresh', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Library refresh is only available to local clients' })
    return
  }
  const data = loadData()
  syncLibraryWatchers(data.scanPaths)
  // Live (uncached) freshness, but off the event loop: a dead network share
  // must not freeze this request — or anything else — on its SMB timeout.
  const health = await scanPathsHealthAsync(data.scanPaths)
  res.json({ success: true, data: { scanPaths: data.scanPaths, health: { complete: isScanComplete(health), paths: health } } })
})
// --- Batch file management (delete to recycle bin, move between folders) ---

// Shared validation for the file-mutating batch endpoints: every id must
// resolve to a real file inside the loaded folders.
export function resolveVideosForFileOps(res: express.Response, videoIds: unknown): VideoInfo[] | null {
  const validId = (id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id)
  if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > 5000 || !videoIds.every(validId)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return null
  }
  const data = loadData(true)
  const videos: VideoInfo[] = []
  for (const videoId of new Set<string>(videoIds as string[])) {
    const video = findVideo(data, videoId)
    const root = video && data.scanPaths
      .map(scanPath => path.resolve(scanPath))
      .find(scanPath => isInsideVideoRoot(path.resolve(video.path), scanPath))
    if (!video || !root || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: `Video ${videoId} is missing or outside loaded folders` })
      return null
    }
    videos.push(video)
  }
  return videos
}



// Remove every trace of deleted videos: metadata, tags, watch history, face
// records and caches, and the library snapshot entry so a future same-size
// file never adopts the deleted video's identity.
// --- Orphaned data: records and caches whose video no longer exists on disk ---

function listOnDiskVideoIds(): Set<string> {
  const onDisk = new Set<string>()
  const data = loadData(true)
  for (const scanPath of data.scanPaths) {
    if (fs.existsSync(scanPath)) {
      for (const entry of scanDirectoryRaw(scanPath)) onDisk.add(entry.id)
    }
  }
  return onDisk
}

function listOrphanEntries(): Array<{ id: string; name: string; path: string | null; size: number | null; kinds: string[] }> {
  const onDisk = listOnDiskVideoIds()
  const data = loadData()
  // Trash records are intentional: their files live in the recycle bin.
  const recycled = new Set(getRecentlyDeleted().map(entry => entry.videoId))
  const labels = readLibrarySnapshotRows()
  const kindsOf = new Map<string, Set<string>>()
  const add = (id: string, kind: string) => {
    if (onDisk.has(id) || recycled.has(id)) return
    const kinds = kindsOf.get(id)
    if (kinds) kinds.add(kind)
    else kindsOf.set(id, new Set([kind]))
  }
  for (const id of Object.keys(data.videoMeta)) add(id, 'meta')
  for (const id of Object.keys(data.videoTags)) add(id, 'tags')
  // Watch rows are keyed per profile — one video may appear once per member,
  // so parse the composite key instead of treating it as a video id.
  for (const key of Object.keys(data.watchState)) {
    const parsed = parseWatchKey(key)
    if (parsed) add(parsed.videoId, 'watch')
  }
  for (const key of Object.keys(data.profileVideoMeta)) {
    const parsed = parseWatchKey(key)
    if (parsed) add(parsed.videoId, 'meta')
  }
  for (const id of Object.keys(data.faceProcessed)) add(id, 'faces')
  for (const face of Object.values(data.faces)) if (face) add(face.videoId, 'faces')
  try {
    for (const file of fs.readdirSync(THUMB_DIR)) {
      const id = file.replace(/\.cover\.jpg$/, '').replace(/\.jpg$/, '')
      if (id !== file) add(id, file.endsWith('.cover.jpg') ? 'cover' : 'thumbnail')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const file of fs.readdirSync(REMUX_DIR)) {
      if (file.endsWith('.mp4')) add(file.replace(/\.mp4$/, ''), 'remux')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const dir of fs.readdirSync(SHOTS_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'shots')
    }
  } catch { /* no cache dir yet */ }
  try {
    for (const dir of fs.readdirSync(METADATA_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'poster')
    }
  } catch { /* no poster cache yet */ }
  try {
    for (const dir of fs.readdirSync(HLS_DIR, { withFileTypes: true })) {
      if (dir.isDirectory()) add(dir.name, 'hls')
    }
  } catch { /* no cache dir yet */ }
  return [...kindsOf.entries()]
    .map(([id, kinds]) => ({
      id,
      name: labels[id]?.name ?? id,
      path: labels[id]?.path ?? null,
      size: labels[id]?.size ?? null,
      kinds: [...kinds].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

// Single-video lookup by id. The grid fetches paginated windows, so a direct
// link (refresh, bookmark, history entry) can point at a video outside the
// loaded window — the player resolves its own record through this instead of
// scanning every page client-side.
app.get('/api/videos/:videoId', (req, res) => {
  const entry = lookupVideoRaw(req.params.videoId)
  if (!entry) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const video = projectRawVideo(entry, loadData(), resolveProfileId(req))
  stampDecodeFailuresForPage([video])
  res.json({ success: true, data: video })
})

// Batch file operations accept an optional Idempotency-Key. Without one, a
// retried delete/move is indistinguishable from a real failure ("file still
// exists", "a file with this name is already there"), which is exactly the
// report the user sees after a flaky network replay. With one, the first
// successful answer is stored briefly and handed back verbatim.
const IDEMPOTENT_BATCH_TTL_MS = 10 * 60 * 1000
const idempotentBatchResults = new Map<string, { at: number; status: number; body: unknown }>()

function idempotencyKeyOf(req: express.Request): string | null {
  const key = req.get('Idempotency-Key')
  return key && /^[A-Za-z0-9_-]{1,80}$/.test(key) ? key : null
}

function replayIdempotentBatch(req: express.Request, res: express.Response): boolean {
  const key = idempotencyKeyOf(req)
  if (!key) return false
  const record = idempotentBatchResults.get(key)
  if (!record) return false
  if (Date.now() - record.at > IDEMPOTENT_BATCH_TTL_MS) {
    idempotentBatchResults.delete(key)
    return false
  }
  res.status(record.status).json(record.body)
  return true
}

function rememberIdempotentBatch(req: express.Request, status: number, body: unknown): void {
  const key = idempotencyKeyOf(req)
  if (!key || status >= 400) return
  const now = Date.now()
  for (const [existing, record] of idempotentBatchResults) {
    if (now - record.at > IDEMPOTENT_BATCH_TTL_MS) idempotentBatchResults.delete(existing)
  }
  idempotentBatchResults.set(key, { at: now, status, body })
}

app.post('/api/videos/batch-delete', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Deleting videos is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  if (replayIdempotentBatch(req, res)) return
  const body = req.body ?? {}
  const videos = resolveVideosForFileOps(res, body.videoIds)
  if (!videos) return
  const permanent = body.permanent === true
  // Recycle-bin quota precheck: a bin over its capacity makes Windows pop its
  // own "permanently delete?" dialog — up to two minutes of nothing on the
  // server, and a Yes answer really deletes the file while the caller would
  // still record it as restorable. Refuse up front (per drive, in batch order)
  // so the client can ask for an explicit confirmation instead; volumes whose
  // capacity Windows does not expose are skipped (the post-delete verification
  // still catches the outcome).
  if (!permanent) {
    const overflows = await findRecycleBinQuotaOverflows(videos)
    if (overflows.length > 0) {
      res.status(409).json({
        success: false,
        error: `The recycle bin on ${overflows[0].drive} cannot hold this deletion (${overflows.length} file(s) exceed the remaining capacity). Confirm a permanent delete instead.`,
        code: 'recycle-bin-full',
        data: { needsPermanent: true, over: overflows },
      })
      return
    }
  }
  if (permanent) {
    // Explicitly confirmed: gone means gone. No trash record is created for a
    // file that no longer exists anywhere, and no recycle journal either —
    // the startup recovery's compensation path assumes recycled (restorable)
    // files and would fabricate records for these.
    const data = loadData()
    const deleted: string[] = []
    const kept: Array<{ id: string; error: string }> = []
    const snapshot = loadLibrarySnapshot()
    let snapshotChanged = false
    try {
      withDbTransaction(() => {
        for (const video of videos) {
          try {
            fs.rmSync(path.resolve(video.path), { force: true })
          } catch (err) {
            kept.push({ id: video.id, error: err instanceof Error ? err.message : 'could not delete the file' })
            continue
          }
          deleted.push(video.id)
          purgeVideoData(data, video.id)
          if (snapshot[video.id]) { delete snapshot[video.id]; snapshotChanged = true }
        }
        if (snapshotChanged) saveLibrarySnapshot(snapshot)
      })
    } catch (err) {
      reloadData()
      res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Permanent delete failed' })
      return
    }
    invalidateScanCache()
    const responseBody = { success: true, data: { deleted, kept, permanent: true } }
    rememberIdempotentBatch(req, 200, responseBody)
    res.json(responseBody)
    return
  }
  // Journal the intent before the first file moves: files-first leaves one
  // dangerous window (recycled, database not committed) and the startup
  // recovery in routes/batch-ops.ts finishes exactly that state.
  const batchId = journalBatchDelete(videos.map(video => ({
    videoId: video.id, path: path.resolve(video.path), name: video.name, size: video.size,
  })))
  try {
    await deleteToRecycleBin(videos.map(video => path.resolve(video.path)))
  } catch (err) {
    clearBatchDelete(batchId) // nothing was recycled
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Recycle bin deletion failed' })
    return
  }
  // Presence proof: only files a $I/$R pair puts IN the bin get a restorable
  // record. A Windows "permanently delete?" Yes answer (bin full) or a bin
  // auto-eviction really deletes the file — the old code still claimed those
  // were recoverable, and every later restore attempt failed for good.
  let verified: boolean[]
  try {
    verified = await verifyInRecycleBinBatch(videos.map(video => ({ name: video.name, size: video.size, path: video.path })))
  } catch {
    // Verification unavailable: fail closed. The file is gone either way; the
    // difference is only whether a record claims recoverability it cannot
    // prove, so nothing is stashed and nothing pretends.
    verified = videos.map(() => false)
  }
  const data = loadData()
  const deleted: string[] = []
  const permanentDeleted: Array<{ id: string; name: string }> = []
  const kept: Array<{ id: string; error: string }> = []
  const snapshot = loadLibrarySnapshot()
  let snapshotChanged = false
  // One transaction for the whole batch: the per-video purge writes land as
  // savepoints, so a failure part-way rolls every video back instead of
  // leaving the database half-purged.
  try {
    withDbTransaction(() => {
      for (const [index, video] of videos.entries()) {
        if (fs.existsSync(video.path)) {
          kept.push({ id: video.id, error: 'file still exists (locked or cancelled)' })
          continue
        }
        if (!verified[index]) {
          // Genuinely gone, provably not in the bin: purge the records with it
          // and report it as permanent so the client can say so.
          deleted.push(video.id)
          permanentDeleted.push({ id: video.id, name: video.name })
          purgeVideoData(data, video.id)
          if (snapshot[video.id]) { delete snapshot[video.id]; snapshotChanged = true }
          continue
        }
        deleted.push(video.id)
        stashDeletedVideo(data, video)
        purgeVideoData(data, video.id)
        if (snapshot[video.id]) { delete snapshot[video.id]; snapshotChanged = true }
      }
      if (snapshotChanged) {
        saveLibrarySnapshot(snapshot)
      }
    })
  } catch (err) {
    // The transaction rolled back, so the database still knows every video —
    // but the in-memory state does not: stash/purge already ran inside the
    // transaction and only the database was undone. Reload before answering,
    // otherwise a later persistAllData (backup import, seed) writes this
    // half-purged state back and the loss becomes permanent.
    reloadData()
    // The files are already in the recycle bin. Put them back so both sides
    // agree the deletion did not happen; whatever cannot be restored stays
    // journaled for the startup recovery, which finishes the database side for
    // exactly those files.
    const restored = await Promise.all(videos.map(video =>
      restoreFromRecycleBin(video.name, video.size, path.resolve(video.path)).catch(() => false)))
    if (restored.every(ok => ok)) clearBatchDelete(batchId)
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'Batch delete failed' })
    return
  }
  clearBatchDelete(batchId)
  invalidateScanCache()
  const responseBody = { success: true, data: { deleted, kept, permanentDeleted } }
  rememberIdempotentBatch(req, 200, responseBody)
  res.json(responseBody)
})

// Groups the batch per volume and refuses the deletions a recycle bin cannot
// hold. Volumes without a readable capacity (or a failed quota probe) pass —
// the post-delete verification is the safety net for those.
async function findRecycleBinQuotaOverflows(videos: VideoInfo[]): Promise<Array<{ id: string; name: string; drive: string }>> {
  let quotas: RecycleBinQuota[]
  try {
    quotas = await getRecycleBinQuotas()
  } catch {
    return []
  }
  const remaining = new Map<string, number>()
  for (const quota of quotas) {
    if (quota.maxBytes === null) continue
    remaining.set(quota.drive.toLowerCase(), Math.max(0, quota.maxBytes - quota.usedBytes))
  }
  if (remaining.size === 0) return []
  const overflows: Array<{ id: string; name: string; drive: string }> = []
  const spent = new Map<string, number>()
  for (const video of videos) {
    const drive = path.parse(path.resolve(video.path)).root.toLowerCase()
    const free = remaining.get(drive)
    if (free === undefined) continue
    const usedSoFar = spent.get(drive) ?? 0
    if (video.size + usedSoFar > free) {
      overflows.push({ id: video.id, name: video.name, drive })
      continue
    }
    spent.set(drive, usedSoFar + video.size)
  }
  return overflows
}

// --- Batch move as a background job ---
// A cross-drive move of a multi-GB video is copy + byte-verify + unlink.
// Running that inside the request handler held the HTTP request open for the
// whole copy and stalled the client for minutes; the fs helpers are async now,
// but a batch of files still serializes into one long request. The route
// validates and journals up front, answers 202 with the batch id, and a
// background pump performs the file moves and the id migration exactly as the
// old inline path did; the client polls the progress endpoint for the outcome.
interface BatchMoveJob {
  batchId: string
  videos: Array<{ id: string; path: string; name: string; size: number }>
  target: string
  state: 'moving' | 'migrating' | 'done' | 'failed'
  total: number
  movedCount: number
  current: string | null
  moved: Array<{ oldId: string; newId: string; name: string; path: string }>
  failed: Array<{ id: string; error: string }>
  error: string | null
  finishedAt: number | null
}
const batchMoveJobs = new Map<string, BatchMoveJob>()
// Late pollers still deserve the final verdict, but finished jobs must not
// accumulate forever; each start or poll sweeps the expired ones.
const BATCH_MOVE_JOB_TTL_MS = 5 * 60 * 1000
function pruneBatchMoveJobs(): void {
  const now = Date.now()
  for (const [id, job] of batchMoveJobs) {
    if (job.finishedAt !== null && now - job.finishedAt > BATCH_MOVE_JOB_TTL_MS) batchMoveJobs.delete(id)
  }
}

function pumpBatchMove(job: BatchMoveJob): void {
  void (async () => {
    const data = loadData()
    const movedFiles: Array<{ oldId: string; from: string; path: string; name: string }> = []
    try {
      for (const video of job.videos) {
        job.current = video.name
        const source = path.resolve(video.path)
        const destination = path.join(job.target, video.name)
        try {
          if (source === destination) throw new Error('already in the target folder')
          if (fs.existsSync(destination)) throw new Error('a file with the same name exists in the target folder')
          await moveVideoFile(source, destination)
        } catch (err) {
          job.failed.push({ id: video.id, error: err instanceof Error ? err.message : 'move failed' })
          continue
        }
        movedFiles.push({ oldId: video.id, from: source, path: destination, name: video.name })
        job.movedCount = movedFiles.length
      }
      job.current = null
      job.state = 'migrating'
      const snapshot = loadLibrarySnapshot()
      let snapshotChanged = false
      // One transaction migrating exactly the files that moved: a failure
      // part-way rolls every id back instead of leaving half of them migrated.
      try {
        withDbTransaction(() => {
          for (const movedFile of movedFiles) {
            const newId = generateVideoId(movedFile.path)
            migrateVideoData(data, movedFile.oldId, newId)
            if (snapshot[movedFile.oldId]) {
              delete snapshot[movedFile.oldId]
              snapshot[newId] = { path: movedFile.path, name: movedFile.name, size: fs.statSync(movedFile.path).size }
              snapshotChanged = true
            }
            job.moved.push({ oldId: movedFile.oldId, newId, name: movedFile.name, path: movedFile.path })
          }
          if (snapshotChanged) {
            saveLibrarySnapshot(snapshot)
          }
        })
      } catch (err) {
        // The transaction rolled back to the old ids, but the in-memory state
        // was already migrated inside it — reload so a later persist cannot
        // write the migrated shape back under the old database ids.
        reloadData()
        // Move the files back so both sides agree the move did not happen.
        // Whatever cannot move back stays journaled for the startup recovery,
        // which re-runs the migration for exactly those files.
        let allRestored = true
        for (const movedFile of movedFiles) {
          try {
            await moveVideoFile(movedFile.path, movedFile.from)
          } catch {
            allRestored = false
          }
        }
        if (allRestored) clearBatchMove(job.batchId)
        job.state = 'failed'
        job.error = err instanceof Error ? err.message : 'Batch move failed'
        return
      }
      clearBatchMove(job.batchId)
      invalidateScanCache()
      job.state = 'done'
    } catch (err) {
      job.state = 'failed'
      job.error = err instanceof Error ? err.message : 'Batch move failed'
    } finally {
      job.current = null
      job.finishedAt = Date.now()
    }
  })()
}

app.post('/api/videos/batch-move', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Moving videos is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  if (replayIdempotentBatch(req, res)) return
  const body = req.body ?? {}
  const videos = resolveVideosForFileOps(res, body.videoIds)
  if (!videos) return
  const { targetPath } = body
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    res.status(400).json({ success: false, error: 'A targetPath is required' })
    return
  }
  const target = path.resolve(targetPath.trim())
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    res.status(400).json({ success: false, error: 'Target folder does not exist' })
    return
  }
  const data = loadData()
  if (!data.scanPaths.some(scanPath => isInsideVideoRoot(target, path.resolve(scanPath)) || path.resolve(scanPath) === target)) {
    res.status(400).json({ success: false, error: 'Target folder is not inside the loaded folders' })
    return
  }
  pruneBatchMoveJobs()
  // Journal the intent before the first file moves, then move the files
  // OUTSIDE the database transaction: a cross-drive copy of a multi-GB file
  // must not hold the write lock for minutes, and the journal covers the
  // crash window (see routes/batch-ops.ts). Per-file failures land in
  // `failed` exactly as before.
  const batchId = journalBatchMove(videos.map(video => ({
    videoId: video.id, from: path.resolve(video.path), to: path.join(target, video.name),
    name: video.name, size: video.size,
  })))
  const job: BatchMoveJob = {
    batchId,
    videos: videos.map(video => ({ id: video.id, path: video.path, name: video.name, size: video.size })),
    target,
    state: 'moving',
    total: videos.length,
    movedCount: 0,
    current: null,
    moved: [],
    failed: [],
    error: null,
    finishedAt: null,
  }
  batchMoveJobs.set(batchId, job)
  pumpBatchMove(job)
  const response = { success: true, data: { started: true, batchId } }
  rememberIdempotentBatch(req, 202, response)
  res.status(202).json(response)
})

app.get('/api/videos/batch-move/progress', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Batch move progress is only available to local clients' })
    return
  }
  pruneBatchMoveJobs()
  const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : ''
  const job = batchMoveJobs.get(batchId)
  if (!job) {
    res.status(404).json({ success: false, error: 'Unknown batch id — the job never started or its result expired' })
    return
  }
  res.json({ success: true, data: {
    state: job.state,
    total: job.total,
    movedCount: job.movedCount,
    current: job.current,
    // The migrated id list is only meaningful once the transaction committed;
    // on failure the files were moved back, so the list is empty again.
    moved: job.state === 'done' ? job.moved : [],
    failed: job.failed,
    error: job.error,
  } })
})
// --- Orphaned data report + cleanup ---

app.get('/api/library/orphans', (_req, res) => {
  // Cached verdict, refreshed off the event loop: the orphan report used to
  // pay a live statSync per root, freezing on a dead network share.
  const scanHealth = scanPathsHealthCached(loadData().scanPaths)
  // Every readable client may list orphans, so the entries carry no absolute
  // filesystem paths — those stay behind the host-only preview, which is the
  // step that leads to a destructive action.
  const entries = listOrphanEntries().map(({ path: _path, ...entry }) => entry)
  res.json({
    success: true,
    data: {
      entries,
      scanHealth: { complete: isScanComplete(scanHealth), paths: scanHealth },
    },
  })
})

// Per-folder reachability for the settings page: which loaded folders are
// currently online, offline (not present) or failed (present but unreadable).
app.get('/api/library/scan-health', (_req, res) => {
  const scanHealth = scanPathsHealthCached(loadData().scanPaths)
  res.json({ success: true, data: { complete: isScanComplete(scanHealth), paths: scanHealth } })
})

// Cleanup cannot be undone and it also scrubs the daily backups, so a bare
// "ids" write was too much power for one request: the preview reports exactly
// which ids are really orphaned right now (a live id is never a target) and
// returns the token the write requires. If a file reappears between preview
// and confirm, the scope changes and the stale token is refused.
const ORPHAN_CLEANUP_SCOPE = 'orphan-cleanup'

function normalizeCleanupIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  if (value.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]{1,16}$/.test(id))) return null
  return value as string[]
}

function cleanupScope(ids: string[]): { ids: string[]; targets: string[] } {
  const onDisk = listOnDiskVideoIds()
  return {
    ids: [...ids].sort(),
    targets: ids.filter(id => !onDisk.has(id)).sort(),
  }
}

// Both the preview and the destructive write must refuse an incomplete scan.
// A subfolder the walk could not enumerate is invisible to listOnDiskVideoIds,
// so its videos pose as orphans; isScanComplete checks the nested unreadable
// dirs as well as the root status. Returns true after sending a 409.
function refuseIncompleteScan(res: express.Response): boolean {
  // Cached verdict (refreshed off the event loop): gating destructive actions
  // on the last known health fails closed the same way without blocking on a
  // dead share's connect timeout.
  const health = scanPathsHealthCached(loadData().scanPaths)
  if (isScanComplete(health)) return false
  const listing = health
    .filter(entry => entry.status !== 'online' || entry.unreadableDirs > 0)
    .map(entry => entry.status !== 'online'
      ? `${entry.path} (${entry.status})`
      : `${entry.path} (${entry.unreadableDirs} unreadable subfolder${entry.unreadableDirs === 1 ? '' : 's'})`)
    .join(', ')
  res.status(409).json({
    success: false,
    error: `Scan is incomplete — not fully readable right now: ${listing}. Their videos would be misreported as orphans. Reconnect the folders (or remove them from the library) before cleaning.`,
  })
  return true
}

app.post('/api/library/orphans/cleanup/preview', (req, res) => {
  // Cleanup erases organization data and scrubs it from the daily backups —
  // the same destructive class as trash purge, so the same host-only rule
  // applies (a same-origin LAN client or a no-Origin script must not reach it
  // even with no access password set).
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cleanup is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const ids = normalizeCleanupIds((req.body ?? {}).ids)
  if (!ids) {
    res.status(400).json({ success: false, error: 'A non-empty ids array of valid video ids is required' })
    return
  }
  if (refuseIncompleteScan(res)) return
  const scope = cleanupScope(ids)
  const entries = listOrphanEntries().filter(entry => scope.targets.includes(entry.id))
  res.json({
    success: true,
    data: {
      targets: scope.targets.length,
      live: scope.ids.length - scope.targets.length,
      entries,
      previewToken: previewToken(ORPHAN_CLEANUP_SCOPE, scope),
    },
  })
})

app.post('/api/library/orphans/cleanup', (req, res) => {
  // Host-only, same as the preview (see above) and the trash purge: this
  // scrubs the backups, so no recovery path remains.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cleanup is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const ids = normalizeCleanupIds((req.body ?? {}).ids)
  if (!ids) {
    res.status(400).json({ success: false, error: 'A non-empty ids array of valid video ids is required' })
    return
  }
  // Offline roots AND unreadable subfolders both make the on-disk listing
  // partial. Cleanup in that state would erase real organization data (and
  // scrub it from the backups); the shared gate uses isScanComplete for both.
  if (refuseIncompleteScan(res)) return
  const scope = cleanupScope(ids)
  if (!verifyPreviewToken(ORPHAN_CLEANUP_SCOPE, scope, (req.body ?? {}).previewToken)) {
    res.status(409).json({
      success: false,
      error: `Cleanup removes ${scope.targets.length} orphaned record(s) and scrubs them from the backups; it cannot be undone. Fetch /api/library/orphans/cleanup/preview and confirm with its previewToken.`,
    })
    return
  }
  const data = loadData(true)
  const onDisk = listOnDiskVideoIds()
  const cleaned: string[] = []
  // One transaction for the whole batch: a failure part-way rolls back every
  // purge so the database is never left half-cleaned.
  try {
    withDbTransaction(() => {
      for (const id of ids) {
        if (onDisk.has(id)) continue // a live video is never a cleanup target
        purgeVideoData(data, id)
        deleteSnapshotRow(id)
        cleaned.push(id)
      }
    })
  } catch (err) {
    // purgeVideoData already mutated the in-memory state before the rollback;
    // reload so a later persist cannot resurrect the half-purged state. Report
    // the attempted ids instead of leaving the caller in a half-done state.
    reloadData()
    res.status(500).json({
      success: false,
      error: `Cleanup failed and was rolled back (${cleaned.length} record(s) attempted): ${err instanceof Error ? err.message : String(err)}`,
      data: { cleaned, committed: false },
    })
    return
  }
  // Serialized in the background so a large backup history never stalls video
  // streaming; the count is how many backup files were queued for scrubbing.
  const backupsScrubbed = cleaned.length > 0 ? queueBackupScrub(cleaned) : 0
  if (cleaned.length > 0) noteLibraryStructureChanged()
  res.json({ success: true, data: { cleaned: cleaned.length, backupsScrubbed, scrubQueued: true } })
})
// --- Library snapshot: tracks the last scan so moves and renames can be detected ---

export interface LibrarySnapshotEntry {
  path: string
  name: string
  size: number
}

type LibrarySnapshot = Record<string, LibrarySnapshotEntry>

// --- Interrupted batch operations ---
// See routes/batch-ops.ts for the three-layer design. Files-first leaves one
// interrupted shape per operation (files mutated, database not committed);
// ids are path-derived, so finishing the database side is deterministic. A
// committed purge/migration leaves no old-id records behind — re-running one
// would downgrade the trash record the commit kept — so only videos whose
// records are still documented are completed. Testing videoMeta alone was not
// enough: a journal whose videos only carried tags, watch progress, faces or
// collection membership looked "already purged", the entry was cleared and
// those rows became permanent orphans.
function hasResidualVideoData(data: AppData, videoId: string): boolean {
  return data.videoMeta[videoId] !== undefined
    || data.videoTags[videoId] !== undefined
    || hasProfileRowsForVideo(data, videoId)
    || data.faceProcessed[videoId] !== undefined
    || Object.keys(data.faceSuppressed ?? {}).some(id => data.faceSuppressed[id]?.videoId === videoId)
    || Object.values(data.faces).some(face => face?.videoId === videoId)
    || (data.collections ?? []).some(collection => collection.items.some(item => item.videoId === videoId))
}

export function completeInterruptedBatchOps(): void {
  for (const deleteJournal of readBatchDeleteJournals()) {
    if (!deleteJournal?.items?.length) {
      if (deleteJournal?.batchId) clearBatchDelete(deleteJournal.batchId)
      continue
    }
    const missing = deleteJournal.items.filter(item => !fs.existsSync(item.path))
    if (missing.length > 0) {
      const snapshot = loadLibrarySnapshot()
      let snapshotChanged = false
      const data = loadData()
      try {
        withDbTransaction(() => {
          for (const item of missing) {
            if (!hasResidualVideoData(data, item.videoId) && !snapshot[item.videoId]) continue
            stashDeletedVideo(data, { id: item.videoId, path: item.path, name: item.name, size: item.size } as VideoInfo)
            purgeVideoData(data, item.videoId)
            if (snapshot[item.videoId]) { delete snapshot[item.videoId]; snapshotChanged = true }
          }
          if (snapshotChanged) saveLibrarySnapshot(snapshot)
        })
      } catch (err) {
        // Keep the journal so the next start retries, and put memory back in
        // line with the rolled-back database before anything else reads it.
        reloadData()
        console.error('[batch-ops] interrupted batch delete recovery failed:', err instanceof Error ? err.message : err)
        continue
      }
      console.log(`[batch-ops] finished the interrupted batch delete: ${missing.length} video(s)`)
    }
    clearBatchDelete(deleteJournal.batchId)
  }
  for (const moveJournal of readBatchMoveJournals()) {
    if (!moveJournal?.items?.length) {
      if (moveJournal?.batchId) clearBatchMove(moveJournal.batchId)
      continue
    }
    const moved = moveJournal.items.filter(item => fs.existsSync(item.to) && !fs.existsSync(item.from))
    if (moved.length > 0) {
      const snapshot = loadLibrarySnapshot()
      let snapshotChanged = false
      const data = loadData()
      try {
        withDbTransaction(() => {
          for (const item of moved) {
            if (!hasResidualVideoData(data, item.videoId) && !snapshot[item.videoId]) continue
            const newId = generateVideoId(item.to)
            migrateVideoData(data, item.videoId, newId)
            if (snapshot[item.videoId]) {
              delete snapshot[item.videoId]
              snapshot[newId] = { path: item.to, name: item.name, size: fs.statSync(item.to).size }
              snapshotChanged = true
            }
          }
          if (snapshotChanged) saveLibrarySnapshot(snapshot)
        })
      } catch (err) {
        reloadData()
        console.error('[batch-ops] interrupted batch move recovery failed:', err instanceof Error ? err.message : err)
        continue
      }
      console.log(`[batch-ops] finished the interrupted batch move: ${moved.length} video(s)`)
    }
    clearBatchMove(moveJournal.batchId)
  }
}

function loadLibrarySnapshot(): LibrarySnapshot {
  return readLibrarySnapshotRows()
}

// Similarity of two already-normalized names. `cutoff` lets the caller stop
// early: pairs that provably score below it return a value < cutoff without
// finishing the DP (the exact number is never needed for a rejected pair).
// The default keeps the exact legacy score.
function nameSimilarity(a: string, b: string, cutoff = 0): number {
  if (a === b) return 1
  if (!a.length || !b.length) return 0
  const maxLen = Math.max(a.length, b.length)
  // The edit distance is at least the length difference, so a large enough
  // gap already proves similarity < cutoff — no DP needed.
  if (Math.abs(a.length - b.length) > (1 - cutoff) * maxLen) return cutoff - 1
  // Largest distance that can still reach the cutoff: similarity >= cutoff
  // requires dist <= (1 - cutoff) * maxLen.
  const allow = Math.floor((1 - cutoff) * maxLen)
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (curr[j] < rowMin) rowMin = curr[j]
    }
    // An optimal edit path passes through every row and its cost never
    // decreases, so a row whose minimum is already beyond `allow` cannot
    // finish at or below it.
    if (rowMin > allow) return cutoff - 1
    prev = curr
  }
  return 1 - prev[b.length] / maxLen
}

function migrateVideoData(data: AppData, oldId: string, newId: string) {
  const meta = data.videoMeta[oldId]
  if (meta) data.videoMeta[newId] = { ...(data.videoMeta[newId] || { ...defaultMeta }), ...meta }
  delete data.videoMeta[oldId]
  const oldTags = data.videoTags[oldId]
  if (oldTags) data.videoTags[newId] = [...new Set([...(data.videoTags[newId] || []), ...oldTags])]
  delete data.videoTags[oldId]
  // Every member's progress and rating/favorite overrides follow the video.
  for (const key of Object.keys(data.watchState)) {
    const parsed = parseWatchKey(key)
    if (parsed?.videoId !== oldId) continue
    data.watchState[watchKey(parsed.profileId, newId)] = data.watchState[key]
    delete data.watchState[key]
  }
  for (const key of Object.keys(data.profileVideoMeta)) {
    const parsed = parseWatchKey(key)
    if (parsed?.videoId !== oldId) continue
    data.profileVideoMeta[watchKey(parsed.profileId, newId)] = data.profileVideoMeta[key]
    delete data.profileVideoMeta[key]
  }
  if (data.faceProcessed[oldId]) data.faceProcessed[newId] = true
  delete data.faceProcessed[oldId]
  // Collection items keep their position; only the video identity moves.
  for (const collection of data.collections ?? []) {
    for (const item of collection.items) {
      if (item.videoId === oldId) item.videoId = newId
    }
  }
  for (const face of Object.values(data.faces)) {
    if (face.videoId === oldId) face.videoId = newId
  }
  // Thumbnail and screenshot caches are keyed by the path-derived id; move them
  // so covers keep working without regeneration.
  for (const suffix of ['.jpg', '.cover.jpg']) {
    const from = path.join(THUMB_DIR, `${oldId}${suffix}`)
    const to = path.join(THUMB_DIR, `${newId}${suffix}`)
    if (fs.existsSync(from) && !fs.existsSync(to)) {
      try { fs.renameSync(from, to) } catch { /* keep the cache under the old id */ }
    }
  }
  const fromDir = path.join(SHOTS_DIR, oldId)
  const toDir = path.join(SHOTS_DIR, newId)
  if (fs.existsSync(fromDir) && !fs.existsSync(toDir)) {
    try { fs.renameSync(fromDir, toDir) } catch { /* keep the cache under the old id */ }
  }
  const fromSubs = getSubtitleDir(oldId)
  const toSubs = getSubtitleDir(newId)
  if (fs.existsSync(fromSubs) && !fs.existsSync(toSubs)) {
    try { fs.renameSync(fromSubs, toSubs) } catch { /* keep the cache under the old id */ }
  }
  const fromRemux = getRemuxPath(oldId)
  const toRemux = getRemuxPath(newId)
  if (fs.existsSync(fromRemux) && !fs.existsSync(toRemux)) {
    try { fs.renameSync(fromRemux, toRemux) } catch { /* keep the cache under the old id */ }
  }
  // A live transcode writes into the directory that is about to move, so it is
  // abandoned rather than renamed; finished VOD caches just follow the id.
  hlsHook.abandon(oldId, 'The video moved — live transcoding restarts on the next play')
  const fromHlsDirs = getAllHlsDirs(oldId)
  for (const fromDir of fromHlsDirs) {
    // Pair by the tier suffix (`-p720`, `-a1`...) instead of list position:
    // alternate-audio tiers are discovered on disk and the two lists can differ
    // in length.
    const suffix = path.basename(fromDir).slice(oldId.length)
    const toDir = path.join(HLS_DIR, `${newId}${suffix}`)
    if (fs.existsSync(fromDir) && !fs.existsSync(toDir)) {
      try { fs.renameSync(fromDir, toDir) } catch { /* keep the cache under the old id */ }
    }
  }
  persistVideoMigration(oldId, newId)
}

// Match re-appeared files against vanished ones (moves and renames) and carry
// their labels, ratings, covers, watch state and face records over. Only unique,
// confident matches migrate: equal size is required and the file name must agree,
// because duplicate files of the same size exist legitimately.
// `offlinePaths` marks a scan that could not see whole folders (drive offline,
// directory unreadable): snapshot entries under those paths are excluded from
// pairing — the whole offline folder would pose as "disappeared" and a
// same-size newcomer could steal its identity — and are carried forward so
// detection still works once the folder returns. Readable folders keep full
// move detection while others are missing.
function reconcileLibrary(data: AppData, current: RawVideoEntry[], offlinePaths?: string[]): { migrations: VideoMigrationReport[]; rejections: MigrationRejectionReport[] } {
  const snapshot = loadLibrarySnapshot()
  const currentIds = new Set(current.map(v => v.id))
  // A partial scan is partial only under the paths it could not read: their
  // snapshot entries must not pair with newcomers (a same-size file elsewhere
  // could steal an identity that is merely unreadable right now), but the rest
  // of the library is as trustworthy as ever. Gating the whole pass on
  // `offlinePaths.length` let one locked subdirectory disable rename/move
  // detection for every folder until it became readable again.
  const offlinePrefixes = (offlinePaths ?? []).map(p => (p.endsWith(path.sep) ? p : p + path.sep))
  const isOffline = (filePath: string) => offlinePrefixes.some(prefix => filePath.startsWith(prefix))
  const disappeared = Object.keys(snapshot).filter(id => !currentIds.has(id) && !isOffline(snapshot[id].path))
  const added = current.filter(v => !snapshot[v.id] && !isOffline(v.path))
  const migrations: VideoMigrationReport[] = []
  // Refusals are capped: a mirror-shaped library can contain thousands of
  // same-size pairs, and this array travels in every refresh response.
  const REJECTION_REPORT_MAX = 100
  const rejections: MigrationRejectionReport[] = []

  if (disappeared.length && added.length) {
    const norm = (s: string) => s.trim().toLowerCase()
    const directoryOf = (filePath: string) => {
      const dir = path.dirname(filePath)
      return process.platform === 'win32' ? dir.toLowerCase() : dir
    }
    // Folders the snapshot already knew about. Same-folder renames always pair;
    // a cross-folder pair is only considered when its destination folder is new
    // (a move that created/renamed a folder), never when the file merely appeared
    // in a folder that already existed. That second case is exactly the NAS
    // two-end sync trap: a vanished file's labels, rating and resume position
    // would silently land on an unrelated same-size file in another library
    // folder. The id-based move detection still covers explicit moves.
    const snapshotDirs = new Set(Object.values(snapshot).map(entry => directoryOf(entry.path)))
    const candidates = new Map<string, Array<{ oldId: string; score: number; sameName: boolean; sameFolder: boolean }>>()
    // Added video id → best refused cross-folder candidate. Reported after
    // matching so only files that ended up without any pairing are listed.
    const refusedCrossFolder = new Map<string, { oldPath: string }>()
    // Equal size is a hard requirement, so bucket both sides by size first:
    // pairing only runs inside buckets, which turns a 10k-file refresh from
    // an added × disappeared full cross product into O(n) map inserts plus
    // small per-size loops.
    const bySize = new Map<number, { added: RawVideoEntry[]; gone: string[] }>()
    for (const addedVideo of added) {
      const bucket = bySize.get(addedVideo.size) ?? { added: [], gone: [] }
      bucket.added.push(addedVideo)
      bySize.set(addedVideo.size, bucket)
    }
    for (const oldId of disappeared) {
      const size = snapshot[oldId].size
      const bucket = bySize.get(size) ?? { added: [], gone: [] }
      bucket.gone.push(oldId)
      bySize.set(size, bucket)
    }
    for (const { added: addedBucket, gone: goneBucket } of bySize.values()) {
      for (const addedVideo of addedBucket) {
        const addedDir = directoryOf(addedVideo.path)
        const crossFolderAllowed = !snapshotDirs.has(addedDir)
        for (const oldId of goneBucket) {
          const entry = snapshot[oldId]
          const sameFolder = directoryOf(entry.path) === addedDir
          if (!sameFolder && !crossFolderAllowed) {
            // Same-size file in a folder that already existed: refuse, but keep
            // it for the refresh report so the user can recover by hand.
            const previous = refusedCrossFolder.get(addedVideo.id)
            if (!previous || norm(entry.name) === norm(addedVideo.name)) {
              refusedCrossFolder.set(addedVideo.id, { oldPath: entry.path })
            }
            continue
          }
          const nameA = norm(entry.name)
          const nameB = norm(addedVideo.name)
          const sameName = nameA === nameB
          // Equal names are exact matches with no DP at all; anything else
          // can bail out inside nameSimilarity once the 0.5 gate is hopeless.
          const similarity = sameName ? 1 : nameSimilarity(nameA, nameB, 0.5)
          if (!sameName && similarity < 0.5) continue
          let score = sameName ? 2 : similarity
          const oldDuration = data.videoMeta[oldId]?.duration
          const newDuration = data.videoMeta[addedVideo.id]?.duration
          if (oldDuration && newDuration && Math.abs(oldDuration - newDuration) < 2) score += 1
          const list = candidates.get(addedVideo.id) ?? []
          list.push({ oldId, score, sameName, sameFolder })
          candidates.set(addedVideo.id, list)
        }
      }
    }
    // A rename can land beyond any name similarity (clip01.mp4 → 最终版.mp4):
    // the loop above then finds no candidate and every label, rating, progress
    // and face record is lost. When a folder lost exactly one file and gained
    // exactly one of the same size and extension, that pairing is unique — pair
    // them. Two same-size renames in one folder stay ambiguous and are left for
    // manual recovery, exactly like the name-based ties above.
    const matchedOldIds = new Set<string>()
    for (const list of candidates.values()) for (const candidate of list) matchedOldIds.add(candidate.oldId)
    const folderKey = (filePath: string, size: number, name: string) => `${process.platform === 'win32' ? path.dirname(filePath).toLowerCase() : path.dirname(filePath)}|${size}|${path.extname(name).toLowerCase()}`
    const addedGroups = new Map<string, RawVideoEntry[]>()
    for (const addedVideo of added) {
      if (candidates.has(addedVideo.id)) continue
      const key = folderKey(addedVideo.path, addedVideo.size, addedVideo.name)
      addedGroups.set(key, [...(addedGroups.get(key) ?? []), addedVideo])
    }
    const vanishedGroups = new Map<string, string[]>()
    for (const oldId of disappeared) {
      if (matchedOldIds.has(oldId)) continue
      const entry = snapshot[oldId]
      const key = folderKey(entry.path, entry.size, entry.name)
      vanishedGroups.set(key, [...(vanishedGroups.get(key) ?? []), oldId])
    }
    for (const [key, group] of addedGroups) {
      const oldIds = vanishedGroups.get(key)
      if (group.length !== 1 || oldIds?.length !== 1) continue
      candidates.set(group[0].id, [{ oldId: oldIds[0], score: 0.9, sameName: false, sameFolder: true }])
    }
    const claimed = new Set<string>()
    const migratedNewIds = new Set<string>()
    for (const [newId, list] of candidates) {
      // Same-folder matches win outright: an identical name in the same folder
      // is a rename, while a cross-folder match can only ever be a guess.
      list.sort((a, b) => (Number(b.sameFolder) - Number(a.sameFolder)) || b.score - a.score)
      const best = list[0]
      // A tie means two vanished files could equally be this one; stay hands-off.
      if (list.length > 1 && list[1].sameFolder === best.sameFolder && list[1].score === best.score) continue
      if (claimed.has(best.oldId)) continue
      claimed.add(best.oldId)
      migrateVideoData(data, best.oldId, newId)
      migratedNewIds.add(newId)
      migrations.push({ videoId: newId, oldId: best.oldId, name: current.find(v => v.id === newId)?.name ?? '' })
    }
    // Files that gained no identity at all, but had a refused cross-folder
    // candidate: surface them so the refresh report can say "data kept on the
    // old path; recover manually".
    for (const [newId, refused] of refusedCrossFolder) {
      if (migratedNewIds.has(newId) || rejections.length >= REJECTION_REPORT_MAX) continue
      const row = current.find(v => v.id === newId)
      rejections.push({ path: row?.path ?? '', name: row?.name ?? '', oldPath: refused.oldPath })
    }
  }

  // Rebuild from the fresh scan; ids, paths and sizes may all have changed.
  // mtimes are intentionally excluded so touching files never rewrites the snapshot.
  const nextSnapshot: LibrarySnapshot = {}
  for (const video of current) {
    nextSnapshot[video.id] = { path: video.path, name: video.name, size: video.size }
  }
  if (offlinePrefixes.length) {
    for (const [id, entry] of Object.entries(snapshot)) {
      if (nextSnapshot[id]) continue
      if (offlinePrefixes.some(prefix => entry.path.startsWith(prefix))) nextSnapshot[id] = entry
    }
  }
  if (JSON.stringify(nextSnapshot) !== JSON.stringify(snapshot)) {
    saveLibrarySnapshot(nextSnapshot)
  }
  // A rebuild that saw every folder readable pays off the global invalidation
  // a batch op triggered before this scan: cold-start snapshots are allowed
  // again. A partial scan (offline roots) keeps them off until a complete one.
  if (offlinePrefixes.length === 0) restoreScanSnapshots()
  return { migrations, rejections }
}

function pruneLibrarySnapshot(scanPath: string) {
  const snapshot = loadLibrarySnapshot()
  const prefix = scanPath.endsWith(path.sep) ? scanPath : scanPath + path.sep
  const pruned = Object.fromEntries(
    Object.entries(snapshot).filter(([, entry]) => !entry.path.startsWith(prefix)),
  )
  if (Object.keys(pruned).length !== Object.keys(snapshot).length) {
    saveLibrarySnapshot(pruned)
  }
}

// On-demand server-side thumbnail generation with ffmpeg.
// --- Capture device (EXIF make/model) ---
// Read-only: answers from what the probe already stored. Probing itself is an
// ffmpeg run plus a meta write, so it moved to the POST below — a LAN reader
// must not be able to make the host machine spawn processes through a GET.
app.get('/api/videos/:videoId/device', (req, res) => {
  const { videoId } = req.params
  const data = loadData()
  const video = findVideo(data, videoId)
  if (!video || !fs.existsSync(video.path)) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const existing = data.videoMeta[videoId]?.device
  res.json({ success: true, data: { device: typeof existing === 'string' && existing ? existing : null } })
})

app.post('/api/videos/:videoId/device', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Device probing is only available to local clients' })
    return
  }
  // Express 4 does not forward async-handler rejections to error middleware —
  // a probe or persist failure (disk full: guardedPersist rethrows) would hang
  // this response forever, so catch at the handler boundary.
  try {
    const { videoId } = req.params
    const data = loadData()
    const video = findVideo(data, videoId)
    if (!video || !fs.existsSync(video.path)) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }

    const existing = data.videoMeta[videoId]?.device
    if (typeof existing === 'string') {
      // Device already probed; the codec may still be missing on older entries.
      if (typeof data.videoMeta[videoId]?.codec !== 'string') {
        void captureProbeMeta(videoId, video.path)
      }
      res.json({ success: true, data: { device: existing || null } })
      return
    }

    const info = await probeVideoInfoCached(videoId, video.path)
    // Fill codec/dimensions/duration (with classifications) before the device write
    await captureProbeMeta(videoId, video.path)
    // Re-read after the probe: other writes may have landed while it ran
    const fresh = loadData()
    const meta = { ...(fresh.videoMeta[videoId] || { ...defaultMeta }) }
    meta.device = info.device || ''
    if (info.codec && typeof meta.codec !== 'string') meta.codec = info.codec
    if (!meta.duration && info.duration) {
      meta.duration = info.duration
      meta.durationCategory = classifyDuration(info.duration)
    }
    fresh.videoMeta[videoId] = meta
    persistVideoMeta(videoId)
    res.json({ success: true, data: { device: info.device || null } })
  } catch (err) {
    console.error('[device] failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Device info could not be read' })
  }
})


// --- Derived-cache statistics + one-click rebuild ---
// Thumbnails, shots and remux twins regenerate on demand, but after a cache
// loss the first browsing pass turns into a slow serial trickle. The rebuild
// walks the library once and regenerates whatever is missing up front; a
// manifest in every database backup records what existed at backup time.
interface CacheRebuildState {
  running: boolean
  total: number
  done: number
  failed: number
  startedAt: number
  finishedAt: number | null
  // Set when the previous run was cut off by a server restart. The progress
  // endpoint still answers (so the settings panel can say so) but nothing is
  // running: the operator starts a fresh rebuild explicitly.
  interrupted?: boolean
}
let cacheRebuild: CacheRebuildState | null = null

// The rebuild outlives neither a taskkill nor a crash, and a half-rebuilt cache
// is invisible without a trace: the progress panel would just show "never run".
// The journal records the counters at job boundaries so the next start can
// report that a rebuild was interrupted.
const CACHE_REBUILD_KIND = 'cache-rebuild'
const CACHE_REBUILD_CHECKPOINT_EVERY = 25

// Storage overview beside the per-tier census. The database is the one part
// that cannot be rebuilt, and a full disk explains both failed writes and
// failed transcodes — reporting both saves a trip to the diagnostics bundle.
function databaseFileBytes(): number {
  let total = 0
  for (const suffix of ['', '-wal', '-shm']) {
    try { total += fs.statSync(DB_FILE + suffix).size } catch { /* sidecar not present */ }
  }
  return total
}

function diskSpace(): { freeBytes: number; totalBytes: number } | null {
  try {
    const info = fs.statfsSync(DATA_DIR)
    return { freeBytes: info.bavail * info.bsize, totalBytes: info.blocks * info.bsize }
  } catch {
    return null
  }
}

// JSON-era data files. SQLite superseded them and migration never deletes the
// originals (they are the last resort if a database restore goes wrong), so
// they linger forever. This allowlist is exact names under DATA_DIR — no glob,
// no recursion — and cleanup only runs once the database itself exists.
const LEGACY_SUFFIXES = ['', '.bak', '.tmp', '.old']
function listLegacyFiles(): Array<{ name: string; bytes: number }> {
  const bases = [path.basename(LEGACY_DATA_FILE), path.basename(LEGACY_SNAPSHOT_FILE)]
  // Migration renames the originals to `<name>.imported-<timestamp>` rather
  // than deleting them, so those copies count as legacy too.
  const isLegacy = (name: string) => bases.some(base =>
    LEGACY_SUFFIXES.some(suffix => name === base + suffix) || name.startsWith(`${base}.imported-`))
  const found: Array<{ name: string; bytes: number }> = []
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (!isLegacy(name)) continue
    try {
      const stat = fs.statSync(path.join(DATA_DIR, name))
      if (stat.isFile()) found.push({ name, bytes: stat.size })
    } catch { /* raced with another cleanup */ }
  }
  return found
}

app.get('/api/library/cache-stats', (_req, res) => {
  const caches = collectCacheStats()
  const data = loadData()
  const derivedBytes = Object.values(caches).reduce((sum, entry) => sum + entry.bytes, 0)
  res.json({
    success: true,
    data: {
      caches,
      videos: Object.keys(readLibrarySnapshotRows()).length,
      cacheLimitBytes: data.cacheLimitBytes ?? 0,
      shotsCacheLimitBytes: data.shotsCacheLimitBytes ?? 0,
      databaseBytes: databaseFileBytes(),
      derivedBytes,
      disk: diskSpace(),
      legacy: listLegacyFiles(),
    },
  })
})

app.post('/api/library/legacy-cleanup', (req, res) => {
  // Deleting the pre-SQLite originals cannot be undone, so this stays host-only
  // and requires the same same-origin proof as every other destructive write.
  if (!isLocalControlRequest(req) || !isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Only the host machine may remove legacy files' })
    return
  }
  if (!fs.existsSync(DB_FILE) || fs.statSync(DB_FILE).size === 0) {
    res.status(409).json({ success: false, error: 'The database is not initialized; refusing to delete the last copy of the data' })
    return
  }
  const removed = listLegacyFiles()
  for (const entry of removed) {
    try { fs.rmSync(path.join(DATA_DIR, entry.name), { force: true }) } catch { /* report what remains */ }
  }
  const remaining = listLegacyFiles()
  const removedNames = new Set(remaining.map(entry => entry.name))
  const deleted = removed.filter(entry => !removedNames.has(entry.name))
  res.json({
    success: true,
    data: { removed: deleted, freedBytes: deleted.reduce((sum, entry) => sum + entry.bytes, 0) },
  })
})

// Capacity caps per derived-cache tier; 0 on a tier disables its eviction.
// Omitted fields keep their current value.
app.put('/api/library/cache-limit', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cache settings are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  const validLimit = (value: unknown): value is number =>
    Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 4 * 1024 * 1024 * 1024 * 1024
  const { limitBytes, shotsLimitBytes } = body as { limitBytes?: unknown; shotsLimitBytes?: unknown }
  if (limitBytes !== undefined && !validLimit(limitBytes)) {
    res.status(400).json({ success: false, error: 'limitBytes must be an integer between 0 and 4 TiB (0 = unlimited)' })
    return
  }
  if (shotsLimitBytes !== undefined && !validLimit(shotsLimitBytes)) {
    res.status(400).json({ success: false, error: 'shotsLimitBytes must be an integer between 0 and 4 TiB (0 = unlimited)' })
    return
  }
  if (limitBytes === undefined && shotsLimitBytes === undefined) {
    res.status(400).json({ success: false, error: 'At least one of limitBytes or shotsLimitBytes is required' })
    return
  }
  const data = loadData()
  if (limitBytes !== undefined) {
    data.cacheLimitBytes = limitBytes as number
    persistSettingScalar('cacheLimitBytes', limitBytes as number)
  }
  if (shotsLimitBytes !== undefined) {
    data.shotsCacheLimitBytes = shotsLimitBytes as number
    persistSettingScalar('shotsCacheLimitBytes', shotsLimitBytes as number)
  }
  res.json({ success: true, data: { limitBytes: data.cacheLimitBytes ?? 0, shotsLimitBytes: data.shotsCacheLimitBytes ?? 0 } })
})

// Runs one LRU eviction pass right now and reports what it freed.
app.post('/api/library/cache-evict', async (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cache eviction is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  res.json({ success: true, data: await enforceDerivedCacheLimit() })
})

// --- Background metadata backfill (duration/resolution/codec coverage) ---
app.get('/api/library/meta-backfill', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ success: true, data: getMetaBackfillStatus() })
})

app.post('/api/library/meta-backfill/pause', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Backfill control is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { paused } = req.body ?? {}
  if (typeof paused !== 'boolean') {
    res.status(400).json({ success: false, error: 'paused boolean is required' })
    return
  }
  setMetaBackfillPaused(paused)
  res.json({ success: true, data: getMetaBackfillStatus() })
})

// LAN DLNA sharing switch. Takes effect immediately: on starts the SSDP
// heartbeat, off kills it and the DLNA HTTP surface answers 404.
app.get('/api/library/dlna', (_req, res) => {
  res.json({
    success: true,
    data: {
      enabled: loadData().dlnaEnabled !== false,
      profileId: getSettingValue('dlnaProfileId', DEFAULT_PROFILE_ID),
    },
  })
})

app.put('/api/library/dlna', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'DLNA settings are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { enabled, profileId } = req.body ?? {}
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ success: false, error: 'enabled boolean is required' })
    return
  }
  if (profileId !== undefined) {
    if (typeof profileId !== 'string' || !loadData().profiles.some(profile => profile.id === profileId)) {
      res.status(400).json({ success: false, error: 'profileId must name an existing household profile' })
      return
    }
  }
  // The DLNA protocol has no way to authenticate a renderer, so while the
  // access password is on, sharing must stay off entirely.
  if (enabled && hasPassword()) {
    res.status(409).json({ success: false, error: 'DLNA sharing cannot be enabled while the access password is on — the DLNA protocol cannot require a password' })
    return
  }
  const data = loadData()
  data.dlnaEnabled = enabled
  persistSettingScalar('dlnaEnabled', enabled)
  if (profileId !== undefined) persistSettingScalar('dlnaProfileId', profileId)
  if (enabled) startDlna()
  else stopDlna()
  res.json({
    success: true,
    data: { enabled, profileId: getSettingValue('dlnaProfileId', DEFAULT_PROFILE_ID) },
  })
})

app.post('/api/library/cache-rebuild', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cache rebuild is only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  if (cacheRebuild?.running) {
    res.status(409).json({ success: false, error: 'A cache rebuild is already running' })
    return
  }
  void runCacheRebuild()
  res.json({ success: true, data: { started: true } })
})

app.get('/api/library/cache-rebuild/progress', (_req, res) => {
  res.json({ success: true, data: cacheRebuild ?? { running: false, total: 0, done: 0, failed: 0, startedAt: 0, finishedAt: null } })
})

async function runCacheRebuild(): Promise<void> {
  cacheRebuild = { running: true, total: 0, done: 0, failed: 0, startedAt: Date.now(), finishedAt: null }
  journalJob(CACHE_REBUILD_KIND, cacheRebuild)
  try {
    const data = loadData(true)
    const all: VideoInfo[] = []
    for (const scanPath of data.scanPaths) {
      if (fs.existsSync(scanPath)) {
        all.push(...scanDirectory(scanPath, data.videoTags, data.videoMeta,
          // The rebuild's VideoInfo projection only feeds thumbnail/shots
          // generation; the shared default member's view is the right caller-
          // agnostic answer here.
          videoId => getWatchState(data, DEFAULT_PROFILE_ID, videoId)))
      }
    }
    cacheRebuild.total = all.length
    for (const video of all) {
      if (!cacheRebuild.running) break
      try {
        // Both helpers are no-ops when their cache already exists and intact.
        // Background priority: a bulk rebuild holds at most half the pool.
        if (!fs.existsSync(getThumbPath(video.id))) await ensureThumbnail(video, 'background')
        await ensureShots(video, 'background')
      } catch {
        cacheRebuild.failed++
      }
      cacheRebuild.done++
      if (cacheRebuild.done % CACHE_REBUILD_CHECKPOINT_EVERY === 0) journalJob(CACHE_REBUILD_KIND, cacheRebuild)
    }
  } finally {
    if (cacheRebuild) cacheRebuild.running = false
    if (cacheRebuild) cacheRebuild.finishedAt = Date.now()
    clearJob(CACHE_REBUILD_KIND)
    // The rebuild deliberately changed the caches; the memoized census must
    // not keep reporting the pre-rebuild numbers to the next stats poll.
    resetCacheStatsMemo()
  }
}

// Called once on production start, after listening. A journal entry means the
// previous process died mid-rebuild: the counters are kept as a finished,
// interrupted snapshot so the settings panel reports it instead of showing
// "last rebuild" from before the crash. Nothing is resumed automatically —
// thumbnails and shots regenerate on demand anyway, and resuming a bulk pass
// unasked would repeat exactly the kind of silent background load this
// journal exists to surface.
export function restoreInterruptedCacheRebuild(): void {
  const entry = readJob<CacheRebuildState>(CACHE_REBUILD_KIND)
  if (!entry) return
  clearJob(CACHE_REBUILD_KIND)
  const saved = entry.data
  cacheRebuild = {
    running: false,
    total: saved?.total ?? 0,
    done: saved?.done ?? 0,
    failed: saved?.failed ?? 0,
    startedAt: saved?.startedAt ?? entry.at,
    finishedAt: entry.at,
    interrupted: true,
  }
  console.log(`[cache-rebuild] the previous rebuild was interrupted at ${cacheRebuild.done}/${cacheRebuild.total}`)
}
