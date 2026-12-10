export type Resolution = '4K' | '2K' | '1080p' | '720p' | '480p' | 'other'
export type Orientation = 'landscape' | 'portrait' | 'square'
export type Rating = 0 | 1 | 2 | 3 | 4 | 5
export type DurationCategory = '<1min' | '1-5min' | '5-10min' | '10-30min' | '30-60min' | '>60min'

export interface VideoCover {
  version: number
  shotIndex: number
  shotVersion: number
}

export interface WatchState {
  position: number
  duration: number
  watched: boolean
  lastPlayedAt: number
}

// Tag membership is edited as increments so a snapshot taken earlier cannot
// erase tags another client added in the meantime.
export interface VideoTagChanges {
  addedTagIds: string[]
  removedTagIds: string[]
}

// Aggregated per-session watch statistics from the server's play_events log.
export interface PlayStats {
  daily: Array<{ day: string; seconds: number; plays: number }>
  totals: { today: number; week: number; month: number; all: number; plays: number }
  top: Array<{ videoId: string; seconds: number; plays: number }>
}

// One row of the server-side play history (GET /api/watch-history): the
// whole-library watch records joined with the snapshot's name/size, so the
// History page never depends on the grid's paginated window.
export interface WatchHistoryEntry {
  id: string
  name: string
  size: number
  watch: WatchState
}

// A manager-minted read-only link. The raw token is returned only by the
// creation call; the listing carries identifiers so it can be revoked later.
export interface ShareLink {
  id: string
  videoId: string
  name: string
  title: string
  createdAt: number
  expiresAt: number
  allowDownload: boolean
  hasPassword: boolean
}

export interface CreatedShareLink extends ShareLink {
  token: string
  url: string
}

// Rule-based tag suggestions (resolution / decade / duration). The server only
// returns aggregates; applying recomputes the rules, so the preview can be stale.
export type TagSuggestionRule = 'resolution' | 'decade' | 'duration'

export interface TagSuggestion {
  tag: string
  rule: TagSuggestionRule
  reason: string
  count: number
  examples: string[]
}

export interface TagSuggestionResult {
  videos: number
  suggestions: TagSuggestion[]
}

export interface TagSuggestionApplyResult {
  applied: Array<{ tag: string; count: number; created: boolean }>
}

export interface VideoMeta {
  cover?: VideoCover
  width?: number
  height?: number
  resolution?: Resolution
  orientation?: Orientation
  duration?: number
  durationCategory?: DurationCategory
  device?: string
  // Probed from the file by the server (first video stream's codec name).
  codec?: string
  // Transient server flag: ffmpeg could not decode this source at all — it is
  // damaged beyond playback in any player. Drives the red CORRUPT badge.
  undecodable?: boolean
  // Parsed from the filename (smart recognition) or typed by hand. Shown as the
  // card / player title when set; the filename is the fallback. null means the
  // value was cleared.
  title?: string | null
  year?: number | null
  // Extended library metadata, edited on the player page.
  cast?: string[]
  studio?: string
  synopsis?: string
  // Real favorite flag (independent of any user-created tag).
  favorite?: boolean
  rating: Rating
  // Where a non-zero rating came from: 'user' = hand-set star, 'folder' =
  // filled from the folder's default template (shown dimmed). Absent on
  // legacy rows written before the split.
  ratingSource?: 'user' | 'folder'
  country: string
  scene: string
  person: string
}

// Codecs no browser can decode (Flash-era and other legacy formats). Files
// carrying them always fall back to the system player — remuxing the container
// cannot help — so the format badge calls them out.
export const LEGACY_VIDEO_CODECS = new Set([
  'vp6', 'vp6f', 'vp6a', 'h263', 'h263i', 'flv1', 'wmv1', 'wmv2', 'wmv3',
  'wmv3image', 'wmva', 'vc1', 'mpeg4', 'msmpeg4v1', 'msmpeg4v2', 'msmpeg4v3',
  'rv30', 'rv40', 'theora', 'indeo3', 'indeo4', 'indeo5',
])

