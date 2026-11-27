import fs from 'fs'
import path from 'path'
import express from 'express'
import { app } from '../../app'
import { lookupVideoRaw } from '../../core/scan'
import { streamFile, isFfmpegQueueFull } from '../../core/media'
import { clientKey, isTrustedWriteRequest } from '../../core/access'
import { capabilityAtLeast } from '../../core/capability'
import { createRateLimiter } from '../../core/rate-limit'
import { ensureSubtitleVtt, listPlaybackTracks, subtitleCachePath, decodeSubtitleBytes, subtitleVariantTokens, SUBTITLE_FILE_EXTENSIONS } from '../../core/subtitles'

// Listing is a cheap probe; fetching a .vtt can convert one track on demand.
export const subtitleLimiter = createRateLimiter({ capacity: 40, refillPerSecond: 3 })

// --- Playback tracks (subtitles + audio) ---
// The player renders one <track> per subtitle entry; each .vtt URL converts the
// sidecar or embedded stream on demand. The same list works for native and
// live-transcode playback: HTML text tracks sit on top of the media element
// regardless of whether hls.js feeds it through MSE.

// Upload (or replace) a sidecar subtitle for one video. The file lands next
// to the video like every other sidecar, so the existing scan/conversion
// chain picks it up with no new state to maintain; the same-name target is
// the documented replace semantics. Manager-only: writing into the user's
// media folders is a library-organizing write.
export const SUBTITLE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024
app.post('/api/videos/:videoId/subtitles', express.json({ limit: '16mb' }), (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Subtitle uploads are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const { videoId } = req.params
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const body = req.body ?? {}
  const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
  const contentBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : ''
  // '/', '\' and '..' stay out of the target name: the file must land next to
  // the video, never at an attacker-chosen path.
  const hasSeparator = filename.includes('/') || filename.includes('\\') || filename.includes('..')
  if (!filename || filename.length > 255 || hasSeparator) {
    res.status(400).json({ success: false, error: 'A subtitle file name is required' })
    return
  }
  const ext = path.extname(filename).toLowerCase()
  if (!SUBTITLE_FILE_EXTENSIONS.has(ext)) {
    res.status(400).json({ success: false, error: 'Only .srt, .vtt, .ass and .ssa files are supported' })
    return
  }
  let raw: Buffer
  try {
    raw = Buffer.from(contentBase64, 'base64')
  } catch {
    res.status(400).json({ success: false, error: 'contentBase64 is not valid base64' })
    return
  }
  if (raw.length === 0 || raw.length > SUBTITLE_UPLOAD_MAX_BYTES) {
    res.status(400).json({ success: false, error: 'Subtitle content must be between 1 byte and 10 MB' })
    return
  }
  // Target name: the video base plus whatever language/variant tokens the
  // uploaded name carried ("movie.chs.forced.srt" -> "video.chs.forced.srt"),
  // so replacing keeps the same sidecar id and the conversion cache
  // invalidates naturally through the file mtime.
  const videoBase = path.basename(resolved.path, path.extname(resolved.path))
  const uploadedBase = path.basename(filename, ext)
  const tokens = subtitleVariantTokens(uploadedBase)
  const targetName = `${videoBase}${tokens.length > 0 ? '.' + tokens.join('.') : ''}${ext}`
  const targetPath = path.join(path.dirname(resolved.path), targetName)
  try {
    // Normalized to UTF-8 on write: the conversion chain then treats the
    // file like any other, and GBK uploads keep their characters.
    fs.writeFileSync(targetPath, Buffer.from(decodeSubtitleBytes(raw), 'utf8'))
  } catch (err) {
    res.status(500).json({ success: false, error: `Writing the subtitle failed: ${err instanceof Error ? err.message : 'unknown error'}` })
    return
  }
  res.json({ success: true, data: { filename: targetName } })
})

app.get('/api/videos/:videoId/tracks', async (req, res) => {
  try {
    // The first call per video runs a header probe, so it needs the same
    // per-client budget as the other job-triggering GETs.
    if (!subtitleLimiter.take(clientKey(req))) {
      res.status(429).json({ success: false, error: 'Too many track requests — try again in a moment' })
      return
    }
    const { videoId } = req.params
    const resolved = lookupVideoRaw(videoId)
    if (!resolved) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    const tracks = await listPlaybackTracks(videoId, resolved.path)
    res.json({ success: true, data: tracks })
  } catch (err) {
    if (isFfmpegQueueFull(err)) {
      // The track list is temporarily unknowable, not empty: the player should
      // retry instead of treating embedded tracks as absent.
      res.status(503).json({ success: false, error: 'The media probe is busy — try again in a moment' })
      return
    }
    console.error('[playback-tracks] failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Could not read this video\'s tracks' })
  }
})

app.get('/api/videos/:videoId/subtitles/:file', async (req, res) => {
  try {
    const { videoId } = req.params
    // Sidecar ids are `sc-<hash>`, embedded ones `em-<stream ordinal>`; the
    // strict shape keeps path separators and traversal attempts out.
    const file = String(req.params.file)
    const match = /^((?:sc-[0-9a-f]{1,16})|(?:em-\d{1,3}))\.vtt$/i.exec(file)
    if (!match) {
      res.status(404).json({ success: false, error: 'Not found' })
      return
    }
    if (!subtitleLimiter.take(clientKey(req))) {
      res.status(429).json({ success: false, error: 'Too many subtitle requests' })
      return
    }
    const trackId = match[1]
    const resolved = lookupVideoRaw(videoId)
    if (!resolved) {
      res.status(404).json({ success: false, error: 'Video not found' })
      return
    }
    const { subtitles } = await listPlaybackTracks(videoId, resolved.path)
    const track = subtitles.find(entry => entry.id === trackId)
    if (!track) {
      res.status(404).json({ success: false, error: 'Subtitle track not found' })
      return
    }
    let ready: boolean
    try {
      ready = await ensureSubtitleVtt(videoId, resolved.path, track)
    } catch (err) {
      if (isFfmpegQueueFull(err)) {
        res.status(503).json({ success: false, error: 'The subtitle converter is busy — try again in a moment' })
        return
      }
      throw err
    }
    if (!ready) {
      res.status(404).json({ success: false, error: 'This subtitle track could not be converted' })
      return
    }
    const cachePath = subtitleCachePath(videoId, track.id)
    const stat = fs.statSync(cachePath)
    res.writeHead(200, {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Content-Length': stat.size,
      // Short-lived: regenerating a sidecar is as cheap as re-reading it, and a
      // subtitle file edited next to the video should show up on the next play.
      // Private: subtitle text is content, not a shared proxy asset.
      'Cache-Control': 'private, max-age=300',
    })
    streamFile(cachePath, res)
  } catch (err) {
    if (isFfmpegQueueFull(err)) {
      res.status(503).json({ success: false, error: 'The media probe is busy — try again in a moment' })
      return
    }
    console.error('[subtitle-vtt] failed:', err)
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Subtitle unavailable' })
  }
})
