// Restore drill: prove a backup file is still usable without touching the
// live database. Opening a snapshot read-only and running SQLite's quick_check
// is the same first step the restore path performs, so a file that passes the
// drill can be restored after an actual disk failure.
import fs from 'fs'
import Database from 'better-sqlite3'

// Tables whose row counts an operator recognises. Missing tables are skipped:
// backups taken before a feature existed simply do not have them.
const COUNTED_TABLES = [
  'videos',
  'library_snapshot',
  'video_meta',
  'video_tags',
  'watch_state',
  'collections',
  'recently_deleted',
  'settings',
]

export interface BackupDrillResult {
  file: string
  ok: boolean
  // "ok" on success, otherwise SQLite's message. Shown verbatim to the user.
  quickCheck: string
  counts: Record<string, number>
  sizeBytes: number
}

export function drillBackupFile(filePath: string): BackupDrillResult {
  let sizeBytes = 0
  try { sizeBytes = fs.statSync(filePath).size } catch { /* reported as 0 */ }
  let db: Database.Database | null = null
  try {
    db = new Database(filePath, { readonly: true, fileMustExist: true })
    const rows = db.pragma('quick_check') as Array<Record<string, unknown>>
    const quickCheck = rows.map(row => String(Object.values(row)[0] ?? '')).join('; ') || 'unknown'
    const counts: Record<string, number> = {}
    for (const table of COUNTED_TABLES) {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count?: number } | undefined
        if (row && typeof row.count === 'number') counts[table] = row.count
      } catch { /* table did not exist when this backup was written */ }
    }
    return { file: filePath, ok: quickCheck === 'ok', quickCheck, counts, sizeBytes }
  } catch (err) {
    return {
      file: filePath,
      ok: false,
      quickCheck: err instanceof Error ? err.message : 'the backup cannot be opened',
      counts: {},
      sizeBytes,
    }
  } finally {
    try { db?.close() } catch { /* already closed by the failure */ }
  }
}
