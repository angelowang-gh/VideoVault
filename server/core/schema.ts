// The declared SQLite shape, extracted verbatim from data.ts. openDatabase /
// migrateDatabase exec it, and the generic column migration derives the
// expected columns from this exact text — keep it the single source of truth.
export const DB_SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_tags (
  video_id TEXT PRIMARY KEY,
  tags TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_meta (
  video_id TEXT PRIMARY KEY,
  meta TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS face_processed (
  video_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  PRIMARY KEY (video_id, engine)
);
CREATE TABLE IF NOT EXISTS face_suppressed (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS faces (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  cluster_id TEXT NOT NULL,
  data TEXT NOT NULL
);
-- faces is the largest table (one row per detected face, 128-dim descriptors
-- in data). Video purge, rename-follow, backup erasure and cluster queries all
-- filter by video_id or cluster_id; without these they full-scan every row.
CREATE INDEX IF NOT EXISTS faces_video_idx ON faces (video_id);
CREATE INDEX IF NOT EXISTS faces_cluster_idx ON faces (cluster_id);
CREATE TABLE IF NOT EXISTS face_clusters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS face_merge_history (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS face_merge_history_created_idx ON face_merge_history (created_at DESC);
CREATE TABLE IF NOT EXISTS watch_state (
  profile_id TEXT NOT NULL DEFAULT 'default',
  video_id TEXT NOT NULL,
  position REAL NOT NULL,
  duration REAL NOT NULL,
  watched INTEGER NOT NULL,
  last_played_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, video_id)
);
CREATE TABLE IF NOT EXISTS play_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL,
  profile_id TEXT NOT NULL DEFAULT 'default',
  started_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  last_position REAL NOT NULL,
  seconds_watched REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS play_events_session_idx ON play_events (video_id, started_at);
-- The stats view filters by started_at alone; the session index cannot serve
-- that range because video_id is its leading column.
CREATE INDEX IF NOT EXISTS play_events_started_at_idx ON play_events (started_at);
CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_items (
  -- Collection membership is the one relation with its parent row living in
  -- the same database and never being rewritten by a library rescan, so it is
  -- the one place a real foreign key is both safe and useful. Video-scoped
  -- tables deliberately stay FK-free: the videos table is a scan snapshot that
  -- is deleted and rebuilt wholesale, and cascading from it would wipe faces
  -- and metadata on every rescan.
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (collection_id, video_id)
);
CREATE TABLE IF NOT EXISTS recently_deleted (
  video_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL,
  meta TEXT,
  tag_ids TEXT NOT NULL,
  watch TEXT,
  profile_meta TEXT,
  collection_ids TEXT NOT NULL,
  -- The $I file the Windows recycle bin wrote for it; null on rows that
  -- predate the column, on other platforms and on imported backups.
  recycle_record TEXT
);
CREATE TABLE IF NOT EXISTS library_snapshot (
  video_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS videos (
  scan_path TEXT NOT NULL,
  video_id TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  last_modified REAL NOT NULL,
  extension TEXT NOT NULL,
  PRIMARY KEY (scan_path, video_id)
);
-- One row per scanned path: its existence distinguishes "snapshotted but
-- empty folder" (serve []) from "never scanned" (fall back to a real walk).
CREATE TABLE IF NOT EXISTS scan_path_state (
  scan_path TEXT PRIMARY KEY,
  scanned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS duplicate_hashes (
  stat_key TEXT PRIMARY KEY,
  sample TEXT,
  full TEXT,
  updated_at INTEGER NOT NULL
);
-- Saved searches ("smart collections"): the criteria are the same URL query
-- parameters /api/videos accepts, stored verbatim. Membership is dynamic —
-- never materialized — so a saved filter always reflects the current library.
CREATE TABLE IF NOT EXISTS saved_filters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  criteria TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pin_hash TEXT,
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS profiles_position_idx ON profiles (position);
-- The per-profile rating/favorite slice. The base video_meta row keeps the
-- shared facts (probe results, folder defaults); a row here wins whenever it
-- exists. NULL rating means "cleared by this profile" and is distinct from
-- an absent row (no override at all).
CREATE TABLE IF NOT EXISTS profile_video_meta (
  profile_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  rating INTEGER,
  favorite INTEGER,
  PRIMARY KEY (profile_id, video_id)
);
`