export function isLegacyCodec(codec?: string): boolean {
  return !!codec && LEGACY_VIDEO_CODECS.has(codec)
}

// Video codecs a mainstream browser plays straight from a <video> element.
// Everything else (HEVC, WMV, MPEG-4 part 2, VP6...) needs a live transcode,
// which is why the player asks the server for a prewarm when it opens such a
// file. Mirrors BROWSER_NATIVE_CODECS in server/routes/stream.ts.
export const BROWSER_NATIVE_VIDEO_CODECS = new Set([
  'h264', 'avc1', 'av1', 'vp8', 'vp9',
])

// True when the browser cannot be expected to play this file on its own.
export function needsTranscode(codec?: string): boolean {
  if (!codec) return false
  return !BROWSER_NATIVE_VIDEO_CODECS.has(codec.toLowerCase())
}

// A record/cache entry whose video no longer exists on disk. The list
// endpoint omits the absolute path (readable by every client); only the
// host-only cleanup preview still carries it.
export interface OrphanEntry {
  id: string
  name: string
  path?: string | null
  size: number | null
  kinds: string[]
}

// Reachability of one loaded folder, judged by the server when it last looked:
// 'offline' = path not present (drive unplugged), 'failed' = present but
// unreadable. Anything but 'online' means the library scan was incomplete.
export type ScanPathStatus = 'online' | 'offline' | 'failed'

export interface ScanPathHealth {
  path: string
  status: ScanPathStatus
  // Subfolders the last scan could not enumerate; > 0 means the listing is
  // incomplete even when the root folder answered.
  unreadableDirs: number
}

// Folder-level default metadata a user configures per scan path: new videos
// pick it up at scan time, existing ones through the explicit apply action.
export interface ScanPathDefault {
  country?: string
  scene?: string
  year?: number
  rating?: number
}

export interface ScanPathDefaultsResult {
  updated: number
  fields: { country: number; scene: number; year: number; rating: number }
}

// One folder's explicit scan. The total comes from a readdir-only pre-count, so
// a progress bar and an ETA can be shown even on the very first walk.
export interface ScanJobState {
  scanPath: string
  state: 'scanning' | 'done' | 'cancelled' | 'failed'
  dirsDone: number
  dirsTotal: number | null
  filesFound: number
  currentPath: string | null
  startedAt: number
  updatedAt: number
  finishedAt: number | null
  error: string | null
}

// Live state of the background transcode queue.
export interface ConvertQueueStatus {
  running: boolean
  current: { videoId: string; name: string; percent: number; speed: number | null; error: string | null } | null
  pending: Array<{ videoId: string; name: string }>
  // Conversions that failed and stay listed until a retry succeeds.
  failed: Array<{ videoId: string; name: string; reason: string; at: number }>
}

// Convert queue tuning surfaced in settings: 'auto' picks the first working
// hardware encoder, an explicit pick falls back to libx264 when unavailable.
export interface ConvertEncoderInfo {
  id: string
  label: string
  available?: boolean
}

export interface ConvertSettings {
  encoders: ConvertEncoderInfo[]
  encoder: string
  quality: number
  // How many quality tiers a LIVE transcode encodes on software (libx264):
  // 1 keeps the CPU bill at one realtime encode (no adaptive bitrate), 3 is
  // the full ladder. Hardware encoders always use the full ladder.
  softwareRungs: number
}

// Derived-cache census for the settings page and the rebuild action.
export interface CacheStats {
  caches: Record<string, { files: number; bytes: number }>
  videos: number
  // Capacity cap for the transcode caches (hls + remuxed) in bytes; 0 = unlimited.
  cacheLimitBytes: number
  // Capacity cap for the chapter-shot caches in bytes; 0 = unlimited.
  shotsCacheLimitBytes: number
  // Storage overview: the SQLite files (main + WAL/SHM), the sum of every
  // derived tier, and the data volume's free/total space when statfs works.
  databaseBytes: number
  derivedBytes: number
  disk: { freeBytes: number; totalBytes: number } | null
  // Pre-SQLite JSON files (app-data.json / library-snapshot.json, including the
  // `.imported-*` copies migration leaves behind). Removal is host-only.
  legacy: Array<{ name: string; bytes: number }>
}

