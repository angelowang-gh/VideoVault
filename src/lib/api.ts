import { enqueueOfflineProgress } from './offline-progress'
import type { VideoFile, Tag, Collection, TrashItem, ApiResponse, ScanResult, VideoMeta, VideoClassification, VideoCover, VideoShot, WatchState, WatchHistoryEntry, VideoTagChanges, PlayStats, HlsQuality, CacheEvictionResult, FolderListing, FacesResult, FaceMergeSuggestionsResult, ClusterNameSuggestionsResult, PersonNameSuggestions, PersonNameConfirmation, PersonNameConfirmationResult, VideoDuplicatesResult, VideoDuplicatesCheckRequest, OrphanEntry, ScanPathHealth, ScanPathDefault, ScanPathDefaultsResult, ScanJobState, ConvertQueueStatus, ConvertSettings, CacheStats, CacheRebuildProgress, MetaBackfillStatus, OnlineMetadataProposal, OnlineMetadataStatus, HlsTranscodeStatus, HlsPrewarmResult, FaceCatalogEntry, FaceEngineStatus, HealthStatus, AboutInfo, UpdateCheckResult, EncryptedBackupResult, EncryptedBackupEntry, BackupDrillResult, OrphanCleanupReport, OrphanCleanupMergeResult, OrphanCleanupPurgeResult, SimilarClusterInfo, FaceMergePreview, FaceMergeHistoryEntry, DatabaseBackupEntry, DatabaseRestoreResult, PlaybackTracks, ProfileInfo, SavedFilterInfo, OnlineSubtitleSearch, ShareLink, CreatedShareLink, TagSuggestionResult, TagSuggestionApplyResult } from './types'

const BASE = '/api'

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) {
    super(message)
    this.name = 'ApiError'
  }
}

// Full import report. The server rejects individual malformed rows instead of
// failing the whole restore, so the UI must surface what did not make it.
export interface AppDataImportResult {
  counts: { tags: number; videos: number; faces: number; watchRecords: number }
  datasets: Record<string, number> | null
  backup: string | null
  dropped: { total: number; bySection: Record<string, number>; details: Array<{ section: string; key: string; reason: string }> }
  warning: string | null
}

// Read requests get a bounded lifetime: a dropped Wi-Fi link or a sleeping host
// used to leave the UI on a spinner forever. Mutations keep their own lifetime —
// restore/import/convert legitimately exceed any fixed cap — and a caller that
// passes its own signal always wins.
const DEFAULT_GET_TIMEOUT_MS = 15000

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const method = (options?.method ?? 'GET').toUpperCase()
  const signal = options?.signal ?? (method === 'GET' ? AbortSignal.timeout(DEFAULT_GET_TIMEOUT_MS) : undefined)
  const res = await fetch(BASE + url, {
    ...options,
    // X-VideoVault-Client is the write-side allowlist for requests that carry
    // no Origin header (see core/access.ts). A browser same-origin PUT usually
    // sends Origin too; the header keeps older clients and non-browser launchers
    // of this exact frontend working.
    headers: { 'Content-Type': 'application/json', 'X-VideoVault-Client': '1', ...(options?.headers ?? {}) },
    ...(signal ? { signal } : {}),
  })
  // Session expired (or another device signed in): the gate wants a login.
  if (res.status === 401) redirectToSignIn()
  const json: ApiResponse<T> = await res.json().catch(() => {
    throw new ApiError(`Request failed (${res.status})`, res.status)
  })
  const message = json.error || 'Request failed'
  // Host-only routes answer 403 on LAN devices; the server's wording is
  // internal, so every surface that catches this shows one actionable sentence
  // instead of "…only available to local clients".
  if (res.status === 403 && /only available to local clients/i.test(message)) {
    throw new ApiError('This action is only available on the host machine', res.status)
  }
  if (!res.ok || !json.success) throw new ApiError(message, res.status, json.code)
  return json.data as T
}

function redirectToSignIn(): never {
  const current = window.location.pathname + window.location.search
  window.location.replace(`/auth?next=${encodeURIComponent(current)}`)
  throw new ApiError('Redirecting to sign-in', 401)
}

// What the shots routes answer. `pending` (with no mode) is the host saying a
// capture pass is running: nothing to show yet, ask the read route again.
export interface VideoShotsResult {
  shots: VideoShot[]
  version: number
  mode: 'scene' | 'random' | null
  pending?: boolean
}

// A pass is one ffmpeg process seeking 36 times: seconds on a healthy disk,
// minutes on a slow one. Every poll is a cached read that spawns nothing.
const SHOTS_POLL_INTERVAL_MS = 1000
const SHOTS_POLL_LIMIT = 120

// Resolves once a set is there: the first answer, or a later one while the
// host keeps answering "pending". A 404 after a pending answer means the pass
// ended without writing a set — the source could not be decoded.
async function awaitVideoShots(videoId: string, first: Promise<VideoShotsResult>): Promise<VideoShotsResult> {
  let result = await first
  for (let polls = 0; result.pending; polls++) {
    if (polls >= SHOTS_POLL_LIMIT) {
      throw new ApiError('Screenshots are still being generated', 503, 'shots-generation-timeout')
    }
    await new Promise<void>(resolve => { setTimeout(resolve, SHOTS_POLL_INTERVAL_MS) })
    try {
      result = await request<VideoShotsResult>(`/videos/${videoId}/shots`)
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new ApiError('Screenshots could not be generated', 500, 'shots-generation-failed')
      }
      throw err
    }
  }
  return result
}

// --- Access password (/auth surface, outside the /api prefix) ---
// Which Host names this deployment answers as (the settings panel's
// "allowed hosts" display). Host-only endpoint: a LAN client gets 403.
export async function getAllowedHosts(): Promise<{ hosts: string[] }> {
  const res = await fetch(`${BASE}/access/allowed-hosts`, { headers: { 'Content-Type': 'application/json' } })
  const json: ApiResponse<{ hosts: string[] }> = await res.json().catch(() => {
    throw new ApiError(`Request failed (${res.status})`, res.status)
  })
  if (!json.success) throw new ApiError(json.error || 'Request failed', res.status)
  return json.data as { hosts: string[] }
}

export interface AuthStatus {
  enabled: boolean
  authenticated: boolean
  managerPasswordEnabled: boolean
  lanTrusted: boolean
  // The trust comes from VIDEOVAULT_TRUST_LAN and cannot be revoked in the app.
  lanTrustedByEnv: boolean
  bindLoopback: boolean
}

