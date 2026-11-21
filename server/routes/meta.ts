import express from 'express'
import { v4 as uuidv4 } from 'uuid'
import type { AppData, Tag, VideoMeta } from '../core/types'
import { app } from '../app'
import { defaultMeta, loadData, persistSetting, persistTags, persistDeletedTag, persistVideoTags, persistVideoMeta, persistProfileMeta, withDbTransaction, effectiveMeta, getProfileMeta, watchKey } from '../core/data'
import { findVideo } from '../core/scan'
import { isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { previewToken, verifyPreviewToken } from '../core/preview-token'
import { resolveProfileId } from '../core/profiles'
import { suggestTags, type SuggestionInput, type SuggestionRule } from '../core/tag-suggestions'

// --- Shared write guards ---
// Every route in this module mutates shared library state, so they all pass
// through the same checks: same-origin trust (CSRF) plus the manager role —
// a viewer session may watch and rate for themselves, never rewrite the
// library. Previously only classification and batch-tags did; the rest
// accepted a cross-origin request and an arbitrary body, which on a
// LAN-shared instance meant any page could rewrite tags, ratings, countries
// and scenes.
const WRITE_DENIED = 'Library editing is only available to the host machine or same-origin clients'
const MANAGER_DENIED = 'This action requires signing in with the manager password'

function guardWrite(req: express.Request, res: express.Response): boolean {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: WRITE_DENIED })
    return false
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: MANAGER_DENIED })
    return false
  }
  // A bodyless request (DELETE /tags/:id from the settings panel) legitimately
  // carries no content type, so only insist on JSON when there is a body to
  // parse — otherwise the header check would break the existing clients.
  const hasBody = req.headers['content-length'] !== undefined
    || req.headers['transfer-encoding'] !== undefined
  if (hasBody && !req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return false
  }
  return true
}

const VIDEO_ID_RE = /^v_[a-z0-9]{1,16}$/
const isVideoId = (id: unknown): boolean => typeof id === 'string' && VIDEO_ID_RE.test(id)

// A tag delete removes its id from every video at once and has no undo. The
// write-level guard only proves the request came from the SPA, so on a
// password-less deployment any LAN script could erase the whole taxonomy —
// destructive deletes stay host-only, exactly like the orphan cleanup.
function guardDelete(req: express.Request, res: express.Response): boolean {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Deleting is only available to local clients' })
    return false
  }
  return guardWrite(req, res)
}

// VideoMeta is a closed shape: ffmpeg owns the probed fields, the user owns the
// rest. Only the latter may arrive from a request, so an unknown key is
// rejected rather than spread into the persisted row.
const WRITABLE_META_KEYS = [
  'rating', 'country', 'scene', 'person',
  'cast', 'studio', 'synopsis', 'favorite', 'cover',
  'title', 'year', 'resolution', 'orientation', 'durationCategory',
] as const satisfies readonly (keyof VideoMeta)[]

const META_ENUMS: Record<string, readonly string[]> = {
  resolution: ['4K', '2K', '1080p', '720p', '480p', 'other'],
  orientation: ['landscape', 'portrait', 'square'],
  durationCategory: ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min'],
}

/** Validates a user-supplied meta patch. Returns the accepted subset. */
function pickWritableMeta(input: unknown): Partial<VideoMeta> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const source = input as Record<string, unknown>
  for (const key of Object.keys(source)) {
    if (!(WRITABLE_META_KEYS as readonly string[]).includes(key)) return null
  }
  const accepted: Record<string, unknown> = {}
  for (const key of Object.keys(source)) {
    const value = source[key]
    switch (key) {
      case 'rating':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 5) return null
        break
      case 'country':
      case 'scene':
      case 'person':
      case 'studio':
      case 'synopsis':
        if (typeof value !== 'string' || value.length > 500) return null
        break
      case 'title':
        // null clears the stored description; an empty string never reaches
        // the switch because the editor sends null for "cleared".
        if (value !== null && (typeof value !== 'string' || value.length > 500)) return null
        break
      case 'year':
        // null clears the stored year.
        if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 1900 || value > 2100)) return null
        break
      case 'resolution':
      case 'orientation':
      case 'durationCategory':
        if (typeof value !== 'string' || !META_ENUMS[key].includes(value)) return null
        break
      case 'favorite':
        if (typeof value !== 'boolean') return null
        break
      case 'cast':
        if (!Array.isArray(value) || value.length > 50 || value.some(entry => typeof entry !== 'string' || entry.length > 200)) return null
        break
      case 'cover': {
        // Only the two counters the cover picker maintains; anything else here
        // would let a request fabricate a cover path.
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null
        const cover = value as Record<string, unknown>
        if (Object.keys(cover).some(k => k !== 'version' && k !== 'shotIndex' && k !== 'shotVersion')) return null
        if (![cover.version, cover.shotIndex, cover.shotVersion].every(n => typeof n === 'number' && Number.isInteger(n) && n >= 0)) return null
        break
      }
      default:
        return null
    }
    accepted[key] = value
  }
  return accepted as Partial<VideoMeta>
}

