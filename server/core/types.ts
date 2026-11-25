
// --- Data persistence ---

export interface Tag {
  id: string
  name: string
  color: string
}

export interface VideoMeta {
  width?: number
  height?: number
  resolution?: string
  orientation?: string
  duration?: number
  durationCategory?: string
  device?: string
  // Probed from the file (first video stream codec name); drives the legacy
  // codec badge and the remux/HLS decisions.
  codec?: string
  // Transient, never persisted: set at response time when the decode-failure
  // cache holds this video (ffmpeg could not read the source at all). Drives
  // the red CORRUPT badge on cards.
  undecodable?: boolean
  // Extended library metadata, edited on the player page.
  cast?: string[]
  studio?: string
  synopsis?: string
  favorite?: boolean
  // Free-text description parsed from or typed over the filename; search-only,
  // never shown in place of the file's name. null means "cleared".
  title?: string | null
  // Release year parsed from the filename or set via the folder template.
  year?: number | null
  rating: number
  // Where a non-zero rating came from: 'user' is a hand-set star, 'folder' was
  // filled from the scan path's default template. Absent means legacy data
  // written before the split — its 3-star values were reset to unrated by the
  // one-time provenance migration.
  ratingSource?: 'user' | 'folder'
  country: string
  scene: string
  person: string
  cover?: { version: number; shotIndex: number; shotVersion: number }
}

// Per-scan-path defaults a user configures once so a whole folder shares a
// country / scene / year / rating baseline. New videos pick them up at scan
// time; existing ones only through the explicit apply action, which fills
// blanks but never overwrites a value.
export interface ScanPathDefault {
  country?: string
  scene?: string
  year?: number
  rating?: number
}

export interface FaceRecord {
  id: string
  videoId: string
  clusterId: string
  descriptor: number[]
  createdAt: number
  // Which engine produced the descriptor: legacy browser records (128-d
  // face-api) predate the field and stay undefined; the server engine writes
  // its id explicitly. Faces only cluster within one engine's vector space.
  engine?: string
}

export interface FaceCluster {
  id: string
  name: string
  centroid: number[]
  faceIds: string[]
  createdAt: number
  engine?: string
  // True once any user action confirmed this cluster's identity (a rename, a
  // name application, a merge target, a face moved into it). Anchored clusters
  // claim new detections at a higher similarity bar but win over the plain
  // best match, because the user vouched for the identity.
  anchored?: boolean
}

// A face the user explicitly marked as a false positive. Its descriptor is
// remembered so automatic re-detection of the same video drops the same wrong
// detection (a logo, a poster face, a background extra) instead of re-adding it.
export interface SuppressedFace {
  id: string
  videoId: string
  descriptor: number[]
  engine?: string
  createdAt: number
}

// Ordered manual lists, independent from tags: the item order is the
// playback order, so it is stored explicitly instead of being derived.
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

export interface AppData {
  tags: Tag[]
  videoTags: Record<string, string[]>
  videoMeta: Record<string, VideoMeta>
  countries: string[]
  scenes: string[]
  persons: string[]
  scanPaths: string[]
  // Folder-level metadata templates keyed by scan path (see ScanPathDefault).
  scanPathDefaults?: Record<string, ScanPathDefault>
  // Convert queue tuning: 'auto' | 'libx264' | a probed hardware encoder id.
  convertEncoder?: string
  // libx264 CRF / hardware quality-equivalent; lower is better quality.
  convertQuality?: number
  // How many quality rungs a LIVE transcode encodes when it runs on software
  // (libx264): 1 (lowest CPU cost, no adaptive bitrate) … 3 (full ladder).
  // Hardware encoders ignore this — they encode the whole source-aware ladder.
  convertSoftwareRungs?: number
  // Capacity cap for the transcode caches (hls + remuxed) in bytes;
  // 0 disables eviction. Least-recently-used entries go first.
  cacheLimitBytes?: number
  // Capacity cap for the chapter-shot caches in bytes; 0 disables eviction.
  // Independent from cacheLimitBytes so transcode growth cannot eat shots.
  shotsCacheLimitBytes?: number
  // LAN DLNA announcements + MediaServer browsing (default on). Off stops the
  // SSDP heartbeat and answers the DLNA HTTP surface with 404.
  dlnaEnabled?: boolean
  faceProcessed: Record<string, boolean>
  faces: Record<string, FaceRecord>
  faceClusters: Record<string, FaceCluster>
  faceSuppressed: Record<string, SuppressedFace>
  // Keyed by `${profileId}:${videoId}` — every household member keeps their
  // own progress. The default profile's rows use the literal id 'default'.
  watchState: Record<string, WatchState>
  profiles: Profile[]
  // Keyed by `${profileId}:${videoId}` (see watchState).
  profileVideoMeta: Record<string, ProfileVideoMeta>
  collections: Collection[]
}

export interface WatchState {
  position: number
  duration: number
  watched: boolean
  lastPlayedAt: number
}

// A lightweight household member: a display name plus an optional numeric PIN.
// There is no account system — the chosen profile travels in a cookie and the
// only protection a profile can have is the PIN asked for when switching to it.
export interface Profile {
  id: string
  name: string
  // scrypt(salt:hash) of the switch PIN, same format as the access password.
  pinHash: string | null
  position: number
  createdAt: number
}

// The per-profile slice of video_meta: everything one household member sets
// about a video that another member may set differently. The base VideoMeta
// keeps the shared facts (probe results, folder defaults); these fields win
// over the base whenever present.
export interface ProfileVideoMeta {
  // Explicit user rating; 0 means "cleared by this profile" and hides the
  // folder's base rating, unlike an absent override.
  rating?: number
  favorite?: boolean
}

// One stored viewing session in the play_events table.
export interface PlayEventRow {
  videoId: string
  startedAt: number
  secondsWatched: number
}

export interface PlayStats {
  daily: Array<{ day: string; seconds: number; plays: number }>
  totals: { today: number; week: number; month: number; all: number; plays: number }
  top: Array<{ videoId: string; seconds: number; plays: number }>
}

export interface VideoInfo {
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