export async function getAuthStatus(): Promise<AuthStatus> {
  const res = await fetch('/auth/status')
  const json: ApiResponse<AuthStatus> = await res.json()
  if (!res.ok || !json.success) throw new ApiError(json.error || 'Request failed', res.status)
  return json.data as AuthStatus
}

// Host-only opt-in to the old open-LAN behaviour when no access password is
// set. The server persists the decision and moves its listener immediately.
export async function trustLan(): Promise<{ lanTrusted: boolean; bindLoopback: boolean; message: string }> {
  const res = await fetch('/auth/trust-lan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-VideoVault-Client': '1' },
    body: '{}',
  })
  const json: ApiResponse<{ lanTrusted: boolean; bindLoopback: boolean; message: string }> = await res.json()
  if (!res.ok || !json.success) throw new ApiError(json.error || 'Request failed', res.status)
  return json.data as { lanTrusted: boolean; bindLoopback: boolean; message: string }
}

// The reverse decision, host-only too: drops the stored trust, and with no
// password set the listener returns to 127.0.0.1 as soon as the answer has left.
export async function untrustLan(): Promise<{ lanTrusted: boolean; bindLoopback: boolean; message: string }> {
  const res = await fetch('/auth/untrust-lan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-VideoVault-Client': '1' },
    body: '{}',
  })
  const json: ApiResponse<{ lanTrusted: boolean; bindLoopback: boolean; message: string }> = await res.json()
  if (!res.ok || !json.success) throw new ApiError(json.error || 'Request failed', res.status)
  return json.data as { lanTrusted: boolean; bindLoopback: boolean; message: string }
}

// The manager password decides which LAN sign-ins may organize the library.
// Host-only, like the access password itself.
export async function setManagerPassword(password: string | null): Promise<{ managerPasswordEnabled: boolean; message: string }> {
  const res = await fetch('/auth/manager-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  const json: ApiResponse<{ managerPasswordEnabled: boolean; message: string }> = await res.json()
  if (!res.ok || !json.success) throw new ApiError(json.error || 'Request failed', res.status)
  return json.data as { managerPasswordEnabled: boolean; message: string }
}

export async function setAccessPassword(password: string): Promise<{ enabled: boolean; bindLoopback: boolean; message: string }> {
  const res = await fetch('/auth/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-VideoVault-Client': '1' },
    body: JSON.stringify({ password }),
  })
  const json: ApiResponse<{ enabled: boolean; bindLoopback: boolean; message: string }> = await res.json().catch(() => {
    throw new ApiError(`Request failed (${res.status})`, res.status)
  })
  if (!res.ok || !json.success) throw new ApiError(json.error || 'Request failed', res.status)
  return json.data as { enabled: boolean; bindLoopback: boolean; message: string }
}

export interface ProgressMeta {
  session: string
  seq: number
}