export interface CacheEvictionResult {
  freedBytes: number
  evicted: string[]
}

export interface CacheRebuildProgress {
  running: boolean
  total: number
  done: number
  failed: number
  startedAt: number
  finishedAt: number | null
  // The run was cut off by a server restart; nothing is running now.
  interrupted?: boolean
}

// Live state of the background metadata prober that fills duration/
// resolution/codec for every video the lazy paths never touched.
export interface MetaBackfillStatus {
  running: boolean
  paused: boolean
  pending: number
  undecodable: number
  processed: number
  startedAt: number
  finishedAt: number | null
  lastError: string | null
}

// One candidate the online (TMDB) matcher proposes for a video. Nothing in
// this row has been written yet — the settings dialog is the confirmation step.
export interface OnlineMetadataProposal {
  videoId: string
  name: string
  currentTitle: string | null
  currentYear: number | null
  candidateTitle: string
  candidateYear: number | null
  candidateOriginalTitle: string | null
  providerId: string
  score: number
  reasons: string[]
  hasPoster: boolean
  durationSeconds: number | null
}

export interface OnlineMetadataFailure {
  videoId: string
  name: string
  error: string
}

// Pollable state of the two online-metadata jobs (match, then apply).
export interface OnlineMetadataStatus {
  configured: boolean
  phase: 'idle' | 'matching' | 'applying'
  match: {
    running: boolean
    cancelled: boolean
    total: number
    processed: number
    matched: number
    unmatched: number
    skipped: number
    failed: number
    startedAt: number
    finishedAt: number | null
    lastError: string | null
    failures: OnlineMetadataFailure[]
    proposals: number
  }
  apply: {
    running: boolean
    cancelled: boolean
    total: number
    processed: number
    applied: number
    skipped: number
    posters: number
    failed: number
    startedAt: number
    finishedAt: number | null
    failures: OnlineMetadataFailure[]
  }
}

// One snapshot of everything the server can actually fail on — the payload of
// GET /api/health. The endpoint answers 503 (with this full payload) while
// degraded, so clients read it through a wrapper that tolerates non-OK
// responses instead of the throwing request helper.
// Running build identity shown in Settings → About. `build` is null on a
// source checkout (only packaged installs ship build-info.json).
export interface AboutInfo {
  name: string
  version: string
  build: { version: string; commit: string; builtAt: string } | null
  runtime: { node: string; platform: string; arch: string }
  uptimeSeconds: number
  // False when VIDEOVAULT_UPDATE_CHECK=0: the button is hidden entirely.
  updateCheck: boolean
}

// Manual release check behind Settings → About.
export interface UpdateCheckResult {
  enabled: boolean
  current: string
  latest: string | null
  updateAvailable: boolean
  url: string | null
  checkedAt: number | null
  error?: string
}

export interface HealthStatus {
  status: 'ok' | 'degraded'
  uptimeSeconds: number
  database: { writable: boolean; error?: string; lastDiskFullAt: number | null }
  disk: { freeBytes: number; totalBytes: number } | null
  ffmpeg: { available: boolean }
  faceModels: { ready: boolean }
  scanPaths: { complete: boolean; total: number; unreachable: number }
  queues: { faces: FaceEngineStatus; metadata: MetaBackfillStatus }
}

// Live state of the on-the-fly HLS transcode ("transcode while playing") that
// backs playback of codecs the browser cannot decode.
// Directory listing behind the folder picker: drives at the root, then
// subdirectories level by level. The model-zip import picker asks the server
// to list .zip files too (`kind: 'zip'`); plain pickers only ever see `dir`.
export interface FolderListing {
  current: string | null
  parent: string | null
  entries: Array<{ name: string; path: string; kind: 'dir' | 'zip' }>
}

// Manual live-transcode tiers (each caches server-side in its own directory).
export type HlsQuality = '1080' | '720' | '480'

export interface HlsTranscodeStatus {
  running: boolean
  percent: number
  speed: number | null
  done?: boolean
  error?: string
}

