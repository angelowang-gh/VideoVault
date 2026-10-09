import express from 'express'
import { v4 as uuidv4 } from 'uuid'
import type { Tag, VideoMeta } from '../core/types'
import { app } from '../app'
import { defaultMeta, loadData, persistSetting, persistTags, persistDeletedTag, persistVideoTags, persistVideoMeta } from '../core/data'
import { findVideo, noteLibraryChanged } from '../core/scan'
import { isTrustedWriteRequest } from '../core/access'

// --- Tags ---
app.get('/api/tags', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.tags })
})

app.post('/api/tags', (req, res) => {
  const { name, color } = req.body
  if (!name || typeof name !== 'string') {
    res.status(400).json({ success: false, error: 'Name is required' })
    return
  }
  const data = loadData()
  const tag: Tag = { id: uuidv4(), name: name.trim(), color: color || 'blue' }
  data.tags.push(tag)
  persistTags()
  res.json({ success: true, data: tag })
})

app.put('/api/tags/:id', (req, res) => {
  const { id } = req.params
  const { name, color } = req.body
  const data = loadData()
  const tag = data.tags.find(t => t.id === id)
  if (!tag) { res.status(404).json({ success: false, error: 'Tag not found' }); return }
  if (name) tag.name = name.trim()
  if (color) tag.color = color
  persistTags()
  res.json({ success: true, data: tag })
})

app.delete('/api/tags/:id', (req, res) => {
  const { id } = req.params
  const data = loadData()
  if (!data.tags.some(t => t.id === id)) {
    res.status(404).json({ success: false, error: 'Tag not found' })
    return
  }
  data.tags = data.tags.filter(t => t.id !== id)
  const affected: string[] = []
  for (const videoId of Object.keys(data.videoTags)) {
    if (!data.videoTags[videoId].includes(id)) continue
    data.videoTags[videoId] = data.videoTags[videoId].filter(tid => tid !== id)
    affected.push(videoId)
  }
  // Rewrites the tags table *and* the affected video_tags rows in one
  // transaction. persistTags() alone left the membership rows on disk, so the
  // deleted tag id reappeared in every card after a restart.
  persistDeletedTag(id, affected)
  res.json({ success: true, data: { id, affectedVideos: affected.length } })
})
// --- Video tags ---
app.put('/api/videos/:id/tags', (req, res) => {
  const { id } = req.params
  const { tagIds } = req.body
  if (!Array.isArray(tagIds)) {
    res.status(400).json({ success: false, error: 'tagIds must be an array' })
    return
  }
  const data = loadData()
  data.videoTags[id] = tagIds
  persistVideoTags(id)
  res.json({ success: true, data: { id, tagIds } })
})

app.put('/api/videos/:id/classification', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Video editing is only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body
  const { id } = req.params
  if (!/^v_[a-z0-9]{1,16}$/.test(id) || !body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 2 || !Array.isArray(body.tagIds)
    || body.tagIds.some((tagId: unknown) => typeof tagId !== 'string')
    || !body.meta || typeof body.meta !== 'object' || Array.isArray(body.meta)) {
    res.status(400).json({ success: false, error: 'Valid tagIds and classification metadata are required' })
    return
  }
  const choices: Record<string, readonly string[]> = {
    resolution: ['4K', '2K', '1080p', '720p', '480p', 'other'],
    orientation: ['landscape', 'portrait', 'square'],
    durationCategory: ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min'],
  }
  for (const [key, value] of Object.entries(body.meta)) {
    const valid = Object.hasOwn(choices, key) ? typeof value === 'string' && choices[key].includes(value)
      : key === 'rating' ? typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5
      : ['country', 'scene', 'person'].includes(key) && typeof value === 'string'
    if (!valid) {
      res.status(400).json({ success: false, error: `Invalid classification field: ${key}` })
      return
    }
  }
  const data = loadData()
  if (!findVideo(data, id)) {
    res.status(404).json({ success: false, error: 'Video is no longer in the loaded folders. Refresh the library.' })
    return
  }
  const knownTags = new Set(data.tags.map(tag => tag.id))
  if (body.tagIds.some((tagId: string) => !knownTags.has(tagId))) {
    res.status(400).json({ success: false, error: 'A selected tag no longer exists. Reopen the editor.' })
    return
  }
  const tagIds = [...new Set<string>(body.tagIds)]
  const meta = { ...(data.videoMeta[id] || defaultMeta), ...body.meta }
  data.videoTags[id] = tagIds
  data.videoMeta[id] = meta
  persistVideoTags(id)
  persistVideoMeta(id)
  res.json({ success: true, data: { id, tagIds, meta } })
})

