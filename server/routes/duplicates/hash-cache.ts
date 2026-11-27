import { execSql, selectSql } from '../../core/data'

// --- Persisted duplicate-hash cache ---
// Extracted from duplicates.ts unchanged: the memory map, the write-behind
// queue and the startup load. The detection engine and the routes share these
// through the exported bindings; only this module touches duplicate_hashes.

// A large library can hold dozens of multi-GB same-size files; hashing every
// byte is the dominant cost. "Compare the first N MB" trades certainty for
// speed and, unlike the sample hash, still catches same-size files whose first
// bytes differ. 0 keeps the historical full-file comparison.
export const DUPLICATE_PREFIX_SETTING = 'duplicatesPrefixMb'
export const MAX_DUPLICATE_PREFIX_MB = 4096
export function normalizeDuplicatePrefixMb(value: unknown): number {
  const mb = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.min(MAX_DUPLICATE_PREFIX_MB, Math.max(0, mb))
}
export const duplicateHashes = new Map<string, { sample?: string; full?: string }>()
// Memory map is the hot cache; the database survives restarts so large
// libraries do not re-hash unchanged files after every relaunch. The key
// already encodes path + size + mtime/ctime + inode, which is exactly the
// invalidation rule: a changed file hashes to a new key.
export function lookupCachedHashes(key: string): { sample?: string; full?: string } | undefined {
  return duplicateHashes.get(key)
}

// Writes never happen during a request — duplicate detection is read-only.
// Queue them and flush on a slow idle timer plus process exit; a crash loses
// at most the queue, and re-hashing is the harmless fallback. A null entry is
// a tombstone deleting an untrustworthy row.
export const hashWriteQueue = new Map<string, { sample?: string; full?: string } | null>()
export function flushHashWrites(): void {
  if (hashWriteQueue.size === 0) return
  const entries = [...hashWriteQueue.entries()]
  hashWriteQueue.clear()
  try {
    for (const [key, entry] of entries) {
      if (entry === null) {
        execSql('DELETE FROM duplicate_hashes WHERE stat_key = ?', key)
        continue
      }
      execSql(
        `INSERT INTO duplicate_hashes (stat_key, sample, full, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(stat_key) DO UPDATE SET
           sample = COALESCE(excluded.sample, sample),
           full = COALESCE(excluded.full, full),
           updated_at = excluded.updated_at`,
        key, entry.sample ?? null, entry.full ?? null, Date.now())
    }
  } catch { /* persistence is best-effort; the memory cache still works */ }
}
const hashFlushTimer = setInterval(flushHashWrites, 30_000)
if (typeof hashFlushTimer.unref === 'function') hashFlushTimer.unref()
process.on('exit', flushHashWrites)

// Rows for files that changed or vanished are keyed by their old stat identity
// and never looked up again — drop them after 90 days of disuse. Both this and
// the startup load run once before any request, so check flows never touch the
// database: duplicate detection stays read-only end to end.
function primePersistedHashes(): void {
  try {
    const rows = selectSql<{ stat_key: string; sample: string | null; full: string | null }>(
      'SELECT stat_key, sample, full FROM duplicate_hashes')
    for (const row of rows) {
      if (!row.sample && !row.full) continue
      const entry: { sample?: string; full?: string } = {}
      if (row.sample) entry.sample = row.sample
      if (row.full) entry.full = row.full
      duplicateHashes.set(row.stat_key, entry)
    }
    execSql('DELETE FROM duplicate_hashes WHERE updated_at < ?', Date.now() - 90 * 24 * 60 * 60 * 1000)
  } catch { /* table missing on very old databases */ }
}
primePersistedHashes()
