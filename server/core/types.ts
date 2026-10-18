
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
  rating: number
  country: string
  scene: string
  person: string
  cover?: { version: number; shotIndex: number; shotVersion: number }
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
  // Convert queue tuning: 'auto' | 'libx264' | a probed hardware encoder id.
  convertEncoder?: string
  // libx264 CRF / hardware quality-equivalent; lower is better quality.
  convertQuality?: number
  // Capacity cap for the hls + remuxed derived caches in bytes; 0 disables
  // eviction. Least-recently-used entries go first.
  cacheLimitBytes?: number
  // LAN DLNA announcements + MediaServer browsing (default on). Off stops the
  // SSDP heartbeat and answers the DLNA HTTP surface with 404.
  dlnaEnabled?: boolean
  faceProcessed: Record<string, boolean>
  faces: Record<string, FaceRecord>
  faceClusters: Record<string, FaceCluster>
  faceSuppressed: Record<string, SuppressedFace>
  watchState: Record<string, WatchState>
  collections: Collection[]
}

export interface WatchState {
  position: number
  duration: number
  watched: boolean
  lastPlayedAt: number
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