// What the server did with a prewarm request: "started" means the encoder is
// already working on the file, the other reasons explain why it did not.
export interface HlsPrewarmResult {
  started: boolean
  reason: 'started' | 'running' | 'cached' | 'native' | 'busy' | 'unknown-codec' | 'missing'
  videoId: string
}

// One subtitle stream the player can turn on: a sidecar file next to the video
// or a text stream embedded in the container. `id` addresses the server-side
// WebVTT conversion endpoint.
export interface SubtitleTrack {
  id: string
  label: string
  language: string | null
  source: 'sidecar' | 'embedded'
  format: string
  default: boolean
}

// One OpenSubtitles search hit. fileId is what the download endpoint spends
// quota on; the release name is shown to help pick the right sync.
export interface OnlineSubtitleCandidate {
  fileId: number
  language: string
  release: string
  downloads: number
  hearingImpaired: boolean
}

export interface OnlineSubtitleLanguageOption {
  code: string
  label: string
}

export interface OnlineSubtitleSearch {
  configured: boolean
  results: OnlineSubtitleCandidate[]
  languages: OnlineSubtitleLanguageOption[]
}

// An embedded audio stream; `index` is the ordinal the HLS transcode maps.
export interface AudioTrackInfo {
  index: number
  label: string
  language: string | null
  codec: string
  channels: number | null
  default: boolean
}

export interface PlaybackTracks {
  subtitles: SubtitleTrack[]
  audio: AudioTrackInfo[]
}

// A video deleted to the Windows recycle bin, kept restorable in-app.
export interface TrashItem {
  videoId: string
  path: string
  name: string
  size: number
  deletedAt: number
}

export type VideoClassification = Pick<VideoMeta, 'resolution' | 'orientation' | 'durationCategory' | 'rating' | 'country' | 'scene' | 'person'>

export interface VideoFile {
  id: string
  name: string
  path: string
  size: number
  extension: string
  lastModified: number
  tagIds: string[]
  meta: VideoMeta
  watch: WatchState | null
}

export interface VideoDuplicatesResult {
  groups: string[][]
  generation: string
  scope: 'visible' | 'filtered' | 'all'
  libraryTotal: number
  running: boolean
  paused: boolean
  processed: number
  // Candidates in the submitted size groups, not necessarily the whole library.
  total: number
  failed: number
  // Unreadable for now (lock/permissions) and retried on the next run; kept
  // separate so a temporary lock never looks like a permanent failure.
  deferred: number
  // 0 compares whole files; N > 0 compares only the first N MB.
  prefixMb: number
}

export type VideoDuplicatesCheckRequest = { generation: string } & (
  | { videoIds: string[]; all?: never }
  | { all: true; videoIds?: never }
)

export interface VideoShot {
  index: number
  url: string
  time: number
}

export interface PersonNameEvidence {
  kind: 'filename' | 'subtitle' | 'providedText' | 'manualLabel'
  source: string
  excerpt: string
}

export interface PersonNameSuggestions {
  candidates: Array<{ name: string; evidence: PersonNameEvidence[] }>
  warnings: string[]
  scannedSources: number
}

export interface PersonNameConfirmation {
  name: string
  expectedPerson: string
  clusterId?: string
  expectedClusterName?: string
}

export interface PersonNameConfirmationResult {
  person: string
  persons: string[]
  cluster: { id: string; name: string } | null
}

export interface Tag {
  id: string
  name: string
  color: string
}

// Ordered manual list; item order is the playback order.
export interface CollectionItem {
  videoId: string
  addedAt: number
}

export interface Collection {
  id: string
  name: string
  createdAt: number
  items: CollectionItem[]
}

// Parsed from the filename; "key" groups episodes of the same show.
export interface SeriesInfo {
  key: string
  name: string
  season: number
  episode: number
}

export interface SeriesEpisode {
  video: VideoFile
  season: number
  episode: number
}

export interface SeriesGroup {
  key: string
  name: string
  episodes: SeriesEpisode[]
}