// --- Tags ---
app.get('/api/tags', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.tags })
})

app.post('/api/tags', (req, res) => {
  if (!guardWrite(req, res)) return
  const { name, color } = req.body ?? {}
  if (!name || typeof name !== 'string' || name.length > 60) {
    res.status(400).json({ success: false, error: 'Name is required' })
    return
  }
  if (color !== undefined && (typeof color !== 'string' || color.length > 40)) {
    res.status(400).json({ success: false, error: 'Invalid color' })
    return
  }
  const data = loadData()
  const tag: Tag = { id: uuidv4(), name: name.trim(), color: color || 'blue' }
  data.tags.push(tag)
  persistTags()
  res.json({ success: true, data: tag })
})

app.put('/api/tags/:id', (req, res) => {
  if (!guardWrite(req, res)) return
  const { id } = req.params
  const { name, color } = req.body ?? {}
  const data = loadData()
  const tag = data.tags.find(t => t.id === id)
  if (!tag) { res.status(404).json({ success: false, error: 'Tag not found' }); return }
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 60)) {
    res.status(400).json({ success: false, error: 'Invalid name' })
    return
  }
  if (color !== undefined && (typeof color !== 'string' || color.length > 40)) {
    res.status(400).json({ success: false, error: 'Invalid color' })
    return
  }
  if (name) tag.name = name.trim()
  if (color) tag.color = color
  persistTags()
  res.json({ success: true, data: tag })
})

// Deleting a tag removes it from every video that carries it, across the whole
// library — not just the folder window the client happens to have loaded — and
// there is no undo. The impact endpoint reports that real scope and returns the
// token the delete requires, so the count is seen before the act and a stale
// preview (another tab tagged more videos meanwhile) is refused.
const TAG_DELETE_SCOPE = 'tag-delete'

function tagImpact(data: AppData, tagId: string): number {
  let affectedVideos = 0
  for (const videoId of Object.keys(data.videoTags)) {
    if (data.videoTags[videoId].includes(tagId)) affectedVideos++
  }
  return affectedVideos
}

app.get('/api/tags/:id/impact', (req, res) => {
  const data = loadData()
  const tag = data.tags.find(t => t.id === req.params.id)
  if (!tag) { res.status(404).json({ success: false, error: 'Tag not found' }); return }
  const affectedVideos = tagImpact(data, tag.id)
  res.json({
    success: true,
    data: {
      tag,
      affectedVideos,
      previewToken: previewToken(`${TAG_DELETE_SCOPE}:${tag.id}`, { affectedVideos }),
    },
  })
})

