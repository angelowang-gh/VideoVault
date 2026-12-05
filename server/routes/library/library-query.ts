import path from 'path'
import type { AppData, Collection, VideoInfo, VideoMeta } from '../../core/types'
import express from 'express'
import { defaultMeta, searchFtsVideoIds, getWatchState, getProfileMeta, effectiveMeta, DEFAULT_PROFILE_ID, readLibrarySnapshotRows } from '../../core/data'
import {
  getScanFreshnessStamp,
  scanDirectoryRaw,
  scanPathsHealthCached,
  scanUnreadableDirPaths,
  seedScanPathDefaults,
} from '../../core/scan'
import type { RawVideoEntry, ScanPathHealth } from '../../core/scan'
import { isDecodeFailureCached } from '../../core/media'
import { getMetaVersion, getFacetVersion, getCollectionsVersion, getFaceVersion } from '../../core/library-version'
import { parseSearchQuery } from '../../../src/lib/search-query'
import { parseSeriesInfo } from '../../../src/lib/series'
import { getPinyinKeys } from '../../../src/lib/pinyin'
// Cross-module wiring (symbols moved with their owning state).
import { reconcileLibrary } from './library-reconcile'


// Get all scanned videos. Without query parameters the full library is
// returned (legacy clients and tests); `cursor` + `limit` page through the
// same order — lastModified DESC, id ASC — so scrolling fetches one window at
// a time and `nextCursor` points at the row after the page.
export const VIDEO_PAGE_MAX = 500
// 500 rows of projected metadata made the first page heavier than the whole
// visible viewport needed; 200 halves the per-request JSON and projection cost
// while the cursor keeps "load more" seamless.
export const VIDEO_PAGE_DEFAULT = 200