export interface AppData {
  tags: Tag[]
  videoTags: Record<string, string[]>
  videoMeta: Record<string, VideoMeta>
  countries: string[]
  scenes: string[]
  persons: string[]
  scanPaths: string[]
}

export interface VideoMigration {
  videoId: string
  oldId: string
  name: string
}

// A matching same-size file whose automatic pairing was refused because it
// appeared in a folder the library already knew (indistinguishable from a NAS
// two-end sync). Its previous identity's metadata is still stored server-side.
export interface MigrationRejection {
  path: string
  name: string
  oldPath: string
}

// Library-wide aggregates returned with the first page of /api/videos. The
// grid only holds one cursor window, so every counter the sidebar shows has
// to come from the server instead of from the rows currently in memory.
export interface LibraryCounts {
  total: number
  totalBytes: number
  totalDuration: number
  unknownDuration: number
  // Probe coverage per fact (rows whose meta carries duration/resolution/
  // codec); total minus these is what the aggregates cannot speak about yet.
  probed: { duration: number; resolution: number; codec: number }
  watched: number
  inProgress: number
  continueCount: number
  recentCount: number
  favoriteCount: number
  resolutionCounts: Record<string, number>
  orientationCounts: Record<string, number>
  ratingCounts: Record<number, number>
  durationCounts: Record<string, number>
  countryCounts: Record<string, number>
  sceneCounts: Record<string, number>
  personCounts: Record<string, number>
  tagCounts: Record<string, number>
  pathCounts: Record<string, number>
  yearCounts: Record<string, number>
  monthCounts: Record<string, number>
  codecCounts: Record<string, number>
  collectionCounts: Record<string, number>
  // Shows with at least two parsed episodes (S01E02-style names), counted over
  // the whole library so series navigation survives query-mode windows.
  seriesCounts: Array<{ key: string; name: string; count: number }>
}

// Passphrase-encrypted copy of the newest snapshot (off-site carry).
export interface EncryptedBackupResult {
  source: string
  encrypted: string
  dir: string
  sizeBytes: number
}

// Read-only restore drill: open the snapshot and run SQLite quick_check.
// A passphrase-protected snapshot waiting beside the plain ones.
export interface EncryptedBackupEntry {
  name: string
  createdAtMs: number
  sizeBytes: number
}

export interface BackupDrillResult {
  file: string
  ok: boolean
  quickCheck: string
  counts: Record<string, number>
  sizeBytes: number
  encrypted: boolean
}

// Database backup list entry + restore report (disaster recovery).
export interface DatabaseBackupEntry {
  name: string
  createdAtMs: number
  sizeBytes: number
  manifest: { createdAt: number; caches: Record<string, { files: number; bytes: number }> } | null
}

export interface CacheTierDiff {
  filesAtBackup: number
  bytesAtBackup: number
  filesNow: number
  bytesNow: number
  missingFiles: number
  missingBytes: number
}

export interface DatabaseRestoreResult {
  restoredFrom: string
  // Present when the restore came from an encrypted copy.
  encryptedSource?: string
  safetyBackup: string | null
  counts: Record<string, number>
  cacheDiff: Record<string, CacheTierDiff>
  missingTiers: string[]
}

export interface ScanResult {
  videos: VideoFile[]
  total: number
  // Present only in cursor mode (a cursor/limit request): null = no more rows.
  nextCursor?: string | null
  counts?: LibraryCounts
  migrations?: VideoMigration[]
  // Pairing refusals from this refresh; the old path keeps the metadata.
  migrationRejections?: MigrationRejection[]
}

export interface FaceClusterInfo {
  id: string
  name: string
  faceCount: number
  videoIds: string[]
  repFaceUrl: string
  // Which engine's vector space this group lives in: 'faceapi' for legacy
  // browser-era groups, the server engine id for everything new.
  engine?: string
  // True once any user action confirmed this group's identity (rename, name
  // application, merge target, faces moved in): anchored groups claim new
  // detections at a higher similarity bar and win over the plain best match.
  anchored?: boolean
}

export interface FacesResult {
  clusters: FaceClusterInfo[]
  processedVideoIds: string[]
}

