import fs from 'fs'
import path from 'path'
import type { VideoInfo, VideoMeta } from '../core/types'
import { spawn } from 'child_process'
import { app } from '../app'
import {
  loadData,
  persistVideoMeta,
  defaultMeta,
  persistSettingScalar,
  getWatchState,
  getProfileMeta,
  effectiveMeta,
  getSettingValue,
  DEFAULT_PROFILE_ID,
} from '../core/data'
import {
  getLibraryVersion,
  scheduleScanRevalidate,
  isProductionListening,
  classifyDuration,
  findVideo,
  scanPathsHealthCached,
  lookupVideoRaw,
} from '../core/scan'
import type { RawVideoEntry } from '../core/scan'
import { toExternalPath } from '../core/paths'
import { captureProbeMeta, probeVideoInfoCached, isDecodeFailureCached } from '../core/media'
import { getVideoMetaDeltaSince } from '../core/library-version'
import { getMetaBackfillStatus, setMetaBackfillPaused } from '../core/meta-backfill'
import { isLocalControlRequest } from '../core/access'
import { hasPassword, hasManagerPassword } from '../core/auth'
import { shouldBindLoopback, isLanTrusted } from '../core/exposure'
import { requestCapability } from '../core/capability'
import { resolveProfileId } from '../core/profiles'
import { warmPinyin } from '../../src/lib/pinyin'
import { startDlna, stopDlna } from './dlna'
import { isInsideVideoRoot, videoStatKey, scanPathsKey, validateDuplicateFile } from './duplicates'

// Route modules register their endpoints at import time.
import './library/library-query'
import './library/library-scan-paths'
import './library/library-file-ops'
import './library/library-orphans'
import './library/library-reconcile'
import './library/library-cache-admin'
// Cross-module wiring (symbols moved with their owning state).
import { VIDEO_PAGE_DEFAULT, VIDEO_PAGE_MAX, buildLibraryCountsCached, ensureLibraryRows, findCursorIndex, parseVideoQuery, projectRawVideo, serveVideoQuery, stampDecodeFailuresForPage } from './library/library-query'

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

// Chromecast progress write-back switch. The Cast sender polls the receiver
// and reports through the same /progress PUT as local playback, so this is
// purely a client-side gate; the server only remembers the choice. Default
// on: a film watched on the TV should count exactly like one watched in the
// browser. Reads are open (a LAN browser needs the state to decide whether
// to report), writes are host-only like every other setting.
const CAST_PROGRESS_SETTING = 'castProgressEnabled'
app.get('/api/library/cast-progress', (_req, res) => {
  res.json({
    success: true,
    data: { enabled: getSettingValue<boolean>(CAST_PROGRESS_SETTING, true) },
  })
})

app.put('/api/library/cast-progress', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Cast settings are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { enabled } = req.body ?? {}
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ success: false, error: 'enabled boolean is required' })
    return
  }
  persistSettingScalar(CAST_PROGRESS_SETTING, enabled)
  res.json({ success: true, data: { enabled } })
})


// Public surface unchanged: existing importers keep resolving these from the entry.
export { restoreInterruptedCacheRebuild } from './library/library-cache-admin'
export { resolveVideosForFileOps } from './library/library-file-ops'
export { __countsComputationsForTests, parseVideoQuery } from './library/library-query'
export { completeInterruptedBatchOps } from './library/library-reconcile'
