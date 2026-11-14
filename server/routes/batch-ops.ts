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
import { clearJob, journalJob, readJobs } from '../core/job-journal'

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

// readJobs returns the raw journal entries; the batch payload is what each
// route and the startup recovery need.
export function readBatchDeleteJournals(): Array<BatchJournal<BatchDeleteItem>> {
  return readJobs<BatchJournal<BatchDeleteItem>>(BATCH_DELETE_KIND).map(entry => entry.data)
}

export function readBatchMoveJournals(): Array<BatchJournal<BatchMoveItem>> {
  return readJobs<BatchJournal<BatchMoveItem>>(BATCH_MOVE_KIND).map(entry => entry.data)
}