// One detected face as listed by the per-cluster / per-video catalog
// endpoints that back the face management UI.
export interface FaceCatalogEntry {
  id: string
  videoId: string
  videoName: string | null
  clusterId: string
  clusterName: string
  thumbUrl: string
  engine: string
  createdAt: number
}

export interface FaceEngineStatus {
  engine: string
  model: {
    state: 'ready' | 'missing' | 'downloading' | 'error' | 'disabled'
    receivedBytes: number
    totalBytes: number
    error?: string
  }
  paused: boolean
  nightOnly: boolean
  nightWindow: { start: number; end: number }
  // Effective clustering bars and inference thread cap (after env override and
  // stored settings).
  thresholds: { joinSimilarity: number; anchorJoinSimilarity: number; reclusterSimilarity: number }
  threads: number
  scheduledHold: boolean
  running: boolean
  currentVideoId: string | null
  lastError: string | null
  pendingCount: number
  processedCount: number
  suppressedCount: number
  // Whole-library reanalysis job progress (null when no request was made).
  reanalysis: {
    running: boolean
    total: number
    completed: number
    failed: number
    startedAt: number | null
    finishedAt: number | null
    lastError: string | null
  } | null
}

export interface FaceRecommendation {
  clusterId: string
  name: string
  repFaceUrl: string
  distance: number
  videoCount: number
  // Which submitted descriptor drove this match — with several faces in one
  // frame the caller must bind the same face, not "the first one".
  descriptorIndex: number
}

export interface FaceMergePerson {
  id: string
  name: string
  faceCount: number
  videoCount: number
  faceUrls: string[]
}

// Server snapshots include all historical records, not just loaded folders.
export interface FaceMergeSnapshotPerson {
  id: string
  name: string
  faceUrl: string
  faceCount: number
  videoCount: number
  loadedFaceCount: number
  loadedVideoCount: number
}

export interface FaceMergeImpact {
  source: FaceMergeSnapshotPerson
  target: FaceMergeSnapshotPerson
  // Pair-only counts; repeated targets are measured before the entire batch.
  combinedFaceCount: number
  combinedVideoCount: number
}

export interface FaceMergePreview {
  token: string
  merges: FaceMergeImpact[]
  personUpdates: number
}

export interface FaceMergeHistoryEntry {
  id: string
  createdAt: number
  undoneAt: number | null
  merges: FaceMergeImpact[]
  personUpdates: number
  canUndo: boolean
  conflict: string | null
}

export interface FaceMergeSuggestion {
  left: FaceMergePerson
  right: FaceMergePerson
  distance: number
}

export interface FaceMergeSuggestionsResult {
  suggestions: FaceMergeSuggestion[]
  // Total qualifying pairs after exclusions; `suggestions` is one page of 20
  // starting at `offset`.
  total: number
  offset: number
  // True while the server's chunked background scan is still grinding for the
  // current face state; `suggestions`/`total` are then the previous snapshot.
  // The pairwise scan no longer blocks the API, but the fresh page only
  // arrives once the pass completes — poll until computing turns false.
  computing: boolean
}

export interface ClusterNameCandidate {
  name: string
  score: number
  inCluster: number
  inLibrary: number
}

export interface ClusterNameSuggestion {
  clusterId: string
  clusterName: string
  repFaceUrl: string
  faceCount: number
  videoCount: number
  confidence: 'high' | 'medium' | 'low'
  candidates: ClusterNameCandidate[]
}

export interface ClusterNameSuggestionsResult {
  suggestions: ClusterNameSuggestion[]
  total: number
}

// --- Orphan cleanup (single-face auto-named fragments) ---
// One orphan cluster matched to its best established target. `high` pairs
// clear the anchored-claim similarity bar; `name` pairs are weaker but the
// orphan video's filename carries the target's name; `review` pairs sit in
// the suggestion band and need a human decision.
export interface OrphanCleanupCandidate {
  orphanId: string
  orphanName: string
  faceUrl: string
  videoName: string
  targetId: string
  targetName: string
  targetFaceUrl: string
  targetFaceCount: number
  targetVideoCount: number
  similarity: number
  band: 'high' | 'name' | 'review'
}

