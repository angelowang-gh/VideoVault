// Tags and per-video metadata writes (shared meta, per-profile rating and
// favorite), split out of data.ts. Each helper rewrites exactly the affected
// rows. Importers keep resolving the exported names from './data'.
import { noteVideoMetaChanged, noteFacetsChanged } from './library-version'
import { maybeAutoBackupDatabase } from './data-backup'
import {
  data, db, guardedPersist, upsertVideoTagsRow, upsertMetaRow, upsertProfileMetaRow, watchKey,
} from './data-core'
import { scheduleSearchFtsSync, refreshSearchDocument } from './data-search'

export function persistTags(): void {
  // A rename changes search haystacks and facet labels: the query-order memo
  // keys on the facet version, so without this bump the 2s result cache kept
  // answering the old tag name after a rename.
  noteFacetsChanged()
  const write = db.transaction(() => {
    db.prepare('DELETE FROM tags').run()
    const insert = db.prepare('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)')
    for (const tag of data.tags) insert.run(tag.id, tag.name, tag.color)
  })
  guardedPersist(write)
  // A rename rewrites the tag text inside every document that references it,
  // so one background reconciliation is cheaper than N single-document writes.
  scheduleSearchFtsSync()
  maybeAutoBackupDatabase()
}

export function persistVideoTags(videoId: string): void {
  noteFacetsChanged()
  // The row exists whenever the key does, even for an empty tag list, so an
  // explicit "no tags" survives reloads exactly like the legacy JSON shape.
  guardedPersist(() => {
    const tags = data.videoTags[videoId]
    if (tags) {
      upsertVideoTagsRow().run(videoId, JSON.stringify(tags))
    } else {
      db.prepare('DELETE FROM video_tags WHERE video_id = ?').run(videoId)
    }
  })
  // Tag membership rides the meta delta payload, so another tab patches the
  // card badges instead of waiting for a full library reload.
  noteVideoMetaChanged(videoId)
  // Tag names are part of the search body, so this one video's document is
  // rewritten on the spot.
  refreshSearchDocument(videoId)
  maybeAutoBackupDatabase()
}

// Deleting a tag has to retire it from every video that referenced it, and
// persistTags() alone only rewrites the `tags` table — the video_tags rows kept
// their dangling ids, so loadAllData() projected them straight back into
// VideoInfo.tagIds on the next start and the "deleted" tag came back to life.
// Both halves run in one transaction: a failure must not leave the tag row and
// the membership rows disagreeing. Only the tag row and the videos that
// actually referenced it are touched, so unrelated tags are never at risk.
//
// The transaction body is bound to a local before it runs, matching
// persistTags() above: calling db.transaction(fn)(...) in one expression makes
// better-sqlite3 build the wrapper against a different realm under the test
// harness and the body silently never executes.
export function persistDeletedTag(tagId: string, affectedVideoIds: string[]): void {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
    for (const videoId of affectedVideoIds) persistVideoTags(videoId)
  })
  write()
  maybeAutoBackupDatabase()
}

export function persistVideoMeta(videoId: string): void {
  guardedPersist(() => {
    const meta = data.videoMeta[videoId]
    if (meta) upsertMetaRow().run(videoId, JSON.stringify(meta))
    else db.prepare('DELETE FROM video_meta WHERE video_id = ?').run(videoId)
  })
  // Every meta writer (user edits, probe results, covers, person-name applies)
  // funnels through here, so the delta log hook catches them all.
  noteVideoMetaChanged(videoId)
  refreshSearchDocument(videoId)
  maybeAutoBackupDatabase()
}

// The per-profile rating/favorite slice. A missing override row (both fields
// NULL/absent in memory) deletes the stored row so "cleared" never resurrects
// on reload.
export function persistProfileMeta(profileId: string, videoId: string): void {
  const key = watchKey(profileId, videoId)
  guardedPersist(() => {
    const override = data.profileVideoMeta[key]
    if (override && (override.rating !== undefined || override.favorite !== undefined)) {
      upsertProfileMetaRow().run(profileId, videoId, override.rating ?? null, override.favorite === undefined ? null : override.favorite ? 1 : 0)
    } else {
      delete data.profileVideoMeta[key]
      db.prepare('DELETE FROM profile_video_meta WHERE profile_id = ? AND video_id = ?').run(profileId, videoId)
    }
  })
  noteVideoMetaChanged(videoId)
  maybeAutoBackupDatabase()
}

// One transaction for a whole folder's default-metadata application: thousands
// of single upserts would each pay their own write, and a failure mid-way would
// leave the folder half-filled.
export function persistVideoMetas(videoIds: string[]): void {
  const write = db.transaction(() => {
    for (const videoId of videoIds) {
      const meta = data.videoMeta[videoId]
      if (meta) upsertMetaRow().run(videoId, JSON.stringify(meta))
      else db.prepare('DELETE FROM video_meta WHERE video_id = ?').run(videoId)
    }
  })
  guardedPersist(write)
  for (const videoId of videoIds) noteVideoMetaChanged(videoId)
  // A folder-default apply can touch thousands of rows; one background
  // reconciliation beats a single-document write per row.
  scheduleSearchFtsSync()
  maybeAutoBackupDatabase()
}
