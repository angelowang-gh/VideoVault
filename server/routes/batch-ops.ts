// Batch file operations (batch-delete / batch-move in library.ts) are
// files-first by design: a database transaction can roll back, a moved file
// cannot move itself back — so the routes recycle/move the files before
// committing the database side. That ordering leaves exactly one dangerous
// window per operation (files mutated, database not committed), and it is
// closed in three layers:
//
//  1. the intent is journaled here (job-journal, atomic tmp+rename) before
//     the first file moves;
//  2. a database failure in-process compensates immediately (restore from
//     the recycle bin / move the files back) and clears the journal;
//  3. whatever compensation could not finish stays journaled, and
//     completeInterruptedBatchOps() in library.ts — called once at startup
//     alongside the other journal resume paths — finishes the database side
//     for exactly the items the files say were mutated. Ids are path-derived,
//     so the completion is deterministic.
//
// Each batch gets its own journal entry (batch id in the key). Two overlapping
// batches used to share one key, and the first to finish erased the other's
// still-pending compensation record.

import { randomUUID } from 'crypto'
import { clearJob, journalJob, readJob, readJobs } from '../core/job-journal'

export interface BatchDeleteItem {
  videoId: string
  path: string
  name: string
  size: number
}

export interface BatchMoveItem {
  videoId: string
  from: string
  to: string
  name: string
  size: number
  // Set once the destination was found free and the move of this item began.
  // From then on a file at `to` is this move's own verified copy — a cross-
  // device copy only ever reaches `to` by renaming a file it has checked —
  // and the recovery may finish the move by removing the source. Without it,
  // `to` may just as well be a same-named file the batch refused to touch,
  // and is left alone. The stages after it are read off the disk itself; the
  // rename that publishes the copy is atomic, so no second write is needed.
  phase?: 'moving'
}

const BATCH_DELETE_KIND = 'batch-delete'
const BATCH_MOVE_KIND = 'batch-move'

export type BatchJournal<T> = { batchId: string; startedAt: number; items: T[] }

// Returns the batch id: only the run that owns an entry may clear it.
export function journalBatchDelete(items: BatchDeleteItem[]): string {
  const batchId = randomUUID()
  journalJob(BATCH_DELETE_KIND, { batchId, startedAt: Date.now(), items }, batchId)
  return batchId
}

export function clearBatchDelete(batchId: string): void {
  clearJob(BATCH_DELETE_KIND, batchId)
}

export function journalBatchMove(items: BatchMoveItem[]): string {
  const batchId = randomUUID()
  journalJob(BATCH_MOVE_KIND, { batchId, startedAt: Date.now(), items }, batchId)
  return batchId
}

export function clearBatchMove(batchId: string): void {
  clearJob(BATCH_MOVE_KIND, batchId)
}

// Journaled at the one boundary that matters to the recovery: after the
// destination was checked and before the first byte is copied. `undefined`
// takes the mark back — a move that failed before its copy was renamed into
// place is where it started, and a file at the destination is then not its
// own, whatever turns up there.
export function setBatchMovePhase(batchId: string, from: string, phase: BatchMoveItem['phase']): void {
  const entry = readJob<BatchJournal<BatchMoveItem>>(BATCH_MOVE_KIND, batchId)
  if (!entry) return
  const item = entry.data.items.find(item => item.from === from)
  if (!item || item.phase === phase) return
  if (phase) item.phase = phase
  else delete item.phase
  journalJob(BATCH_MOVE_KIND, entry.data, batchId)
}

// readJobs returns the raw journal entries; the batch payload is what each
// route and the startup recovery need.
export function readBatchDeleteJournals(): Array<BatchJournal<BatchDeleteItem>> {
  return readJobs<BatchJournal<BatchDeleteItem>>(BATCH_DELETE_KIND).map(entry => entry.data)
}

export function readBatchMoveJournals(): Array<BatchJournal<BatchMoveItem>> {
  return readJobs<BatchJournal<BatchMoveItem>>(BATCH_MOVE_KIND).map(entry => entry.data)
}
