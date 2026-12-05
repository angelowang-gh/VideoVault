// The FTS5 search prefilter and the index maintenance that keeps it in step
// with the metadata rows, split out of data.ts. Importers keep resolving the
// exported names from './data'.
import type Database from 'better-sqlite3'
import type { VideoMeta } from './types'
import { getPinyinKeys } from '../../src/lib/pinyin'
import { db, data, defaultMeta } from './data-core'

// --- FTS5 search prefilter ---
// The search predicate used to walk every row's lowercased haystack on each
// keystroke. That is fine for thousands of videos and painful at tens of
// thousands with mixed titles, tags and people. A trigram FTS5 table answers
// the free-text part in SQL, and the in-memory predicate still runs over the
// surviving ids, so ranking/semantics stay identical.
//
// The index is maintained incrementally: a meta/tag edit rewrites one document
// on the spot, while scans and tag renames queue a background reconciliation
// that only writes rows whose body actually changed. Queries never wait for it
// — a not-ready index returns null and the in-memory haystack answers instead.
// Pinyin keys are indexed too: without them an ASCII query would silently lose
// the pinyin matches the haystack path provides.
let ftsSchemaDb: Database.Database | null = null
let ftsReady = false
let ftsSyncing = false
let ftsSyncQueued = false

function openFtsSchema(): boolean {
  if (ftsSchemaDb === db) return true
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(video_id UNINDEXED, body, tokenize='trigram');")
    ftsSchemaDb = db
    ftsReady = false
    return true
  } catch {
    // An older SQLite without the trigram tokenizer must keep the old path.
    return false
  }
}

// Any library write that can change a document body (scan, rename, tag rename,
// restore) calls this. The actual work runs in a later tick so an HTTP request
// never pays for a whole-library pass.
export function scheduleSearchFtsSync(): void {
  if (!openFtsSchema()) return
  ftsReady = false
  // A write that lands while a pass is running must not be lost: queue one
  // more pass instead of dropping the invalidation (the running pass may have
  // already written that document).
  if (ftsSyncing) { ftsSyncQueued = true; return }
  if (ftsSyncQueued) return
  ftsSyncQueued = true
  setImmediate(() => {
    ftsSyncQueued = false
    runSearchFtsSync()
  })
}

// Documents per tick. A whole-library pass over tens of thousands of rows used
// to run as one synchronous block, stalling every request (and every playing
// video's segment response) for the duration. Slicing keeps the event loop
// responsive; searches simply keep using the in-memory haystack until the last
// slice flips ftsReady.
const FTS_SYNC_CHUNK = 400

function runSearchFtsSync(): void {
  if (!openFtsSchema()) return
  ftsSyncing = true
  const finish = (ok: boolean) => {
    ftsReady = ok
    ftsSyncing = false
    // Re-run when a write arrived mid-pass; the completed pass may predate it.
    if (ftsSyncQueued) {
      ftsSyncQueued = false
      setImmediate(runSearchFtsSync)
    }
  }
  let rows: Array<{ video_id: string; name: string }>
  let existing: Map<string, string>
  let remove: Database.Statement
  let insert: Database.Statement
  const tagNames: Record<string, string> = {}
  try {
    for (const tag of data.tags) tagNames[tag.id] = tag.name
    rows = db.prepare('SELECT DISTINCT video_id, name FROM videos').all() as Array<{ video_id: string; name: string }>
    existing = new Map(
      (db.prepare('SELECT video_id, body FROM search_fts').all() as Array<{ video_id: string; body: string }>)
        .map(row => [row.video_id, row.body] as const),
    )
    remove = db.prepare('DELETE FROM search_fts WHERE video_id = ?')
    insert = db.prepare('INSERT INTO search_fts (video_id, body) VALUES (?, ?)')
  } catch {
    finish(false)
    return
  }
  let index = 0
  const step = () => {
    try {
      const end = Math.min(index + FTS_SYNC_CHUNK, rows.length)
      const write = db.transaction(() => {
        for (; index < end; index++) {
          const row = rows[index]
          const meta = data.videoMeta[row.video_id] || defaultMeta
          const names = (data.videoTags[row.video_id] || []).map(id => tagNames[id]).filter(Boolean)
          const body = searchFtsBody(row.name, meta, names)
          // Unchanged documents are left alone: a scan that renamed one file
          // must not rewrite the whole index.
          if (existing.get(row.video_id) === body) {
            existing.delete(row.video_id)
            continue
          }
          remove.run(row.video_id)
          insert.run(row.video_id, body)
          existing.delete(row.video_id)
        }
      })
      write()
    } catch {
      finish(false)
      return
    }
    if (index < rows.length) {
      setImmediate(step)
      return
    }
    try {
      // Whatever the library no longer contains has to leave the index too.
      const stale = [...existing.keys()]
      if (stale.length > 0) {
        const purge = db.transaction(() => { for (const videoId of stale) remove.run(videoId) })
        purge()
      }
      finish(true)
    } catch {
      finish(false)
    }
  }
  step()
}

