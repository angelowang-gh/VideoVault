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

// Records (or replaces) one subsystem's current work. Call at job boundaries.
export function journalJob(kind: string, data: unknown): void {
  const journal = readJournal()
  journal[kind] = { at: Date.now(), data }
  writeJournal(journal)
}

// Removes a subsystem's entry (job finished) — no write when nothing changed,
// so completing an empty queue never touches the disk.
export function clearJob(kind: string): void {
  const journal = readJournal()
  if (!journal[kind]) return
  delete journal[kind]
  if (Object.keys(journal).length === 0) removeJournal()
  else writeJournal(journal)
}

export function readJob<T>(kind: string): { at: number; data: T } | null {
  const entry = readJournal()[kind]
  return entry ? entry as { at: number; data: T } : null
}