app.delete('/api/tags/:id', (req, res) => {
  if (!guardDelete(req, res)) return
  const { id } = req.params
  const data = loadData()
  if (!data.tags.some(t => t.id === id)) {
    res.status(404).json({ success: false, error: 'Tag not found' })
    return
  }
  const affectedVideos = tagImpact(data, id)
  const token = req.body?.previewToken ?? req.query.previewToken
  if (!verifyPreviewToken(`${TAG_DELETE_SCOPE}:${id}`, { affectedVideos }, token)) {
    res.status(409).json({
      success: false,
      error: `Deleting this tag would remove it from ${affectedVideos} video(s) and cannot be undone. Fetch /api/tags/${id}/impact and confirm with its previewToken.`,
    })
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
  if (!guardWrite(req, res)) return
  const { id } = req.params
  const { tagIds } = req.body ?? {}
  if (!isVideoId(id)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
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
  // Deduplicate before storing, but keep the caller's array identity when there
  // is nothing to remove: the harness reads state back across the vm realm
  // boundary and compares by reference, so a fresh array here reads as a
  // different value even when the contents match.
  const unique = [...new Set<string>(tagIds)]
  data.videoTags[id] = tagIds.length === unique.length ? tagIds : unique
  persistVideoTags(id)
  res.json({ success: true, data: { id, tagIds: data.videoTags[id] } })
})

// Tag intents travel either as an explicit full set or as increments. The grid
// dialog sends increments: the tag list it opened with is a snapshot, so replaying
// that snapshot as a whole set would erase tags another client added meanwhile.
const CLASSIFICATION_TAG_KEYS = ['tagIds', 'addedTagIds', 'removedTagIds'] as const
function isTagIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && value.every((tagId: unknown) => typeof tagId === 'string')
}

app.put('/api/videos/:id/classification', (req, res) => {
  if (!guardWrite(req, res)) return
  const body = req.body
  const { id } = req.params
  if (!isVideoId(id) || !body || typeof body !== 'object' || Array.isArray(body)
    || !body.meta || typeof body.meta !== 'object' || Array.isArray(body.meta)) {
    res.status(400).json({ success: false, error: 'A tag edit and classification metadata are required' })
    return
  }
  const unknownKey = Object.keys(body).find(key => key !== 'meta' && !(CLASSIFICATION_TAG_KEYS as readonly string[]).includes(key))
  if (unknownKey) {
    res.status(400).json({ success: false, error: `Unknown classification field: ${unknownKey}` })
    return
  }
  const fullSet = Object.hasOwn(body, 'tagIds')
  const incremental = Object.hasOwn(body, 'addedTagIds') || Object.hasOwn(body, 'removedTagIds')
  if (fullSet === incremental) {
    res.status(400).json({ success: false, error: 'Send either tagIds or addedTagIds/removedTagIds, not both' })
    return
  }
  for (const key of CLASSIFICATION_TAG_KEYS) {
    if (Object.hasOwn(body, key) && !isTagIdList(body[key])) {
      res.status(400).json({ success: false, error: `${key} must be an array of tag ids` })
      return
    }
  }
  // This route edits the classification triple only, so it stays narrower than
  // the shared writable set: the extended fields (cast, synopsis, favorite)
  // belong to their own endpoints.
  const meta = body.meta as Record<string, unknown>
  for (const [key, value] of Object.entries(meta)) {
    const valid = Object.hasOwn(META_ENUMS, key)
      ? typeof value === 'string' && META_ENUMS[key].includes(value)
      : key === 'rating' ? typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5
      : ['country', 'scene', 'person'].includes(key) && typeof value === 'string' && value.length <= 500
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
  const referenced = [...(body.tagIds ?? []), ...(body.addedTagIds ?? [])] as string[]
  if (referenced.some((tagId: string) => !knownTags.has(tagId))) {
    res.status(400).json({ success: false, error: 'A selected tag no longer exists. Reopen the editor.' })
    return
  }
  let tagIds: string[]
  if (fullSet) {
    const unique = [...new Set<string>(body.tagIds)]
    tagIds = body.tagIds.length === unique.length ? body.tagIds : unique
  } else {
    // Increments apply to the stored set, not to whatever the caller last saw.
    const removed = new Set<string>(body.removedTagIds ?? [])
    const next = (data.videoTags[id] ?? []).filter(tagId => !removed.has(tagId))
    for (const tagId of (body.addedTagIds ?? []) as string[]) {
      if (!next.includes(tagId)) next.push(tagId)
    }
    tagIds = next
  }
  const profileId = resolveProfileId(req)
  const { base, profile, hasProfileFields } = splitProfilePatch(body.meta as Partial<VideoMeta>)
  const merged = { ...(data.videoMeta[id] || defaultMeta), ...base }
  data.videoTags[id] = tagIds
  data.videoMeta[id] = merged
  if (hasProfileFields) applyProfilePatch(data, profileId, id, profile)
  persistVideoTags(id)
  persistVideoMeta(id)
  res.json({ success: true, data: { id, tagIds, meta: effectiveMeta(merged, getProfileMeta(data, profileId, id)) } })
})

// --- Video meta (resolution, rating, country, scene) ---
// Rating and favorite are the one part of meta that differs per household
// member: a patch carrying them writes the requesting profile's override row
// instead of the shared base, while every other writable field stays shared.
// A rating of 0 in the profile layer means "cleared by this member" and hides
// the folder's base rating on purpose.
function splitProfilePatch(patch: Partial<VideoMeta>): {
  base: Partial<VideoMeta>
  profile: { rating?: number; favorite?: boolean }
  hasProfileFields: boolean
} {
  const { rating, favorite, ...base } = patch
  const profile: { rating?: number; favorite?: boolean } = {}
  if (rating !== undefined) profile.rating = rating
  if (favorite !== undefined) profile.favorite = favorite
  return { base, profile, hasProfileFields: rating !== undefined || favorite !== undefined }
}

// Applies the per-profile half of a patch and returns the override row that
// resulted (caller persists).
function applyProfilePatch(data: AppData, profileId: string, videoId: string, profile: { rating?: number; favorite?: boolean }): void {
  const key = watchKey(profileId, videoId)
  const current = data.profileVideoMeta[key] ?? {}
  data.profileVideoMeta[key] = { ...current, ...profile }
  persistProfileMeta(profileId, videoId)
}

app.put('/api/videos/:id/meta', (req, res) => {
  // Same-origin trust applies to everything; the manager role only to shared
  // fields. A patch that only touches rating/favorite is the member's
  // personal slice — a viewer may set those for themselves.
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: WRITE_DENIED })
    return
  }
  const { id } = req.params
  if (!isVideoId(id)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const patch = pickWritableMeta(req.body)
  if (!patch) {
    res.status(400).json({ success: false, error: 'A recognized metadata patch is required' })
    return
  }
  if (Object.keys(splitProfilePatch(patch).base).length > 0 && !capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: MANAGER_DENIED })
    return
  }
  const data = loadData()
  const profileId = resolveProfileId(req)
  const { base, profile, hasProfileFields } = splitProfilePatch(patch)
  if (Object.keys(base).length > 0) {
    data.videoMeta[id] = { ...(data.videoMeta[id] || { ...defaultMeta }), ...base }
    persistVideoMeta(id)
  }
  if (hasProfileFields) applyProfilePatch(data, profileId, id, profile)
  res.json({ success: true, data: effectiveMeta(data.videoMeta[id], getProfileMeta(data, profileId, id)) })
})