// One video changed: rewrite just its document. Falls back to the background
// pass when the index is not ready yet, so a burst of probe results cannot
// interleave a thousand single-row transactions with a full sync.
export function refreshSearchDocument(videoId: string): void {
  if (!openFtsSchema()) return
  if (!ftsReady) { scheduleSearchFtsSync(); return }
  try {
    const row = db.prepare('SELECT name FROM videos WHERE video_id = ? LIMIT 1').get(videoId) as { name: string } | undefined
    db.prepare('DELETE FROM search_fts WHERE video_id = ?').run(videoId)
    if (!row) return
    const tagNames: Record<string, string> = {}
    for (const tag of data.tags) tagNames[tag.id] = tag.name
    const meta = data.videoMeta[videoId] || defaultMeta
    const names = (data.videoTags[videoId] || []).map(id => tagNames[id]).filter(Boolean)
    db.prepare('INSERT INTO search_fts (video_id, body) VALUES (?, ?)').run(videoId, searchFtsBody(row.name, meta, names))
  } catch {
    ftsReady = false
    scheduleSearchFtsSync()
  }
}

function searchFtsBody(name: string, meta: VideoMeta, tagNames: string[]): string {
  const keys = [getPinyinKeys(name)]
  if (meta.title) keys.push(getPinyinKeys(meta.title))
  if (meta.person) keys.push(getPinyinKeys(meta.person))
  return [
    name,
    meta.title ?? '',
    meta.year ? String(meta.year) : '',
    ...(meta.cast ?? []),
    meta.studio ?? '',
    meta.synopsis ?? '',
    meta.person ?? '', meta.country ?? '', meta.scene ?? '', meta.device ?? '',
    ...tagNames,
    ...keys.flatMap(pair => [pair.full, pair.initials]),
  ].filter(Boolean).join('\n').toLowerCase()
}

// Returns the ids that contain every term, or null when the query must stay on
// the in-memory path (short terms, FTS unavailable, index still catching up).
// Callers must treat null as "no prefilter", never as "no matches".
export function searchFtsVideoIds(terms: string[]): Set<string> | null {
  // Trigram tokens are three characters wide; one- and two-character queries
  // cannot be indexed and fall back unchanged.
  if (terms.length === 0 || terms.some(term => term.length < 3)) return null
  if (!openFtsSchema()) return null
  // The index is rebuilt lazily in the background. Handing the query back to
  // the in-memory haystack while that runs keeps the first search after a
  // scan instant instead of blocking on a whole-library pass.
  if (!ftsReady) {
    scheduleSearchFtsSync()
    return null
  }
  try {
    const match = terms.map(term => `"${term.replace(/"/g, '""')}"`).join(' AND ')
    const hits = db.prepare('SELECT video_id FROM search_fts WHERE search_fts MATCH ?').all(match) as Array<{ video_id: string }>
    return new Set(hits.map(hit => hit.video_id))
  } catch {
    ftsReady = false
    scheduleSearchFtsSync()
    return null
  }
}
