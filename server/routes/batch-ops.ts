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

import { clearJob, journalJob, readJob } from '../core/job-journal'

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

export function journalBatchDelete(items: BatchDeleteItem[]): void {
  journalJob(BATCH_DELETE_KIND, { startedAt: Date.now(), items })
}

export function clearBatchDelete(): void {
  clearJob(BATCH_DELETE_KIND)
}

export function journalBatchMove(items: BatchMoveItem[]): void {
  journalJob(BATCH_MOVE_KIND, { startedAt: Date.now(), items })
}

export function clearBatchMove(): void {
  clearJob(BATCH_MOVE_KIND)
}

export type BatchJournal<T> = { startedAt: number; items: T[] }

// readJob wraps the payload in its own { at, data } envelope; these unwrap it
// so callers see the journaled batch directly.
export function readBatchDeleteJournal(): BatchJournal<BatchDeleteItem> | null {
  return readJob<BatchJournal<BatchDeleteItem>>(BATCH_DELETE_KIND)?.data ?? null
}

export function readBatchMoveJournal(): BatchJournal<BatchMoveItem> | null {
  return readJob<BatchJournal<BatchMoveItem>>(BATCH_MOVE_KIND)?.data ?? null
}