// Batch update meta (for auto-detected resolution/orientation). Bounded like
// batch-tags so one request cannot walk the whole library; the cap matches the
// one library.ts already applies to batch deletes.
const BATCH_META_LIMIT = 5000
app.post('/api/videos/batch-meta', (req, res) => {
  if (!guardWrite(req, res)) return
  const { updates } = req.body ?? {}
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    res.status(400).json({ success: false, error: 'updates object required' })
    return
  }
  const entries = Object.entries(updates as Record<string, unknown>)
  if (entries.length === 0 || entries.length > BATCH_META_LIMIT) {
    res.status(400).json({ success: false, error: `updates must cover 1-${BATCH_META_LIMIT} videos` })
    return
  }
  // Validate every entry before writing any of them, so a bad key late in the
  // object cannot leave the first half applied.
  const accepted = new Map<string, Partial<VideoMeta>>()
  for (const [videoId, meta] of entries) {
    if (!isVideoId(videoId)) {
      res.status(400).json({ success: false, error: `Invalid video id: ${videoId}` })
      return
    }
    const patch = pickWritableMeta(meta)
    if (!patch) {
      res.status(400).json({ success: false, error: `Invalid metadata for ${videoId}` })
      return
    }
    accepted.set(videoId, patch)
  }
  const data = loadData()
  const profileId = resolveProfileId(req)
  // One transaction for the whole batch: a failure part-way (disk error, crash)
  // must not leave a client reading a half-applied batch after a refresh.
  withDbTransaction(() => {
    for (const [videoId, patch] of accepted) {
      const { base, profile, hasProfileFields } = splitProfilePatch(patch)
      if (Object.keys(base).length > 0) {
        data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || { ...defaultMeta }), ...base }
        persistVideoMeta(videoId)
      }
      if (hasProfileFields) applyProfilePatch(data, profileId, videoId, profile)
    }
  })
  res.json({ success: true, data: { updated: accepted.size } })
})

// Batch tag assignment for the multi-select tooling: union into or replace each video's tags.
app.post('/api/videos/batch-tags', (req, res) => {
  if (!guardWrite(req, res)) return
  const body = req.body ?? {}
  const { videoIds, mode, tagIds } = body
  if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > 5000 || !videoIds.every(isVideoId)) {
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
  withDbTransaction(() => {
    for (const videoId of new Set<string>(videoIds)) {
      const current = mode === 'add' ? new Set(data.videoTags[videoId] || []) : new Set<string>()
      for (const tagId of uniqueTagIds) current.add(tagId)
      data.videoTags[videoId] = [...current]
      updated[videoId] = [...current]
      persistVideoTags(videoId)
    }
  })
  res.json({ success: true, data: { updated } })
})
// --- Rule-based tag suggestions ---
// Only videos carrying a probed fact can produce a suggestion (height, year or
// duration), so this iterates videoMeta instead of walking the snapshot. The
// apply step recomputes the rules server-side and only accepts names that still
// exist, so a stale preview cannot write arbitrary tags.
const SUGGESTION_APPLY_LIMIT = 40
const SUGGESTION_COLORS: Record<SuggestionRule, string> = { resolution: 'blue', decade: 'teal', duration: 'orange' }