// --- Video meta (resolution, rating, country, scene) ---
app.put('/api/videos/:id/meta', (req, res) => {
  const { id } = req.params
  const meta = req.body
  const data = loadData()
  data.videoMeta[id] = { ...(data.videoMeta[id] || { ...defaultMeta }), ...meta }
  persistVideoMeta(id)
  res.json({ success: true, data: data.videoMeta[id] })
})

// Batch update meta (for auto-detected resolution/orientation)
app.post('/api/videos/batch-meta', (req, res) => {
  const { updates } = req.body
  if (!updates || typeof updates !== 'object') {
    res.status(400).json({ success: false, error: 'updates object required' })
    return
  }
  const data = loadData()
  for (const [videoId, meta] of Object.entries(updates as Record<string, Partial<VideoMeta>>)) {
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), ...meta }
    persistVideoMeta(videoId)
  }
  res.json({ success: true })
})

// Batch tag assignment for the multi-select tooling: union into or replace each video's tags.
app.post('/api/videos/batch-tags', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Video editing is only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const body = req.body ?? {}
  const { videoIds, mode, tagIds } = body
  const validId = (id: unknown) => typeof id === 'string' && /^v_[a-z0-9]{1,16}$/.test(id)
  if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > 5000 || !videoIds.every(validId)) {
    res.status(400).json({ success: false, error: 'A non-empty videoIds array is required' })
    return
  }
  if (mode !== 'add' && mode !== 'replace') {
    res.status(400).json({ success: false, error: 'mode must be "add" or "replace"' })
    return
  }
  if (!Array.isArray(tagIds) || tagIds.length > 100 || !tagIds.every((t: unknown) => typeof t === 'string')) {
    res.status(400).json({ success: false, error: 'tagIds must be an array of tag ids' })
    return
  }
  const data = loadData()
  const knownTags = new Set(data.tags.map(tag => tag.id))
  if (tagIds.some((tagId: string) => !knownTags.has(tagId))) {
    res.status(400).json({ success: false, error: 'A selected tag no longer exists. Reopen the editor.' })
    return
  }
  const updated: Record<string, string[]> = {}
  const uniqueTagIds = [...new Set<string>(tagIds)]
  for (const videoId of new Set<string>(videoIds)) {
    const current = mode === 'add' ? new Set(data.videoTags[videoId] || []) : new Set<string>()
    for (const tagId of uniqueTagIds) current.add(tagId)
    data.videoTags[videoId] = [...current]
    updated[videoId] = [...current]
    persistVideoTags(videoId)
  }
  res.json({ success: true, data: { updated } })
})
// --- Countries & Scenes lists ---
app.get('/api/countries', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.countries })
})

app.put('/api/countries', (req, res) => {
  const { countries } = req.body
  if (!Array.isArray(countries)) {
    res.status(400).json({ success: false, error: 'countries array required' })
    return
  }
  const data = loadData()
  data.countries = countries
  persistSetting('countries')
  res.json({ success: true, data: data.countries })
})

app.get('/api/scenes', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.scenes })
})

app.put('/api/scenes', (req, res) => {
  const { scenes } = req.body
  if (!Array.isArray(scenes)) {
    res.status(400).json({ success: false, error: 'scenes array required' })
    return
  }
  const data = loadData()
  data.scenes = scenes
  persistSetting('scenes')
  res.json({ success: true, data: data.scenes })
})

app.get('/api/persons', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.persons })
})

app.put('/api/persons', (req, res) => {
  const { persons } = req.body
  if (!Array.isArray(persons)) {
    res.status(400).json({ success: false, error: 'persons array required' })
    return
  }
  const data = loadData()
  data.persons = persons
  persistSetting('persons')
  res.json({ success: true, data: data.persons })
})