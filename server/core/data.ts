// The persistence facade. './data' stays the one import for every caller: it
// re-exports the shared state and lifecycle (data-core.ts) and the persist
// writers (one data-*.ts module per responsibility beside this file), and it
// owns the one statement that has to run last.
import { initializePersistence } from './data-core'

// Backup/snapshot surface keeps resolving from './data' for every existing
// importer; the implementations now live in data-backup.ts.
export { backupDatabaseFile, listDbBackups, listLegacyBackups, getBackupHealth, checkScheduledBackup,
  setDbBackupDir, resolveDbBackupDir, resolveDbBackupPath, resetBackupCheckGate, waitForPendingAutoBackup } from './data-backup'

export {
  DEFAULT_PROFILE_ID, watchKey, parseWatchKey, getWatchState, getProfileMeta, effectiveMeta,
  applyDataMigrations, DEFAULT_CACHE_LIMIT_BYTES, DEFAULT_SHOTS_CACHE_LIMIT_BYTES, looksLikeAppData, db,
  loadAllData, stopWalCheckpointTimer, closeDatabase, getLastDiskFullAt, getDatabaseHealth, persistSetting,
  readLegacyAppData, readLegacySnapshot, renameMigratedFile, loadData, defaultMeta, seedState, replaceState,
  getState, reloadData, execSql, selectSql, withDbTransaction, persistSettingScalar, getSettingValue,
} from './data-core'
// waitForPendingAutoBackup is re-exported from data-backup above (a duplicate
// export here would break the bundle build).
export { DB_FILE, DATA_DIR } from './paths'

// One module per responsibility beside this file. Each of them is evaluated
// before this module's body runs, so they must stay free of import-time work;
// every importer keeps resolving their names from './data'.
export {
  listDatabaseBackupsDetailed, registerBackgroundWriters, restoreDatabaseBackup, scrubVideoFromBackups,
  enableBackgroundBackupScrub, getBackupScrubStatus, queueBackupScrub,
} from './data-backup-restore'
export type {
  DatabaseBackupEntry, CacheTierDiff, DatabaseRestoreResult, BackgroundWriters,
} from './data-backup-restore'
export { collectCacheStats, collectCacheStatsFresh, peekCacheStats, resetCacheStatsMemo } from './data-cache-stats'
export { persistCollections } from './data-collections'
export { persistFaces, persistFaceMergeState, persistSuppressedFaces } from './data-faces'
export {
  persistScanSnapshot, loadScanSnapshot, purgeScanSnapshot, purgeScanSnapshotsExcept, saveLibrarySnapshot,
  readLibrarySnapshotRows, persistVideoMigration, persistVideoPurge, deleteSnapshotRow, purgeVideoProfileRows,
  hasProfileRowsForVideo,
} from './data-library-rows'
export type { ScanSnapshotEntry } from './data-library-rows'
export { scheduleSearchFtsSync, refreshSearchDocument, searchFtsVideoIds } from './data-search'
export {
  readSupplementalExport, ENGINE_SETTING_KEYS, readEngineSettings, persistAllData, persistDeletedRecord,
  deleteDeletedRow, stashDeletedVideo, getRecentlyDeleted, setRecentlyDeleted,
} from './data-supplemental'
export type { SupplementalExport, StashedWatch, StashedProfileMeta, DeletedVideoRecord } from './data-supplemental'
export {
  persistTags, persistVideoTags, persistDeletedTag, persistVideoMeta, persistProfileMeta, persistVideoMetas,
} from './data-video-meta'
export {
  persistWatchProgress, persistWatch, clearWatchRows, clearPlayEvents, recordPlayEvent, getPlayStats,
} from './data-watch'

// Last statement on purpose: open (or create, or restore) the database only
// after every module-level binding exists, so a fresh install cannot crash in
// the temporal dead zone of state declared further down.
initializePersistence()
