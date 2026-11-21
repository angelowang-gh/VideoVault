import fs from 'fs'
import path from 'path'
import express from 'express'
import { app } from '../app'
import { clientKey, isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { loadData } from '../core/data'
import { createRateLimiter } from '../core/rate-limit'
import { lookupVideoRaw } from '../core/scan'
import { decodeSubtitleBytes } from '../core/subtitles'
import { deriveMetadataQuery } from '../core/metadata-online'
import {
  ONLINE_SUBTITLE_LANGUAGES, OpenSubtitlesError, downloadOpenSubtitles,
  isOpenSubtitlesConfigured, searchOpenSubtitles,
} from '../core/opensubtitles'

// Search is cheap for us but counts against the OpenSubtitles key; downloads
// also spend the account's daily quota, so they get a much smaller budget.
const searchLimiter = createRateLimiter({ capacity: 10, refillPerSecond: 0.2 })
const downloadLimiter = createRateLimiter({ capacity: 5, refillPerSecond: 0.05 })
const SUPPORTED = new Set<string>(ONLINE_SUBTITLE_LANGUAGES.map(entry => entry.code))

function languageOr(value: unknown): string {
  return typeof value === 'string' && SUPPORTED.has(value) ? value : 'zh-cn'
}

function seriesInfo(fileName: string): { season: number | null; episode: number | null } {
  const match = /[Ss](\d{1,2})[\s._-]*[Ee](\d{1,3})/.exec(fileName)
  return match ? { season: Number(match[1]), episode: Number(match[2]) } : { season: null, episode: null }
}

// Read-only search from the player. A missing API key is not an error: the
// response says so, which lets the subtitle panel explain it in place instead
// of showing a failed toast.
app.get('/api/subtitles/online/search', async (req, res) => {
  if (!searchLimiter.take(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many subtitle searches — try again in a moment' })
    return
  }
  const videoId = typeof req.query.videoId === 'string' ? req.query.videoId : ''
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const language = languageOr(req.query.language)
  if (!isOpenSubtitlesConfigured()) {
    res.json({ success: true, data: { configured: false, results: [], languages: ONLINE_SUBTITLE_LANGUAGES } })
    return
  }

  const meta = loadData().videoMeta[videoId]
  const parsed = deriveMetadataQuery(resolved.name, null)
  const { season, episode } = seriesInfo(resolved.name)
  try {
    const results = await searchOpenSubtitles({
      title: meta?.title?.trim() || parsed.title,
      year: meta?.year ?? parsed.year,
      season,
      episode,
      language,
    })
    res.json({ success: true, data: { configured: true, results, languages: ONLINE_SUBTITLE_LANGUAGES } })
  } catch (err) {
    const status = err instanceof OpenSubtitlesError ? err.status : 502
    res.status(status).json({ success: false, error: (err as Error).message })
  }
})

// Saving a downloaded subtitle writes next to the media, exactly like an
// upload, so the manager capability and the trusted-write rule apply.
app.post('/api/subtitles/online/download', express.json(), async (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Downloading subtitles is only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!downloadLimiter.take(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many subtitle downloads — try again in a moment' })
    return
  }
  const body = req.body ?? {}
  const resolved = lookupVideoRaw(typeof body.videoId === 'string' ? body.videoId : '')
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const fileId = Number(body.fileId)
  if (!Number.isInteger(fileId) || fileId <= 0) {
    res.status(400).json({ success: false, error: 'A valid OpenSubtitles file id is required' })
    return
  }
  const language = languageOr(body.language)

  try {
    const downloaded = await downloadOpenSubtitles(fileId, language)
    const text = decodeSubtitleBytes(downloaded.bytes)
    if (!text.trim()) {
      res.status(422).json({ success: false, error: 'The downloaded subtitle is empty' })
      return
    }
    // The language token makes the track appear as "Chinese (Simplified)" in
    // the existing sidecar menu, with no extra state to keep in sync.
    const videoBase = path.basename(resolved.path, path.extname(resolved.path))
    const targetName = `${videoBase}.${language}.srt`
    fs.writeFileSync(path.join(path.dirname(resolved.path), targetName), Buffer.from(text, 'utf8'))
    res.json({ success: true, data: { filename: targetName, language } })
  } catch (err) {
    const status = err instanceof OpenSubtitlesError ? err.status : 500
    res.status(status).json({ success: false, error: (err as Error).message })
  }
})