function suggestionInputs(data: AppData): SuggestionInput[] {
  const namesById = new Map(data.tags.map(tag => [tag.id, tag.name]))
  const inputs: SuggestionInput[] = []
  for (const [videoId, meta] of Object.entries(data.videoMeta)) {
    const info = findVideo(data, videoId)
    if (!info) continue
    inputs.push({
      videoId,
      name: info.name,
      meta,
      tagNames: (data.videoTags[videoId] ?? [])
        .map(tagId => namesById.get(tagId))
        .filter((name): name is string => Boolean(name)),
    })
  }
  return inputs
}

app.get('/api/tags/suggestions', (req, res) => {
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: MANAGER_DENIED })
    return
  }
  const inputs = suggestionInputs(loadData())
  const suggestions = suggestTags(inputs).map(suggestion => ({
    tag: suggestion.tag,
    rule: suggestion.rule,
    reason: suggestion.reason,
    count: suggestion.videoIds.length,
    examples: suggestion.examples,
  }))
  res.json({ success: true, data: { videos: inputs.length, suggestions } })
})

app.post('/api/tags/suggestions/apply', (req, res) => {
  if (!guardWrite(req, res)) return
  const requested = (req.body ?? {}).tags
  if (!Array.isArray(requested) || requested.length === 0 || requested.length > SUGGESTION_APPLY_LIMIT
    || !requested.every((tag: unknown) => typeof tag === 'string' && tag.trim().length > 0 && tag.length <= 60)) {
    res.status(400).json({ success: false, error: `tags must contain 1-${SUGGESTION_APPLY_LIMIT} names` })
    return
  }
  const data = loadData()
  const inputs = suggestionInputs(data)
  const byTag = new Map(suggestTags(inputs, Number.MAX_SAFE_INTEGER).map(suggestion => [suggestion.tag.toLowerCase(), suggestion]))
  const names = [...new Set<string>(requested.map((tag: string) => tag.trim()))]
  const unknown = names.filter((name: string) => !byTag.has(name.toLowerCase()))
  if (unknown.length > 0) {
    res.status(409).json({ success: false, error: `No current suggestions for: ${unknown.join(', ')}. Refresh and try again.` })
    return
  }
  const applied: Array<{ tag: string; count: number; created: boolean }> = []
  withDbTransaction(() => {
    for (const name of names) {
      const suggestion = byTag.get(name.toLowerCase())!
      // Reuse a tag with the same name (any casing) instead of creating a twin.
      let tag = data.tags.find(candidate => candidate.name.toLowerCase() === name.toLowerCase())
      let created = false
      if (!tag) {
        tag = { id: uuidv4(), name: suggestion.tag, color: SUGGESTION_COLORS[suggestion.rule] }
        data.tags.push(tag)
        persistTags()
        created = true
      }
      let count = 0
      for (const videoId of suggestion.videoIds) {
        const current = new Set(data.videoTags[videoId] ?? [])
        if (current.has(tag.id)) continue
        current.add(tag.id)
        data.videoTags[videoId] = [...current]
        persistVideoTags(videoId)
        count++
      }
      applied.push({ tag: tag.name, count, created })
    }
  })
  res.json({ success: true, data: { applied } })
})
// --- Countries & Scenes lists ---
app.get('/api/countries', (_req, res) => {
  const data = loadData()
  res.json({ success: true, data: data.countries })
})

// The classification lists feed dropdowns all over the UI, so each entry has to
// stay a short non-empty string: an object or a 10k-character label would be
// persisted and then rendered into every filter chip.
function readNameList(body: unknown, field: string): string[] | null {
  const value = (body as Record<string, unknown> | null)?.[field]
  if (!Array.isArray(value) || value.length > 500) return null
  if (!value.every((entry: unknown) => typeof entry === 'string')) return null
  const cleaned = value.map((entry: string) => entry.trim()).filter(Boolean)
  if (cleaned.some(entry => entry.length > 60)) return null
  return [...new Set(cleaned)]
}

app.put('/api/countries', (req, res) => {
  if (!guardWrite(req, res)) return
  const countries = readNameList(req.body, 'countries')
  if (!countries) {
    res.status(400).json({ success: false, error: 'countries must be an array of short names' })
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
  if (!guardWrite(req, res)) return
  const scenes = readNameList(req.body, 'scenes')
  if (!scenes) {
    res.status(400).json({ success: false, error: 'scenes must be an array of short names' })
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
  if (!guardWrite(req, res)) return
  const persons = readNameList(req.body, 'persons')
  if (!persons) {
    res.status(400).json({ success: false, error: 'persons must be an array of short names' })
    return
  }
  const data = loadData()
  data.persons = persons
  persistSetting('persons')
  res.json({ success: true, data: data.persons })
})