export interface OrphanCleanupReport {
  totals: { orphans: number; mergeHigh: number; mergeName: number; review: number; unmatched: number }
  merges: OrphanCleanupCandidate[]
  review: OrphanCleanupCandidate[]
  // Cluster ids behind `totals.unmatched`, capped at 2000 — the purge batch size.
  unmatchedIds: string[]
}

export interface OrphanCleanupMergeResult {
  merged: number
  skipped: Array<{ orphanId: string; reason: string }>
}

export interface OrphanCleanupPurgeResult {
  purged: number
  skipped: Array<{ clusterId: string; reason: string }>
}

// The Manage UI's "possibly the same person" list for one cluster: other
// active groups of the server engine above the suggestion floor, closest first.
export interface SimilarClusterInfo {
  id: string
  name: string
  faceUrl: string
  faceCount: number
  videoCount: number
  similarity: number
  anchored: boolean
}

export interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
  // Machine-readable reason for failures the UI must handle differently, e.g.
  // screenshots that only the host machine can regenerate.
  code?: string
}

export function classifyResolution(w: number, h: number): Resolution {
  const longer = Math.max(w, h)
  if (longer >= 3840) return '4K'
  if (longer >= 2560) return '2K'
  if (longer >= 1920) return '1080p'
  if (longer >= 1280) return '720p'
  if (longer >= 640) return '480p'
  return 'other'
}

export function classifyOrientation(w: number, h: number): Orientation {
  if (w > h) return 'landscape'
  if (h > w) return 'portrait'
  return 'square'
}

export function classifyDuration(seconds: number): DurationCategory {
  const minutes = seconds / 60
  if (minutes < 1) return '<1min'
  if (minutes < 5) return '1-5min'
  if (minutes < 10) return '5-10min'
  if (minutes < 30) return '10-30min'
  if (minutes < 60) return '30-60min'
  return '>60min'
}

export const RESOLUTION_OPTIONS: Resolution[] = ['4K', '2K', '1080p', '720p', '480p', 'other']
export const ORIENTATION_OPTIONS: Orientation[] = ['landscape', 'portrait', 'square']
export const DURATION_OPTIONS: DurationCategory[] = ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min']

export const ORIENTATION_LABELS: Record<Orientation, string> = {
  landscape: 'Landscape',
  portrait: 'Portrait',
  square: 'Square',
}

export const DURATION_LABELS: Record<DurationCategory, string> = {
  '<1min': '< 1 min',
  '1-5min': '1 - 5 min',
  '5-10min': '5 - 10 min',
  '10-30min': '10 - 30 min',
  '30-60min': '30 - 60 min',
  '>60min': '> 60 min',
}

export const DEFAULT_COUNTRIES = [
  'China', 'USA', 'Japan', 'Korea', 'UK', 'France', 'Germany', 'India', 'Thailand', 'Other',
]

export const DEFAULT_SCENES = [
  'Daily', 'Travel', 'Sports', 'Music', 'Tutorial', 'Gaming', 'Food', 'Nature', 'City', 'Other',
]

export const DEFAULT_PERSONS = [
  'Other',
]

export type SortField = 'default' | 'duration' | 'size' | 'date' | 'rating'
export type SortDirection = 'asc' | 'desc'

export const SORT_OPTIONS: { value: SortField; label: string }[] = [
  { value: 'default', label: 'Default' },
  { value: 'duration', label: 'Duration' },
  { value: 'size', label: 'File Size' },
  { value: 'date', label: 'Date' },
  { value: 'rating', label: 'Rating' },
]

// Household member: a display name plus whether switching into it requires a
// PIN (the hash itself never leaves the server).
export interface ProfileInfo {
  id: string
  name: string
  hasPin: boolean
  position: number
}

// Saved search ("smart collection"): the /api/videos query parameters stored
// verbatim; membership is computed fresh on every open.
export interface SavedFilterInfo {
  id: string
  name: string
  criteria: Record<string, string>
  createdAt: number
  position: number
}