export const api = {
  getVideos: (page?: { cursor?: string; limit?: number; query?: Record<string, string> }) => {
    const params = new URLSearchParams()
    if (page?.cursor) params.set('cursor', page.cursor)
    if (page?.limit) params.set('limit', String(page.limit))
    for (const [key, value] of Object.entries(page?.query ?? {})) params.set(key, value)
    const query = params.toString()
    return request<ScanResult>(`/videos${query ? `?${query}` : ''}`)
  },
  getVideo: (videoId: string) => request<VideoFile>(`/videos/${videoId}`),
  // Server-wide similarity ranking for the player's up-next/overlay; the
  // client window list stays as the offline/failure fallback.
  getRecommendations: (videoId: string, limit?: number, signal?: AbortSignal) =>
    request<{ recommendations: VideoFile[] }>(`/videos/${encodeURIComponent(videoId)}/recommendations?limit=${limit ?? 15}`, { signal }).then(data => data.recommendations),
  // Exact ids, in the requested order. The player uses it to rebuild the
  // collection / series chain without depending on the loaded window.
  getVideosByIds: (ids: string[]) =>
    request<VideoFile[]>(`/videos/ids?ids=${encodeURIComponent(ids.join(','))}`),
  getLibraryVersion: (signal?: AbortSignal) => request<{ structureVersion: number; metaVersion: number; collectionsVersion: number; local: boolean; capability: ClientCapability; managerPasswordEnabled: boolean; hasPassword: boolean; dlnaEnabled: boolean; bindLoopback: boolean; lanTrusted: boolean }>('/library-version', { signal }),

  // --- Read-only share links (manager only) ---
  // The raw token comes back from createShareLink exactly once; the list only
  // carries ids/counters so settings can revoke without re-exposing the link.
  listShareLinks: (signal?: AbortSignal) => request<ShareLink[]>('/shares', { signal }),
  createShareLink: (videoId: string, expiresInDays: number, options?: { allowDownload?: boolean; password?: string }) =>
    request<CreatedShareLink>('/shares', { method: 'POST', body: JSON.stringify({ videoId, expiresInDays, ...options }) }),
  revokeShareLink: (id: string) =>
    request<{ id: string }>(`/shares/${encodeURIComponent(id)}`, { method: 'DELETE', body: '{}' }),

  // Rule-based tag suggestions. The preview is aggregate-only; apply recomputes
  // server-side and rejects names that no longer have a suggestion.
  getTagSuggestions: (signal?: AbortSignal) =>
    request<TagSuggestionResult>('/tags/suggestions', { signal }),
  applyTagSuggestions: (tags: string[]) =>
    request<TagSuggestionApplyResult>('/tags/suggestions/apply', {
      method: 'POST',
      body: JSON.stringify({ tags }),
    }),

  // --- Household profiles (watch progress / rating / favorite per member) ---
  getProfiles: (signal?: AbortSignal) => request<{ profiles: ProfileInfo[]; current: string }>('/profiles', { signal }),
  switchProfile: (id: string, pin?: string) =>
    request<{ current: string; name: string }>('/profiles/switch', { method: 'POST', body: JSON.stringify({ id, pin }) }),
  createProfile: (name: string) => request<ProfileInfo>('/profiles', { method: 'POST', body: JSON.stringify({ name }) }),
  renameProfile: (id: string, name: string) => request<ProfileInfo>(`/profiles/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  deleteProfile: (id: string) => request<{ id: string }>(`/profiles/${encodeURIComponent(id)}`, { method: 'DELETE', body: '{}' }),
  // Virtual directory tree over the library snapshot (readable by everyone).
  getLibraryDirs: (path: string, signal?: AbortSignal) =>
    request<{ parent: string | null; children: Array<{ name: string; path: string; count: number }> }>(`/library/dirs?path=${encodeURIComponent(path)}`, { signal }),
  // Resolve a confirmed duplicate group: keep one copy, merge the donors'
  // tags/ratings/favorites/watch progress into it, recycle the donors.
  resolveDuplicates: (payload: { keepVideoId: string; deleteVideoIds: string[]; migrate?: { tags?: boolean; rating?: boolean; favorite?: boolean; watch?: boolean } }) =>
    request<{ kept: string; deleted: string[]; keptFiles: Array<{ id: string; error: string }> }>('/video-duplicates/resolve', { method: 'POST', body: JSON.stringify(payload) }),

  // --- Saved searches (smart collections) ---
  getSavedFilters: (signal?: AbortSignal) => request<SavedFilterInfo[]>('/saved-filters', { signal }),
  createSavedFilter: (name: string, criteria: Record<string, string>) =>
    request<SavedFilterInfo>('/saved-filters', { method: 'POST', body: JSON.stringify({ name, criteria }) }),
  updateSavedFilter: (id: string, patch: { name?: string; criteria?: Record<string, string> }) =>
    request<SavedFilterInfo>(`/saved-filters/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteSavedFilter: (id: string) =>
    request<{ id: string }>(`/saved-filters/${encodeURIComponent(id)}`, { method: 'DELETE', body: '{}' }),

  // Upload (or replace) a sidecar subtitle next to the video. Manager-only.
  uploadSubtitle: (videoId: string, payload: { filename: string; contentBase64: string }) =>
    request<{ filename: string }>(`/videos/${encodeURIComponent(videoId)}/subtitles`, { method: 'POST', body: JSON.stringify(payload) }),
  setProfilePin: (id: string, pin: string | null) =>
    request<ProfileInfo>(`/profiles/${encodeURIComponent(id)}/pin`, { method: 'PUT', body: JSON.stringify({ pin }) }),

  getVideoMetaDelta: (since: number, signal?: AbortSignal) =>
    request<{ reset: boolean; metaVersion: number; videos: Array<{ id: string; meta: VideoMeta; tagIds: string[] }> }>(`/videos/meta-delta?since=${since}`, { signal }),
  getVideoDuplicates: (signal?: AbortSignal) => request<VideoDuplicatesResult>('/video-duplicates', { signal }),
  // Re-indexes the library and re-validates published groups server-side, then
  // answers the same snapshot shape. Host-only; a read must not do this work.
  refreshVideoDuplicates: (signal?: AbortSignal) => request<VideoDuplicatesResult>('/video-duplicates/refresh', {
    method: 'POST',
    signal,
  }),
  checkVideoDuplicates: (input: VideoDuplicatesCheckRequest, signal?: AbortSignal) => request<{ generation: string }>('/video-duplicates/check', {
    method: 'POST',
    body: JSON.stringify(input),
    signal,
  }),
  setVideoDuplicatesScope: (input: { generation: string; videoIds: string[]; resume?: true }, signal?: AbortSignal) =>
    request<{ generation: string; paused: boolean }>('/video-duplicates/scope', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    }),
  setVideoDuplicatesPaused: (paused: boolean, signal?: AbortSignal) => request<{ paused: boolean; prefixMb: number }>('/video-duplicates/state', {
    method: 'POST',
    body: JSON.stringify({ paused }),
    signal,
  }),
  setVideoDuplicatesPrefix: (prefixMb: number, signal?: AbortSignal) => request<{ paused: boolean; prefixMb: number }>('/video-duplicates/state', {
    method: 'POST',
    body: JSON.stringify({ prefixMb }),
    signal,
  }),
  revealVideoFile: (videoId: string) => request<null>(`/videos/${videoId}/reveal`, {
    method: 'POST',
    body: JSON.stringify({}),
  }),
  getRemuxProgress: (videoId: string) => request<{ running: boolean; percent: number; speed: number | null; done?: boolean; error?: string }>(`/videos/${videoId}/remux-progress`),
  // `quality` and `audio` are accepted for call-site compatibility but ignored:
  // the server encodes the whole ABR ladder and every audio rendition in one
  // run per video, so hls.js picks the level and the status just reports the
  // job. `?a=` stays on the wire for a page loaded before the upgrade.
  getHlsStatus: (videoId: string, _quality?: HlsQuality, audio = 0) => {
    const params = new URLSearchParams()
    if (audio > 0) params.set('a', String(audio))
    const query = params.toString()
    return request<HlsTranscodeStatus>(`/videos/${videoId}/hls-status${query ? `?${query}` : ''}`)
  },
  getPlaybackTracks: (videoId: string) => request<PlaybackTracks>(`/videos/${videoId}/tracks`),
  // Starts the live transcode ahead of the first viewer ("提前预转"). The
  // server decides whether it is needed: a browser-native codec, a finished
  // cache or a busy transcode slot all come back as "not started".
  prewarmHls: (videoId: string, codec?: string) => {
    const params = new URLSearchParams()
    if (codec) params.set('codec', codec)
    const query = params.toString()
    return request<HlsPrewarmResult>(`/videos/${videoId}/hls-prewarm${query ? `?${query}` : ''}`, {
      method: 'POST',
    })
  },
  searchOnlineSubtitles: (videoId: string, language: string) =>
    request<OnlineSubtitleSearch>(`/subtitles/online/search?videoId=${encodeURIComponent(videoId)}&language=${encodeURIComponent(language)}`),
  downloadOnlineSubtitle: (videoId: string, fileId: number, language: string) =>
    request<{ filename: string; language: string }>('/subtitles/online/download', {
      method: 'POST', body: JSON.stringify({ videoId, fileId, language }),
    }),
  convertVideo: (videoId: string) => request<{ started: boolean }>(`/videos/${videoId}/convert`, { method: 'POST', body: JSON.stringify({}) }),
  batchConvert: (videoIds: string[]) =>
    request<{ queued: number; skipped: Array<{ videoId: string; reason: string }> }>('/videos/batch-convert', {
      method: 'POST',
      body: JSON.stringify({ videoIds }),
    }),
  getConvertQueue: () => request<ConvertQueueStatus>('/videos/convert-queue'),
  getConvertSettings: (refresh = false) => request<ConvertSettings>(`/videos/convert-settings${refresh ? '?refresh=1' : ''}`),
  updateConvertSettings: (settings: { encoder: string; quality: number; softwareRungs?: number }) =>
    request<{ encoder: string; quality: number; softwareRungs: number }>('/videos/convert-settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  getCacheStats: () => request<CacheStats>('/library/cache-stats'),
  cleanupLegacyFiles: () =>
    request<{ removed: Array<{ name: string; bytes: number }>; freedBytes: number }>('/library/legacy-cleanup', {
      method: 'POST',
      body: '{}',
    }),
  getDbBackups: () => request<{ backups: DatabaseBackupEntry[]; encryptedBackups: EncryptedBackupEntry[]; backupDir: string }>('/library/db-backups'),
  createDbBackup: (): Promise<{ name: string; dir: string }> =>
    request<{ name: string; dir: string }>('/library/db-backups', { method: 'POST' }),
  createEncryptedDbBackup: (passphrase: string): Promise<EncryptedBackupResult> =>
    request<EncryptedBackupResult>('/library/db-backups/encrypted', { method: 'POST', body: JSON.stringify({ passphrase }) }),
  drillDbBackup: (payload: { name?: string; passphrase?: string } = {}): Promise<BackupDrillResult> =>
    request<BackupDrillResult>('/library/db-backups/drill', { method: 'POST', body: JSON.stringify(payload) }),
  restoreEncryptedDbBackup: (name: string, passphrase: string): Promise<DatabaseRestoreResult> =>
    request<DatabaseRestoreResult>('/library/db-backups/restore-encrypted', {
      method: 'POST', body: JSON.stringify({ name, passphrase }),
    }),

  restoreDbBackup: (name?: string) =>
    request<DatabaseRestoreResult>('/library/db-backups/restore', { method: 'POST', body: JSON.stringify(name ? { name } : {}) }),
  // The backup output directory: null reverts to the default data/ location.
  setDbBackupDir: (dir: string | null) =>
    request<{ backupDir: string }>('/library/db-backup-dir', { method: 'PUT', body: JSON.stringify({ dir }) }),
  updateCacheLimit: (limits: { limitBytes?: number; shotsLimitBytes?: number }) =>
    request<{ limitBytes: number; shotsLimitBytes: number }>('/library/cache-limit', { method: 'PUT', body: JSON.stringify(limits) }),
  evictCaches: () =>
    request<CacheEvictionResult>('/library/cache-evict', { method: 'POST', body: JSON.stringify({}) }),
  startCacheRebuild: () => request<{ started: boolean }>('/library/cache-rebuild', { method: 'POST', body: JSON.stringify({}) }),
  getCacheRebuildProgress: () => request<CacheRebuildProgress>('/library/cache-rebuild/progress'),
  getMetaBackfillStatus: () => request<MetaBackfillStatus>('/library/meta-backfill'),
  setMetaBackfillPaused: (paused: boolean) =>
    request<MetaBackfillStatus>('/library/meta-backfill/pause', {
      method: 'POST',
      body: JSON.stringify({ paused }),
    }),
  // Fills empty title/year/cast/studio/synopsis from Kodi-style NFO files and
  // copies sibling poster art into the cover slot. Never overwrites a set field.
  importLocalMetadata: () =>
    request<{ scanned: number; updated: number; posters: number }>('/library/metadata/import-local', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // Online enhancement (TMDB). Matching is a background job producing previews;
  // applying writes only empty fields and downloads the poster tiers.
  getOnlineMetadataStatus: () => request<OnlineMetadataStatus>('/library/metadata/online/status'),
  getOnlineMetadataProposals: () =>
    request<{ proposals: OnlineMetadataProposal[] }>('/library/metadata/online/proposals'),
  startOnlineMetadataMatch: () =>
    request<{ started: boolean; total?: number }>('/library/metadata/online/match', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  cancelOnlineMetadataJob: () =>
    request<{ cancelled: boolean }>('/library/metadata/online/cancel', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  applyOnlineMetadata: (videoIds: string[]) =>
    request<{ started: boolean; total?: number }>('/library/metadata/online/apply', {
      method: 'POST',
      body: JSON.stringify({ videoIds }),
    }),

  // Degraded still answers with the full payload (`success: true`, status 503),
  // so this bypasses request(), which throws on any non-OK response before the
  // caller could read the actual health signals.
  getAbout: () => request<AboutInfo>('/about'),

  checkForUpdate: () => request<UpdateCheckResult>('/update-check'),

  getHealth: async (): Promise<HealthStatus> => {
    const res = await fetch(`${BASE}/health`, { headers: { 'Content-Type': 'application/json' } })
    if (res.status === 401) redirectToSignIn()
    const json: ApiResponse<HealthStatus> = await res.json().catch(() => {
      throw new ApiError(`Request failed (${res.status})`, res.status)
    })
    if (!json.success) throw new ApiError(json.error || 'Request failed', res.status)
    return json.data as HealthStatus
  },

  updateVideoTags: (videoId: string, tagIds: string[]) =>
    request<{ id: string; tagIds: string[] }>(`/videos/${videoId}/tags`, {
      method: 'PUT',
      body: JSON.stringify({ tagIds }),
    }),

  // Increments, not a full set: the editor's tag list is a snapshot taken when
  // its dialog opened, so replaying it whole would erase tags another client
  // added in the meantime.
  updateVideoClassification: (videoId: string, tagChanges: VideoTagChanges, meta: Partial<VideoClassification>) =>
    request<{ id: string; tagIds: string[]; meta: VideoMeta }>(`/videos/${videoId}/classification`, {
      method: 'PUT',
      body: JSON.stringify({ ...tagChanges, meta }),
    }),

  updateVideoMeta: (videoId: string, meta: Partial<VideoMeta>) =>
    request<VideoMeta>(`/videos/${videoId}/meta`, {
      method: 'PUT',
      body: JSON.stringify(meta),
    }),

  batchUpdateMeta: (updates: Record<string, Partial<VideoMeta>>) =>
    request<void>('/videos/batch-meta', {
      method: 'POST',
      body: JSON.stringify({ updates }),
    }),

  batchUpdateTags: (videoIds: string[], mode: 'add' | 'replace', tagIds: string[]) =>
    request<{ updated: Record<string, string[]> }>('/videos/batch-tags', {
      method: 'POST',
      body: JSON.stringify({ videoIds, mode, tagIds }),
    }),

  // Batch delete moves to the recycle bin; `permanent` bypasses it after an
  // explicit client-side confirmation (the server refuses an overflowing bin
  // with 409 + code 'recycle-bin-full' instead of letting Windows pop its own
  // "permanently delete?" dialog mid-request). `permanentDeleted` lists files
  // Windows really destroyed (bin full/auto-eviction) that therefore got no
  // restorable record.
  deleteVideos: (videoIds: string[], options: { permanent?: boolean } = {}) =>
    request<{ deleted: string[]; kept: Array<{ id: string; error: string }>; permanent?: boolean; permanentDeleted?: Array<{ id: string; name: string }> }>('/videos/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ videoIds, ...(options.permanent ? { permanent: true } : {}) }),
    }),

  // Batch move is a background job: the POST answers 202 with a batch id (a
  // cross-drive copy of a multi-GB file must not hold one HTTP request open
  // for minutes) and the outcome arrives through the progress poll.
  startBatchMove: (videoIds: string[], targetPath: string) =>
    request<{ started: boolean; batchId: string }>('/videos/batch-move', {
      method: 'POST',
      body: JSON.stringify({ videoIds, targetPath }),
    }),

  pollBatchMoveProgress: (batchId: string) =>
    request<{
      state: 'moving' | 'migrating' | 'done' | 'failed'
      total: number
      movedCount: number
      current: string | null
      moved: Array<{ oldId: string; newId: string; name: string; path: string }>
      failed: Array<{ id: string; error: string }>
      error: string | null
    }>(`/videos/batch-move/progress?batchId=${encodeURIComponent(batchId)}`),

  // Scan path remap is a background job like batch move: 202 + progress poll.
  // A video not at the new location blocks the job (state 'blocked', nothing
  // changed) unless `force` says to remap the ones that are there.
  startScanPathRemap: (oldPrefix: string, newPrefix: string, force = false) =>
    request<{ started: boolean; jobId: string; total: number }>('/scan-paths/remap', {
      method: 'POST',
      body: JSON.stringify({ oldPrefix, newPrefix, force }),
    }),

  pollScanPathRemap: (jobId: string) =>
    request<{
      state: 'planning' | 'blocked' | 'migrating' | 'done' | 'failed'
      total: number
      migratedCount: number
      current: string | null
      unmatched: Array<{ path: string; name: string }>
      error: string | null
    }>(`/scan-paths/remap/progress?jobId=${encodeURIComponent(jobId)}`),

  // session + seq let the server drop a late report that would move progress
  // backwards; the response carries the authoritative state either way.
  saveProgress: (videoId: string, position: number, duration: number, meta?: ProgressMeta) =>
    request<WatchState | null>(`/videos/${videoId}/progress`, {
      method: 'PUT',
      body: JSON.stringify({ position, duration, playedAt: Date.now(), ...meta }),
    }),

  // Sent on page hide, where a regular request may be dropped. A failed hide
  // save has no retry left, but it must at least be visible instead of
  // rejecting an unobserved promise.
  saveProgressKeepalive: (videoId: string, position: number, duration: number, meta?: ProgressMeta) =>
    fetch(`${BASE}/videos/${videoId}/progress`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ position, duration, playedAt: Date.now(), ...meta }),
      keepalive: true,
    }).then(response => {
      if (!response.ok) throw new Error(`Progress save failed (${response.status})`)
    }).catch(err => {
      console.warn('[progress] final save on page hide failed:', err)
      // The page is going away and the network may be down: park the report
      // in the offline queue so the next online session replays it.
      enqueueOfflineProgress({ videoId, position, duration, playedAt: Date.now(), ...meta })
    }),

  setVideoWatched: (videoId: string, watched: boolean) =>
    request<WatchState | null>(`/videos/${videoId}/watched`, {
      method: 'PUT',
      body: JSON.stringify({ watched }),
    }),

  clearWatchHistory: () =>
    request<{ cleared: number }>('/watch-state/clear', { method: 'POST', body: JSON.stringify({}) }),

  // Statistics only: the session log goes away, resume positions and watched
  // flags stay. The destructive clear above is the one that removes those.
  clearWatchLog: () =>
    request<{ cleared: number }>('/watch-events/clear', { method: 'POST', body: JSON.stringify({}) }),

  getWatchStats: (days = 30) => request<PlayStats>(`/watch-stats?days=${days}`),

  // The whole-library play history (watch records + snapshot names), so the
  // History page is not bounded by the grid's paginated window.
  getWatchHistory: () => request<{ entries: WatchHistoryEntry[] }>('/watch-history'),

  // Downloads the full app-data through a temporary object URL.
  exportAppData: async (): Promise<{ filename: string; size: number }> => {
    const res = await fetch(`${BASE}/app-data/export`)
    if (!res.ok) throw new ApiError(`Export failed (HTTP ${res.status})`, res.status)
    const disposition = res.headers.get('Content-Disposition') || ''
    const match = /filename="([^"]+)"/.exec(disposition)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = match?.[1] ?? 'app-data.json'
    anchor.click()
    URL.revokeObjectURL(url)
    return { filename: anchor.download, size: blob.size }
  },

  // Host-only support bundle: logs + health + version, paths and credentials
  // already redacted server-side.
  exportDiagnostics: async (): Promise<{ filename: string; size: number }> => {
    const res = await fetch(`${BASE}/diagnostics/export`, { method: 'POST' })
    if (!res.ok) throw new ApiError(`Diagnostics export failed (HTTP ${res.status})`, res.status)
    const disposition = res.headers.get('Content-Disposition') || ''
    const match = /filename="([^"]+)"/.exec(disposition)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = match?.[1] ?? 'videovault-diagnostics.json'
    anchor.click()
    URL.revokeObjectURL(url)
    return { filename: anchor.download, size: blob.size }
  },

  // Client-side JSON sanity only; the server validates the structure before replacing.
  importAppData: async (file: File): Promise<AppDataImportResult> => {
    let payload: unknown
    try {
      payload = JSON.parse(await file.text())
    } catch {
      throw new ApiError('The file is not valid JSON', 400)
    }
    return request<AppDataImportResult>('/app-data/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  // Probing spawns ffmpeg and writes meta: a POST the server only honors for
  // local clients. Reading the already-probed value is the GET variant below.
  getVideoDevice: (videoId: string) =>
    request<{ device: string | null }>(`/videos/${videoId}/device`, { method: 'POST' }),

  // Cached-only read. Used when another machine already probed the file.
  getCachedVideoDevice: (videoId: string) =>
    request<{ device: string | null }>(`/videos/${videoId}/device`),

  getPersonNameSuggestions: (videoId: string, text: string) =>
    request<PersonNameSuggestions>(`/videos/${videoId}/name-suggestions`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),

  confirmPersonName: (videoId: string, confirmation: PersonNameConfirmation) =>
    request<PersonNameConfirmationResult>(`/videos/${videoId}/person-name`, {
      method: 'PUT',
      body: JSON.stringify(confirmation),
    }),

  setVideoCover: (videoId: string, shotIndex: number, shotVersion: number) =>
    request<VideoCover>(`/videos/${videoId}/cover`, {
      method: 'PUT',
      body: JSON.stringify({ shotIndex, shotVersion }),
    }),

  // Opening a video: the host asks its cache for the set and starts a capture
  // pass only when there is none. That request answers 202 at once and never
  // waits for the frames; the read route is polled until the set lands. A LAN
  // client only reads whatever the cache already holds.
  getVideoShots: (videoId: string): Promise<VideoShotsResult> =>
    awaitVideoShots(
      videoId,
      isLocalClient
        ? request<VideoShotsResult>(`/videos/${videoId}/shots/ensure`, { method: 'POST' })
        : request<VideoShotsResult>(`/videos/${videoId}/shots`),
    ),

  // Read-only: lists whatever the cache holds and never starts a pass. Hover
  // previews go through it, so browsing cannot queue ffmpeg work on the host.
  peekVideoShots: (videoId: string) => request<VideoShotsResult>(`/videos/${videoId}/shots`),

  regenerateVideoShots: (videoId: string) =>
    request<{ shots: VideoShot[]; version: number; mode: 'scene' | 'random' }>(`/videos/${videoId}/shots`, {
      method: 'POST',
    }),

  // Host-only ffmpeg pass; the card falls back to it when the image GET 404s.
  generateThumbnail: (videoId: string) =>
    request<{ generated: boolean }>(`/thumbnails/${videoId}/generate`, { method: 'POST' }),

  getTrash: () => request<{ items: TrashItem[] }>('/trash'),
  restoreFromTrash: (videoId: string) =>
    request<{ videoId: string; path: string; name: string }>(`/trash/${videoId}/restore`, { method: 'POST', body: JSON.stringify({}) }),
  discardTrashRecord: (videoId: string) =>
    request<void>(`/trash/${videoId}`, { method: 'DELETE' }),
  purgeTrashItem: (videoId: string, previewToken: string) =>
    request<{ purged: number; backupsScrubbed: number }>(`/trash/${videoId}/purge`, {
      method: 'POST',
      body: JSON.stringify({ previewToken }),
    }),
  getTrashPurgeImpact: (videoId: string) =>
    request<{ videoId: string; name: string; path: string; size: number; deletedAt: number; previewToken: string }>(
      `/trash/${videoId}/purge-impact`,
    ),
  revealTrashFolder: (videoId: string) =>
    request<null>(`/trash/${videoId}/reveal`, { method: 'POST', body: JSON.stringify({}) }),
  getOrphans: () => request<{ entries: OrphanEntry[]; scanHealth: { complete: boolean; paths: ScanPathHealth[] } }>('/library/orphans'),
  getScanHealth: () => request<{ complete: boolean; paths: ScanPathHealth[] }>('/library/scan-health'),
  cleanupOrphans: (ids: string[], previewToken: string) =>
    request<{ cleaned: number; backupsScrubbed: number }>('/library/orphans/cleanup', {
      method: 'POST',
      body: JSON.stringify({ ids, previewToken }),
    }),
  previewOrphanCleanup: (ids: string[]) =>
    request<{ targets: number; live: number; entries: OrphanEntry[]; previewToken: string }>('/library/orphans/cleanup/preview', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),

  getTags: () => request<Tag[]>('/tags'),
  createTag: (name: string, color: string) =>
    request<Tag>('/tags', { method: 'POST', body: JSON.stringify({ name, color }) }),
  updateTag: (id: string, name: string, color: string) =>
    request<Tag>(`/tags/${id}`, { method: 'PUT', body: JSON.stringify({ name, color }) }),
  // Deleting needs the scope the impact endpoint reported: it counts videos
  // across the whole library, not just the window the page has loaded.
  getTagImpact: (id: string) =>
    request<{ tag: Tag; affectedVideos: number; previewToken: string }>(`/tags/${id}/impact`),
  deleteTag: (id: string, previewToken: string) =>
    request<void>(`/tags/${id}`, { method: 'DELETE', body: JSON.stringify({ previewToken }) }),

  getCollections: () => request<Collection[]>('/collections'),
  createCollection: (name: string) =>
    request<Collection>('/collections', { method: 'POST', body: JSON.stringify({ name }) }),
  renameCollection: (id: string, name: string) =>
    request<Collection>(`/collections/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  getCollectionImpact: (id: string) =>
    request<{ id: string; name: string; itemCount: number; previewToken: string }>(`/collections/${id}/impact`),
  deleteCollection: (id: string, previewToken: string) =>
    request<{ id: string; name: string; itemCount: number }>(`/collections/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({ previewToken }),
    }),
  addToCollection: (id: string, videoIds: string[]) =>
    request<Collection>(`/collections/${id}/videos`, { method: 'POST', body: JSON.stringify({ videoIds }) }),
  removeFromCollection: (id: string, videoIds: string[]) =>
    request<Collection>(`/collections/${id}/videos`, { method: 'DELETE', body: JSON.stringify({ videoIds }) }),
  setCollectionOrder: (id: string, videoIds: string[]) =>
    request<Collection>(`/collections/${id}/videos`, { method: 'PUT', body: JSON.stringify({ videoIds }) }),

  getScanPaths: () => request<string[]>('/scan-paths'),
  // `files` makes the listing include that kind of file beside the folders —
  // the model-import picker browses for a .zip the same way it browses dirs.
  getBrowseDir: (path?: string, files?: 'zip') => {
    const params = new URLSearchParams()
    if (path) params.set('path', path)
    if (files) params.set('files', files)
    const query = params.toString()
    return request<FolderListing>(`/browse-dir${query ? `?${query}` : ''}`)
  },
  getLanAddresses: () => request<{ addresses: string[] }>('/lan-addresses'),
  // A cast receiver cannot carry the session cookie, so it gets a short-lived
  // token bound to this video instead.
  getCastToken: (videoId: string) =>
    request<{ token: string; expiresAt: number }>(`/videos/${encodeURIComponent(videoId)}/cast-token`, { method: 'POST' }),
  getDlnaSettings: () => request<{ enabled: boolean; profileId: string }>('/library/dlna'),
  // Whether the Cast sender writes the receiver's position back to the
  // library. Read by the player (it decides whether to poll), written from
  // Settings → LAN Sharing next to the DLNA caveat.
  getCastProgress: () => request<{ enabled: boolean }>('/library/cast-progress'),
  setCastProgress: (enabled: boolean) =>
    request<{ enabled: boolean }>('/library/cast-progress', {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  // DLNA has no way to pick a household member, so the host fixes which
  // profile's watch state and favorites the TV sees.
  setDlnaEnabled: (enabled: boolean, profileId?: string) =>
    request<{ enabled: boolean; profileId: string }>('/library/dlna', {
      method: 'PUT',
      body: JSON.stringify(profileId === undefined ? { enabled } : { enabled, profileId }),
    }),
  addScanPath: (path: string) =>
    request<string[]>('/scan-paths', { method: 'POST', body: JSON.stringify({ path }) }),
  removeScanPath: (path: string) =>
    request<string[]>('/scan-paths', { method: 'DELETE', body: JSON.stringify({ path }) }),
  getScanProgress: () =>
    request<{ jobs: ScanJobState[] }>('/library/scan-progress'),
  startScan: () =>
    request<{ started: number; jobs: ScanJobState[] }>('/library/scan', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  cancelScan: (scanPath?: string) =>
    request<{ cancelled: string[] }>('/library/scan/cancel', {
      method: 'POST',
      body: JSON.stringify(scanPath ? { scanPath } : {}),
    }),
  getScanPathDefaults: () =>
    request<Record<string, ScanPathDefault>>('/scan-paths/defaults'),
  updateScanPathDefaults: (path: string, defaults: ScanPathDefault | null) =>
    request<{ path: string; defaults: ScanPathDefault | null }>('/scan-paths/defaults', {
      method: 'PUT',
      body: JSON.stringify({ path, defaults }),
    }),
  applyScanPathDefaults: (path: string) =>
    request<ScanPathDefaultsResult>('/scan-paths/apply-defaults', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),

  getCountries: () => request<string[]>('/countries'),
  updateCountries: (countries: string[]) =>
    request<string[]>('/countries', { method: 'PUT', body: JSON.stringify({ countries }) }),
  getScenes: () => request<string[]>('/scenes'),
  updateScenes: (scenes: string[]) =>
    request<string[]>('/scenes', { method: 'PUT', body: JSON.stringify({ scenes }) }),
  getPersons: () => request<string[]>('/persons'),
  updatePersons: (persons: string[]) =>
    request<string[]>('/persons', { method: 'PUT', body: JSON.stringify({ persons }) }),

  getFaces: () => request<FacesResult>('/faces'),
  renameFaceCluster: (id: string, name: string) =>
    request<void>(`/face-clusters/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  deleteFaceCluster: (id: string, previewToken: string) =>
    request<void>(`/face-clusters/${id}`, { method: 'DELETE', body: JSON.stringify({ previewToken }) }),
  getFaceClusterDeleteImpact: (id: string) =>
    request<{ id: string; name: string; faces: number; videos: number; previewToken: string }>(
      `/face-clusters/${id}/delete-impact`,
    ),
  getFaceMergeSuggestions: (offset = 0) =>
    request<FaceMergeSuggestionsResult>(`/face-clusters/merge-suggestions?offset=${offset}`),
  excludeMergeSuggestion: (leftId: string, rightId: string) =>
    request<{ pairKey: string; excluded: number }>('/face-clusters/merge-suggestions/exclude', {
      method: 'POST',
      body: JSON.stringify({ leftId, rightId }),
    }),
  getClusterNameSuggestions: () => request<ClusterNameSuggestionsResult>('/face-clusters/name-suggestions'),
  previewClusterName: (clusterId: string, name: string, expectedClusterName: string) =>
    request<FaceMergePreview>(`/face-clusters/${clusterId}/apply-name/preview`, {
      method: 'PUT',
      body: JSON.stringify({ name, expectedClusterName }),
    }),
  applyClusterName: (clusterId: string, name: string, expectedClusterName: string, previewToken?: string) =>
    request<{ cluster: { id: string; name: string }; videos: number; merged?: boolean }>(`/face-clusters/${clusterId}/apply-name`, {
      method: 'PUT',
      body: JSON.stringify({ name, expectedClusterName, previewToken }),
    }),
  previewFaceMerge: (sourceId: string, targetId: string) =>
    request<FaceMergePreview>('/face-clusters/merge/preview', { method: 'POST', body: JSON.stringify({ sourceId, targetId }) }),
  mergeFaceClusters: (sourceId: string, targetId: string, previewToken: string) =>
    request<void>('/face-clusters/merge', { method: 'POST', body: JSON.stringify({ sourceId, targetId, previewToken }) }),
  getFaceMergeHistory: (offset = 0) =>
    request<{ records: FaceMergeHistoryEntry[]; hasMore: boolean }>(`/face-clusters/merge-history?offset=${offset}`),
  undoFaceMerge: (id: string) =>
    request<{ id: string }>(`/face-clusters/merge-history/${encodeURIComponent(id)}/undo`, { method: 'POST', body: JSON.stringify({}) }),
  getSimilarClusters: (clusterId: string) =>
    request<{ clusters: SimilarClusterInfo[] }>(`/face-clusters/${clusterId}/similar`),
  getOrphanCleanup: () =>
    request<OrphanCleanupReport>('/faces/orphan-cleanup'),
  previewOrphanMerge: (pairs: Array<{ orphanId: string; targetId: string }>) =>
    request<FaceMergePreview>('/faces/orphan-cleanup/merge/preview', {
      method: 'POST',
      body: JSON.stringify({ pairs }),
    }),
  mergeOrphans: (pairs: Array<{ orphanId: string; targetId: string }>, previewToken: string) =>
    request<OrphanCleanupMergeResult>('/faces/orphan-cleanup/merge', {
      method: 'POST',
      body: JSON.stringify({ pairs, previewToken }),
    }),
  purgeOrphans: (clusterIds: string[], previewToken: string) =>
    request<OrphanCleanupPurgeResult>('/faces/orphan-cleanup/purge', {
      method: 'POST',
      body: JSON.stringify({ clusterIds, previewToken }),
    }),
  previewOrphanPurge: (clusterIds: string[]) =>
    request<{ ids: string[]; clusters: number; faces: number; skipped: Array<{ clusterId: string; reason: string }>; previewToken: string }>(
      '/faces/orphan-cleanup/purge/preview',
      { method: 'POST', body: JSON.stringify({ clusterIds }) },
    ),

  // --- Server-side face engine (detection never runs in the browser) ---
  getFaceEngineStatus: () => request<FaceEngineStatus>('/faces/engine/status'),
  // The explicit model download: nothing downloads until this is called.
  downloadFaceModel: () => request<FaceEngineStatus>('/faces/engine/model-download', { method: 'POST', body: JSON.stringify({}) }),
  // Weights from a buffalo_l.zip already on the server's disks, for machines
  // without a route to GitHub.
  importFaceModel: (path: string) =>
    request<FaceEngineStatus>('/faces/engine/model-import', { method: 'POST', body: JSON.stringify({ path }) }),
  setFaceEnginePaused: (paused: boolean) =>
    request<FaceEngineStatus>('/faces/engine/pause', { method: 'POST', body: JSON.stringify({ paused }) }),
  // One round trip for the panel's pipeline controls; `paused` is required by
  // the endpoint and must echo the current value so a schedule tweak never
  // silently resumes a manually paused pipeline.
  setFaceEngineConfig: (config: {
    paused: boolean; nightOnly: boolean; nightStart?: number; nightEnd?: number
    joinSimilarity?: number; anchorJoinSimilarity?: number; reclusterSimilarity?: number
    /** null restores the automatic half-core cap. */
    threads?: number | null
  }) =>
    request<FaceEngineStatus>('/faces/engine/pause', { method: 'POST', body: JSON.stringify(config) }),
  reanalyzeFaces: (videoIds?: string[]) =>
    request<{ queued: number }>('/faces/engine/reanalyze', {
      method: 'POST',
      body: JSON.stringify(videoIds ? { videoIds } : {}),
    }),
  getClusterFaces: (id: string) =>
    request<{ faces: FaceCatalogEntry[]; engine: string }>(`/face-clusters/${id}/faces`),
  getVideoFaces: (videoId: string) =>
    request<{ faces: FaceCatalogEntry[] }>(`/videos/${videoId}/faces`),
  moveFaces: (faceIds: string[], target: { clusterId?: string; newClusterName?: string }) =>
    request<{ moved: number; clusterId: string; name: string }>('/faces/move', {
      method: 'POST',
      body: JSON.stringify({ faceIds, ...target }),
    }),
  deleteFace: (faceId: string, suppress: boolean, previewToken: string) =>
    request<{ suppressed: boolean }>(
      `/faces/${faceId}?suppress=${suppress ? 1 : 0}`,
      { method: 'DELETE', body: JSON.stringify({ previewToken }) },
    ),
  getFaceDeleteImpact: (faceId: string, suppress = true) =>
    request<{ faceId: string; videoId: string; clusterId: string; clusterName: string; suppress: boolean; previewToken: string }>(
      `/faces/${faceId}/delete-impact?suppress=${suppress ? 1 : 0}`,
    ),
}

export function getVideoStreamUrl(videoId: string): string {
  return `/video-stream/${videoId}`
}

// Subtitle tracks plus embedded audio streams, read once per player open.
export function getPlaybackTracksUrl(videoId: string): string {
  return `/api/videos/${videoId}/tracks`
}

// The WebVTT rendition of one subtitle track (converted server-side on demand).
export function getSubtitleUrl(videoId: string, trackId: string): string {
  return `/api/videos/${videoId}/subtitles/${trackId}.vtt`
}

// The on-the-fly transcode stream for codecs the browser cannot decode. The
// first fetch of the master playlist starts the transcode server-side, so
// opening this URL is what kicks the conversion off. The master lists every
// tier and every audio rendition (one shared run per video), which is what makes
// playback adaptive and audio switching a level switch rather than a reload.
// The `audio` argument is kept for call-site compatibility (`?a=` is ignored by
// the server now that the master carries the rendition group).
export function getHlsManifestUrl(videoId: string, audio = 0): string {
  return `/video-stream/${videoId}/hls/master.m3u8${audio > 0 ? `?a=${audio}` : ''}`
}

// Whether the app itself runs on the machine that hosts the server. On the
// host, "open in system player" asks the server to launch its default player;
// on a LAN device that makes no sense — the device's own player is handed the
// video stream instead.
//
// The server decides: a hostname equals 'localhost' only when the browser used
// that name, so the host reaching its own UI through a LAN address was treated
// as remote. main.tsx applies the verdict from /api/library-version before the
// first render; until then nothing host-only is shown.
// `capability` drives the viewer/manager matrix on top: read-only clients hide
// every library-organizing control instead of tripping 403s.
export type ClientCapability = 'viewer' | 'manager' | 'host'
// Security posture as the server sees it: feeds the settings-page status card
// and the first-run banner (an open instance on every interface is the one
// configuration the UI must surface loudly).
export interface ClientSecurity {
  hasPassword: boolean
  dlnaEnabled: boolean
  bindLoopback: boolean
  // True when the LAN was opened explicitly (UI opt-in or VIDEOVAULT_TRUST_LAN)
  // without an access password.
  lanTrusted: boolean
}
export let isLocalClient = false
export let clientCapability: ClientCapability = 'viewer'
export let clientSecurity: ClientSecurity = { hasPassword: false, dlnaEnabled: false, bindLoopback: false, lanTrusted: false }
export function applyClientContext(
  local: boolean,
  capability: ClientCapability = local ? 'host' : 'viewer',
  security?: Partial<ClientSecurity>,
): void {
  isLocalClient = local
  clientCapability = capability
  clientSecurity = { ...clientSecurity, ...(security ?? {}) }
}

// Library-organizing controls (batch edits, collections, tags, duplicates,
// face management) exist for manager-and-above sessions only.
export function canManage(): boolean {
  return clientCapability === 'manager' || clientCapability === 'host'
}

// Used only when the startup status call fails: same-host browsing through a
// loopback name is still a safe guess, and rendering without any context would
// hide every host-only control for the rest of the session.
export function guessLocalClient(): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
  } catch {
    return false
  }
}

export function getThumbnailUrl(videoId: string, coverVersion?: number): string {
  return `/api/thumbnails/${videoId}${coverVersion ? `?v=${coverVersion}` : ''}`
}

export type { VideoFile, Tag }