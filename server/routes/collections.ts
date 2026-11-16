import { v4 as uuidv4 } from 'uuid'
import type { AppData, Collection, CollectionItem } from '../core/types'
import { app } from '../app'
import { loadData, persistCollections } from '../core/data'
import { isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { previewToken, verifyPreviewToken } from '../core/preview-token'

// --- Collections (ordered manual lists) ---

function findCollection(data: AppData, id: string): Collection | undefined {
  return data.collections.find(c => c.id === id)
}

// Collection items tolerate dangling video ids (files can be deleted or moved
// between scans); the client hides entries whose video is no longer loaded.
function validCollectionVideoIds(videoIds: unknown): videoIds is string[] {
  return Array.isArray(videoIds) && videoIds.length > 0 && videoIds.length <= 5000
    && videoIds.every(id => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id))
}

app.get('/api/collections', (_req, res) => {
  // Even a first request with no data file must not create records or directories.
  const data = loadData(true)
  res.json({ success: true, data: data.collections })
})

app.post('/api/collections', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  if (!name || name.length > 200) {
    res.status(400).json({ success: false, error: 'A name of 1-200 characters is required' })
    return
  }
  const data = loadData()
  const collection: Collection = { id: uuidv4(), name, createdAt: Date.now(), items: [] }
  data.collections.push(collection)
  persistCollections()
  res.json({ success: true, data: collection })
})

app.put('/api/collections/:id', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  if (!name || name.length > 200) {
    res.status(400).json({ success: false, error: 'A name of 1-200 characters is required' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  collection.name = name
  persistCollections()
  res.json({ success: true, data: collection })
})

// A collection delete takes the list and every entry in it (the database
// cascades too). No list of that size has an undo, so the client must first
// learn how many entries it is about to lose — and the token keeps a confirm
// aimed at a 12-item list from running against a 400-item one.
const COLLECTION_DELETE_SCOPE = 'collection-delete'

app.get('/api/collections/:id/impact', (req, res) => {
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  const itemCount = collection.items.length
  res.json({
    success: true,
    data: {
      id: collection.id,
      name: collection.name,
      itemCount,
      previewToken: previewToken(`${COLLECTION_DELETE_SCOPE}:${collection.id}`, { itemCount }),
    },
  })
})

app.delete('/api/collections/:id', (req, res) => {
  // Deleting a list discards every entry in it and has no undo, so it stays
  // host-only; the write-level guard would let any LAN script erase it.
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Deleting a collection is only available to local clients' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) {
    res.status(404).json({ success: false, error: 'Collection not found' })
    return
  }
  const itemCount = collection.items.length
  const token = req.body?.previewToken ?? req.query.previewToken
  if (!verifyPreviewToken(`${COLLECTION_DELETE_SCOPE}:${collection.id}`, { itemCount }, token)) {
    res.status(409).json({
      success: false,
      error: `Deleting "${collection.name}" removes ${itemCount} entry/entries and cannot be undone. Fetch /api/collections/${collection.id}/impact and confirm with its previewToken.`,
    })
    return
  }
  data.collections = data.collections.filter(c => c.id !== collection.id)
  persistCollections()
  res.json({ success: true, data: { id: collection.id, itemCount, name: collection.name } })
})

// Append videos to the end of a collection, keeping the item order unique.
app.post('/api/collections/:id/videos', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoIds } = req.body ?? {}
  if (!validCollectionVideoIds(videoIds)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  const present = new Set(collection.items.map(item => item.videoId))
  for (const videoId of new Set<string>(videoIds)) {
    if (!present.has(videoId)) {
      collection.items.push({ videoId, addedAt: Date.now() })
      present.add(videoId)
    }
  }
  persistCollections()
  res.json({ success: true, data: collection })
})

app.delete('/api/collections/:id/videos', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoIds } = req.body ?? {}
  if (!validCollectionVideoIds(videoIds)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  const removed = new Set<string>(videoIds)
  collection.items = collection.items.filter(item => !removed.has(item.videoId))
  persistCollections()
  res.json({ success: true, data: collection })
})

// Replace the whole ordered item list: powers reordering and clearing.
app.put('/api/collections/:id/videos', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Collection changes are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { videoIds } = req.body ?? {}
  if (!Array.isArray(videoIds) || videoIds.length > 5000
    || videoIds.some((id: unknown) => typeof id !== 'string' || !/^v_[a-z0-9]{1,16}$/.test(id))) {
    res.status(400).json({ success: false, error: 'videoIds must be an array of video ids' })
    return
  }
  const data = loadData()
  const collection = findCollection(data, req.params.id)
  if (!collection) { res.status(404).json({ success: false, error: 'Collection not found' }); return }
  const now = Date.now()
  const seen = new Set<string>()
  const items: CollectionItem[] = []
  for (const videoId of videoIds as string[]) {
    if (seen.has(videoId)) continue
    seen.add(videoId)
    items.push({ videoId, addedAt: collection.items.find(item => item.videoId === videoId)?.addedAt ?? now })
  }
  collection.items = items
  persistCollections()
  res.json({ success: true, data: collection })
})