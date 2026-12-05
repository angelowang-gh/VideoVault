// Collection membership rows, split out of data.ts. Importers keep resolving
// the exported names from './data'.
import { noteFacetsChanged, noteCollectionsChanged } from './library-version'
import { maybeAutoBackupDatabase } from './data-backup'
import { data, db, guardedPersist } from './data-core'

// Collections change one item at a time from the UI, so the write is a diff
// against the rows already stored: only collections that appeared, changed
// name/position or vanished, and only items whose position/addedAt actually
// moved, are touched. The old whole-table DELETE + re-INSERT wrote ten
// thousand rows for a one-item change, and persistVideoPurge reused it so a
// batch of N deletions cost N full rewrites.
export function persistCollections(): void {
  noteFacetsChanged()
  noteCollectionsChanged()
  const write = db.transaction(() => {
    const existingCollections = db.prepare('SELECT id, name, created_at, position FROM collections')
      .all() as Array<{ id: string; name: string; created_at: number; position: number }>
    const existingItems = db.prepare('SELECT collection_id, video_id, position, added_at FROM collection_items')
      .all() as Array<{ collection_id: string; video_id: string; position: number; added_at: number }>

    const nextCollectionIds = new Set(data.collections.map(collection => collection.id))
    const deleteCollection = db.prepare('DELETE FROM collections WHERE id = ?')
    for (const row of existingCollections) {
      // ON DELETE CASCADE removes the collection's items with it.
      if (!nextCollectionIds.has(row.id)) deleteCollection.run(row.id)
    }

    const knownCollections = new Map(existingCollections.map(row => [row.id, row]))
    const upsertCollection = db.prepare('INSERT INTO collections (id, name, created_at, position) VALUES (?, ?, ?, ?) '
      + 'ON CONFLICT(id) DO UPDATE SET name = excluded.name, created_at = excluded.created_at, position = excluded.position')
    data.collections.forEach((collection, index) => {
      const known = knownCollections.get(collection.id)
      if (!known || known.name !== collection.name || known.created_at !== collection.createdAt || known.position !== index) {
        upsertCollection.run(collection.id, collection.name, collection.createdAt, index)
      }
    })

    const knownItems = new Map(existingItems.map(row => [`${row.collection_id}\u0000${row.video_id}`, row]))
    const upsertItem = db.prepare('INSERT INTO collection_items (collection_id, video_id, position, added_at) VALUES (?, ?, ?, ?) '
      + 'ON CONFLICT(collection_id, video_id) DO UPDATE SET position = excluded.position, added_at = excluded.added_at')
    const nextItems = new Set<string>()
    data.collections.forEach(collection => {
      collection.items.forEach((item, itemIndex) => {
        const key = `${collection.id}\u0000${item.videoId}`
        nextItems.add(key)
        const known = knownItems.get(key)
        if (!known || known.position !== itemIndex || known.added_at !== item.addedAt) {
          upsertItem.run(collection.id, item.videoId, itemIndex, item.addedAt)
        }
      })
    })

    const deleteItem = db.prepare('DELETE FROM collection_items WHERE collection_id = ? AND video_id = ?')
    for (const key of knownItems.keys()) {
      if (nextItems.has(key)) continue
      const [collectionId, videoId] = key.split('\u0000')
      deleteItem.run(collectionId, videoId)
    }
  })
  guardedPersist(write)
  maybeAutoBackupDatabase()
}