// Library-wide counters for the sidebar facets and the overview panel. They
// are derived from the full scan result, not from the page the client happens
// to hold: once the grid became cursor-paged, every count computed in the
// browser described only the first 500 rows ("All Videos 500" out of 3,800).
export function monthKeyOf(timestamp: number): string {
  const date = new Date(timestamp)
  if (!timestamp || !Number.isFinite(timestamp) || Number.isNaN(date.getTime())) return 'unknown'
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function yearKeyOf(timestamp: number): string {
  const year = new Date(timestamp).getFullYear()
  return timestamp && Number.isFinite(year) ? String(year) : 'unknown'
}

export function isWatchComplete(position: number, duration: number): boolean {
  return position / duration >= 0.95 || duration - position <= 5
}

// The census is per profile: watched/continue/recent/favorite/rating counts
// describe the requesting member's slice, while every shared fact (probe
// results, tags, paths) is identical for all members.
export function buildLibraryCounts(rows: RawVideoEntry[], data: AppData, scanPaths: string[], collections: Collection[], profileId: string) {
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

export interface VideoMigrationReport { videoId: string; oldId: string; name: string }
// A pairing that was deliberately refused: the same-size file appeared in a
// folder the snapshot already knew, which is indistinguishable from the NAS
// two-end sync trap. The labels stay on the vanished identity, so the report
// must say so — otherwise the data looks silently lost.
export interface MigrationRejectionReport { path: string; name: string; oldPath: string }

// Only raw rows are cached; mutable metadata and whole-library counts stay live.
export interface LibraryRowsMemo {
  key: string
  sourceData: AppData
  rows: RawVideoEntry[]
  migrations: VideoMigrationReport[]
  migrationRejections: MigrationRejectionReport[]
}
export let libraryRowsMemo: LibraryRowsMemo | null = null

// Query pages arrive in bursts rather than one at a time: the client re-reads
// its loaded window (up to 40 pages) after a probe write-back bumps the meta
// version, and every page used to repeat the identical full filter+sort over
// the whole library. This short-lived memo collapses a burst into one
// computation. The key carries every version the filter reads (meta, facets,
// collections, faces) plus the query itself, so a real change invalidates
// immediately; the TTL only covers facets that bump no counter (a tag rename),
// and it is shorter than any user-visible edit round trip.
export const QUERY_ORDER_MEMO_TTL_MS = 2_000
export const QUERY_ORDER_MEMO_LIMIT = 16
export interface QueryOrderMemo {
  at: number
  ordered: RawVideoEntry[]
  cursorKeyOf: (entry: RawVideoEntry) => number
  cursorDir: 'asc' | 'desc'
}
export const queryOrderMemo = new Map<string, QueryOrderMemo>()

export function getQueryOrder(rows: RawVideoEntry[], data: AppData, query: VideoQuery, rowsKey: string): QueryOrderMemo {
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
export function findCursorIndex(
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
export let libraryCountsMemo: { key: string; counts: ReturnType<typeof buildLibraryCounts> } | null = null
export let libraryCountsComputations = 0
// The census describes one profile's slice, so the profile id rides in the
// memo key: switching members recomputes once and then serves from the memo.
export function buildLibraryCountsCached(rows: RawVideoEntry[], data: AppData, rowsKey: string, profileId: string): ReturnType<typeof buildLibraryCounts> {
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
export function projectRawVideo(entry: RawVideoEntry, data: AppData, profileId: string): VideoInfo {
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

export function buildLibraryRowsMemo(data: AppData, health: ScanPathHealth[]): LibraryRowsMemo {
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

export interface VideoQuery {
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

export const QUERY_RESOLUTIONS = ['4K', '2K', '1080p', '720p', '480p', 'other']
export const QUERY_ORIENTATIONS = ['landscape', 'portrait', 'square']
export const QUERY_DURATIONS = ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min']
export const QUERY_SORTS = ['duration', 'size', 'date', 'rating']

export function optionalString(value: unknown): string | undefined {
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
export interface RowSearchCache { metaVersion: number; text: string }
export interface RowPinyinCache { name: string; title: string | null; person: string | null; keys: Array<{ full: string; initials: string }> }
export type SearchableRow = RawVideoEntry & { _search?: RowSearchCache; _pinyin?: RowPinyinCache }

export function rowSearchText(entry: SearchableRow, data: AppData, meta: VideoMeta, tagNamesById: Record<string, string>): string {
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

export function rowPinyinKeys(entry: SearchableRow, meta: VideoMeta): Array<{ full: string; initials: string }> {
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

export function filterRowsForQuery(rows: RawVideoEntry[], data: AppData, query: VideoQuery, activeIds: Set<string>): RawVideoEntry[] {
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

export function entryTagNames(data: AppData, entry: RawVideoEntry, tagNamesById: Record<string, string>): string[] {
  return (data.videoTags[entry.id] || []).map(tid => tagNamesById[tid])
}

// ratingMatches works on VideoFile ({ meta: { rating } }); a tiny structural
// twin keeps the server filter allocation-free per row. The rating predicate
// compares the profile-effective value, so the caller passes it in directly.
export function ratingMatchesValue(value: number, rating: ReturnType<typeof parseSearchQuery>['ratings'][number]): boolean {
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
export function shuffleKey(seed: number, id: string): number {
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
export function orderRowsForQuery(filtered: RawVideoEntry[], data: AppData, query: VideoQuery): { ordered: RawVideoEntry[]; cursorKeyOf: (entry: RawVideoEntry) => number; cursorDir: 'asc' | 'desc' } {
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

export function serveVideoQuery(res: express.Response, rows: RawVideoEntry[], data: AppData, query: VideoQuery, cursorParam: unknown, limit: number, migrations: LibraryRowsMemo['migrations'], rejections: LibraryRowsMemo['migrationRejections'], rowsKey: string, profileId: string) {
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
export function stampDecodeFailuresForPage(videos: VideoInfo[]) {
  for (const video of videos) {
    if (isDecodeFailureCached(video.id)) {
      video.meta = { ...video.meta, undecodable: true }
    }
  }
}

// Shared rows access for every route that needs the whole library in memory
// (the paged grid, similarity recommendations). Builds the memo on demand
// and reuses it while the scan freshness key is unchanged.
export function ensureLibraryRows(data: AppData): LibraryRowsMemo {
  // 'online' for a not-yet-probed folder: the row builder walks it (the walk
  // records unreadable roots itself), while the destructive gates keep the
  // fail-closed default. A provisional 'offline' here would blank the whole
  // listing on the first request after boot.
  const health = scanPathsHealthCached(data.scanPaths, 'online')
  const key = rowsKeyOf(data, health)
  let memo = libraryRowsMemo
  if (!memo || memo.sourceData !== data || memo.key !== key) {
    memo = buildLibraryRowsMemo(data, health)
    // Cold fills change the generation, so retain the post-build stamp.
    memo.key = rowsKeyOf(data, health)
    libraryRowsMemo = memo
  }
  return memo
}

// Everything that decides whether the served row set is still the one the memo
// was built from.
function rowsKeyOf(data: AppData, health: ScanPathHealth[]): string {
  return JSON.stringify([
    getScanFreshnessStamp(data.scanPaths),
    health.map(entry => [entry.path, entry.status]),
    data.scanPathDefaults,
  ])
}

// Is `candidate` the root itself or something below it? Stored paths and
// configured roots are both absolute; on Windows the same folder can be
// spelled with either case, so the comparison folds case there.
function isUnderRoot(candidate: string, root: string): boolean {
  const fold = (value: string): string => {
    const unified = process.platform === 'win32' ? value.replace(/\//g, '\\').toLowerCase() : value
    return unified.length > 1 && unified.endsWith(path.sep) ? unified.slice(0, -1) : unified
  }
  const base = fold(root)
  const target = fold(candidate)
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}

// How many rows /api/videos serves — answered without doing the list route's
// work. A memo that is still current is exact. Otherwise the snapshot is
// filtered by the rules the row builder applies: only a root that is online is
// listed, and only the part of it the last walk could read. (An offline disk's
// and a locked subfolder's videos stay in the snapshot so their thumbnails and
// records are not swept, but nobody can browse them.) That costs one table
// read, where building the memo would walk every folder — a scrape every few
// seconds must not be able to stall the event loop on a slow share.
// The limit of reading instead of walking: a subfolder that became unreadable
// is known only once a walk recorded it, so between a restart and the first
// listing its rows are counted.
export function servedLibraryRowCount(data: AppData): number {
  // Same provisional verdict as the row builder: until the first health
  // answer arrives, counting nothing would report an empty library at boot.
  const health = scanPathsHealthCached(data.scanPaths, 'online')
  const memo = libraryRowsMemo
  if (memo && memo.sourceData === data && memo.key === rowsKeyOf(data, health)) return memo.rows.length
  const browsable: Array<{ root: string; locked: string[] }> = []
  for (const entry of health) {
    if (entry.status !== 'online') continue
    browsable.push({ root: entry.path, locked: scanUnreadableDirPaths(entry.path).map(dir => path.resolve(dir)) })
  }
  let count = 0
  for (const row of Object.values(readLibrarySnapshotRows())) {
    if (browsable.some(({ root, locked }) => isUnderRoot(row.path, root) && !locked.some(dir => isUnderRoot(row.path, dir)))) count++
  }
  return count
}

