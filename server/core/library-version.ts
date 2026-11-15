// Meta-change tracking, kept apart from the scan module so the persistence
// layer can notify without an import cycle. Where a structure change (file
// add/delete/move) forces clients to restart their paged library load, a meta
// change (probe results, user edits, covers, person-name applies, decode
// marks) merges in place through /api/videos/meta-delta.

let metaVersion = 0

// Ring log of per-video meta changes: clients ask for everything past their
// baseline and patch their already-loaded pages. The floor tracks evicted
// versions so an overflowed client is told to reload instead of silently
// missing entries.
const META_CHANGE_LOG_LIMIT = 2000
const metaChangeLog: Array<{ version: number; videoId: string }> = []
let metaChangeLogFloor = 0

export function noteVideoMetaChanged(videoId: string): void {
  metaVersion++
  metaChangeLog.push({ version: metaVersion, videoId })
  if (metaChangeLog.length > META_CHANGE_LOG_LIMIT) {
    const evicted = metaChangeLog.splice(0, metaChangeLog.length - META_CHANGE_LOG_LIMIT)
    metaChangeLogFloor = evicted[evicted.length - 1].version
  }
}

export function getMetaVersion(): number { return metaVersion }

// since is a metaVersion the client already merged. In-memory counters reset
// on restart, so a since ahead of the current version (or behind the evicted
// floor) can only be reconciled by a full reload.
export function getVideoMetaDeltaSince(since: number): { reset: boolean; currentVersion: number; videoIds: string[] } {
  if (!Number.isInteger(since) || since < 0 || since > metaVersion || since < metaChangeLogFloor) {
    return { reset: true, currentVersion: metaVersion, videoIds: [] }
  }
  const changed = new Set<string>()
  for (const entry of metaChangeLog) {
    if (entry.version <= since) continue
    changed.add(entry.videoId)
  }
  return { reset: false, currentVersion: metaVersion, videoIds: [...changed] }
}

// Sidebar counts also read watch state, collection membership and tag
// membership — none of which is a per-video meta edit. Those writes bump this
// counter instead; the whole-library counts memoization keys on it. Progress
// reports only bump it when the coarse facts the census reads actually flip
// (started / unfinished / watched), not on every few-second position tick.
let facetVersion = 0
export function noteFacetsChanged(): void { facetVersion++ }
export function getFacetVersion(): number { return facetVersion }

// Collections are their own facet, so clients key their collection refresh on
// this counter instead of on facetVersion (which watch edits also bump).
let collectionsVersion = 0
export function noteCollectionsChanged(): void { collectionsVersion++ }
export function getCollectionsVersion(): number { return collectionsVersion }

// Face-side data version: clusters, faces, suppressions and merge-suggestion
// exclusions all land here. The merge-suggestion scan is the one expensive
// face reader (quadratic in the cluster count), so its memo keys on this
// counter instead of re-deriving a fingerprint from thousands of rows.
let faceVersion = 0
export function noteFacesChanged(): void { faceVersion++ }
export function getFaceVersion(): number { return faceVersion }

// A database restore replaces the library behind the clients' back. Resetting
// every counter makes the next delta request see `since` ahead of the current
// version and answer reset:true — exactly the full reload a restored library
// needs. Without this the in-memory log from before the restore keeps being
// replayed, patching rows that no longer exist in the restored database.
export function resetLibraryVersions(): void {
  metaVersion = 0
  metaChangeLog.length = 0
  metaChangeLogFloor = 0
  facetVersion = 0
  collectionsVersion = 0
  faceVersion = 0
}
