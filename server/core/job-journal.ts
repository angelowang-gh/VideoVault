import fs from 'fs'
import path from 'path'
import { DATA_DIR, ensureDataDir } from './paths'

// Background work used to live only in module-level memory: a force-killed
// server (taskkill /F) forgot a whole conversion queue and left no trace. This
// journal records just enough for the next start to resume or report what the
// previous run was doing. It is deliberately tiny (a few JSON objects) and
// written only at job boundaries, never from progress ticks.
const JOURNAL_FILE = path.join(DATA_DIR, 'job-journal.json')

interface JournalEntry {
  at: number
  data: unknown
}

type Journal = Record<string, JournalEntry>

function readJournal(): Journal {
  try {
    const parsed = JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Journal : {}
  } catch {
    // A missing or truncated journal only loses the resume hint; the jobs'
    // own state (queue contents, database rows) is still authoritative.
    return {}
  }
}

function writeJournal(journal: Journal): void {
  try {
    ensureDataDir()
    const tmpPath = `${JOURNAL_FILE}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(journal))
    fs.renameSync(tmpPath, JOURNAL_FILE)
  } catch (err) {
    console.error('[job-journal] could not persist jobs:', err instanceof Error ? err.message : err)
  }
}

function removeJournal(): void {
  try { fs.rmSync(JOURNAL_FILE, { force: true }) } catch { /* already gone */ }
}

// A batch id scopes one run of a repeatable job. Without it two overlapping
// batches shared one key ("batch-delete"), so the first to finish cleared the
// other's pending compensation record — the survivor was then never recovered.
function entryKey(kind: string, batchId?: string): string {
  return batchId ? `${kind}:${batchId}` : kind
}

function kindOf(key: string): string {
  const separator = key.indexOf(':')
  return separator === -1 ? key : key.slice(0, separator)
}

// Records (or replaces) one subsystem's current work. Call at job boundaries.
export function journalFilePath(): string {
  return JOURNAL_FILE
}

export function journalJob(kind: string, data: unknown, batchId?: string): void {
  const journal = readJournal()
  journal[entryKey(kind, batchId)] = { at: Date.now(), data }
  writeJournal(journal)
}

// Removes one entry (job finished) — no write when nothing changed, so
// completing an empty queue never touches the disk. With a batch id only that
// batch is cleared; other batches of the same kind keep their journal.
export function clearJob(kind: string, batchId?: string): void {
  const journal = readJournal()
  const key = entryKey(kind, batchId)
  if (!journal[key]) return
  delete journal[key]
  if (Object.keys(journal).length === 0) removeJournal()
  else writeJournal(journal)
}

export function readJob<T>(kind: string, batchId?: string): { at: number; data: T } | null {
  const entry = readJournal()[entryKey(kind, batchId)]
  return entry ? entry as { at: number; data: T } : null
}

// Every pending entry of one kind, newest first — the startup recovery must
// see all interrupted batches, not just the one that wrote last.
export function readJobs<T>(kind: string): Array<{ at: number; data: T }> {
  return Object.entries(readJournal())
    .filter(([key]) => kindOf(key) === kind)
    .map(([, entry]) => entry as { at: number; data: T })
    .sort((a, b) => b.at - a.at)
}
