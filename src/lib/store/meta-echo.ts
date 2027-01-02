import type { VideoMeta } from '../types'

// Cross-tab metadata merge tracking, split out of the provider as the pure
// half of the meta-delta handling: what counts as a single-value field, and
// how a delta is reconciled against this tab's own recent edits. The provider
// owns the pending map and the toast; this module owns the rules.

// Single-value metadata fields. Tags, watch progress and collections merge
// incrementally across clients, but these are last-write-wins: another tab or
// phone overwriting one is silent and, weeks later, looks like "my edit never
// stuck". Watching them costs a Map entry per edit, not a conflict UI.
export const MERGE_WATCHED_FIELDS = ['rating', 'country', 'scene', 'person', 'title', 'year', 'favorite'] as const
export type MergeWatchedField = typeof MERGE_WATCHED_FIELDS[number]
export const MERGE_WATCHED_LABELS: Record<MergeWatchedField, string> = {
  rating: 'rating', country: 'country', scene: 'scene', person: 'person',
  title: 'title', year: 'year', favorite: 'favorite',
}
// A local edit that never comes back as a delta (server restart drops the ring,
// or the video left the loaded window) must not stay armed forever.
const MERGE_ECHO_TIMEOUT_MS = 120_000

export type PendingMetaEdit = { at: number; fields: Map<MergeWatchedField, unknown> }

// Consumes the delta echo of this tab's own metadata edits and reports the ones
// another client overwrote. A delta carrying the value we wrote is our own
// write coming back; anything else for an armed field is a remote overwrite.
export function consumePendingMetaEdits(
  pending: Map<string, PendingMetaEdit>,
  entries: Array<{ id: string; meta: VideoMeta }>,
): MergeWatchedField[] {
  const now = Date.now()
  for (const [videoId, record] of pending) {
    if (now - record.at > MERGE_ECHO_TIMEOUT_MS) pending.delete(videoId)
  }
  if (pending.size === 0) return []
  const overwritten = new Set<MergeWatchedField>()
  for (const entry of entries) {
    const record = pending.get(entry.id)
    if (!record) continue
    const incoming = entry.meta as unknown as Record<string, unknown>
    for (const [field, wrote] of [...record.fields]) {
      record.fields.delete(field)
      if (incoming[field] !== wrote) overwritten.add(field)
    }
    if (record.fields.size === 0) pending.delete(entry.id)
  }
  return [...overwritten]
}
