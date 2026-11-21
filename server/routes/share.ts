import fs from 'fs'
import type express from 'express'
import { app } from '../app'
import { clientKey, isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { getSettingValue, loadData, persistSettingScalar } from '../core/data'
import { parseRangeHeader, streamFile } from '../core/media'
import { getCoverPath, getPosterPath, getRemuxPath, getThumbPath } from '../core/paths'
import { createRateLimiter } from '../core/rate-limit'
import { lookupVideoRaw } from '../core/scan'
import {
  SHARE_MAX_ACTIVE, createShareRecord, findShareByToken, isShareExpiryDays,
  isValidShareRecord, pruneShares, type ShareRecord,
} from '../core/share-links'

// Three surfaces, deliberately separate:
//   /api/shares…      manager-only management (create/list/revoke)
//   /api/share/:token public read-only metadata, poster and video stream
//   /s/:token         a tiny standalone HTML page for the recipient
// The public pair never touches the library tree; a token maps to exactly one
// video id, and the stream endpoint resolves that id the same way /video-stream
// does. Tokens are stored hashed (core/share-links.ts), so a settings leak does
// not hand out working links.

const SETTINGS_KEY = 'shareLinks'

// Page, metadata and poster hits are cheap but public; a generous bucket stops
// scripted token scanning without getting in the way of a household. The video
// stream is exempt: media players burst many Range requests per seek, and a
// 256-bit token cannot be guessed anyway.
const publicLimiter = createRateLimiter({ capacity: 120, refillPerSecond: 2 })

const MIME_TYPES: Record<string, string> = {
  mp4: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mov: 'video/quicktime', wmv: 'video/x-ms-wmv', flv: 'video/x-flv',
  webm: 'video/webm', m4v: 'video/x-m4v', mpg: 'video/mpeg',
  mpeg: 'video/mpeg', '3gp': 'video/3gpp', ts: 'video/mp2t',
}
// Containers whose browser playback generally needs the generated MP4 twin;
// when one exists it is served to the share recipient too.
const REMUX_EXTENSIONS = new Set(['mkv', 'avi', 'wmv', 'flv', 'mov', 'mpg', 'mpeg', 'ts', 'vob', 'rmvb', 'rm', 'm2ts', 'mts', 'divx', 'f4v'])

function readShares(): ShareRecord[] {
  const stored = getSettingValue<unknown>(SETTINGS_KEY, [])
  if (!Array.isArray(stored)) return []
  return pruneShares(stored.filter(isValidShareRecord))
}

function writeShares(records: ShareRecord[]): void {
  persistSettingScalar(SETTINGS_KEY, pruneShares(records))
}

function managerOnly(req: Parameters<typeof capabilityAtLeast>[0]): boolean {
  return capabilityAtLeast(req, 'manager')
}

function videoTitle(videoId: string, fallback: string): string {
  try {
    const meta = loadData().videoMeta[videoId]
    return meta?.title?.trim() || fallback
  } catch {
    return fallback
  }
}

function publicPosterPath(videoId: string): string | null {
  const candidates = [getCoverPath(videoId), getThumbPath(videoId), getPosterPath(videoId, 320)]
  return candidates.find(candidate => fs.existsSync(candidate)) ?? null
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Resolves the token on a public request. 404 for anything unknown or expired;
// the response is the same shape for both so a scanner learns nothing.
function resolvePublicShare(req: express.Request, res: express.Response): ShareRecord | null {
  const token = typeof req.params.token === 'string' ? req.params.token : ''
  if (!token || token.length > 128) {
    res.status(404).json({ success: false, error: 'Share link not found' })
    return null
  }
  const record = findShareByToken(readShares(), token)
  if (!record) {
    res.status(404).json({ success: false, error: 'Share link not found' })
    return null
  }
  return record
}

app.post('/api/shares', (req, res) => {
  if (!managerOnly(req) || !isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const body = req.body ?? {}
  const videoId = typeof body.videoId === 'string' ? body.videoId : ''
  const resolved = lookupVideoRaw(videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'Video not found' })
    return
  }
  const days = body.expiresInDays === undefined ? 7 : body.expiresInDays
  if (!isShareExpiryDays(days)) {
    res.status(400).json({ success: false, error: 'expiresInDays must be 1, 7 or 30' })
    return
  }
  const active = readShares()
  if (active.length >= SHARE_MAX_ACTIVE) {
    res.status(409).json({ success: false, error: `Too many active share links (${SHARE_MAX_ACTIVE}). Revoke one first.` })
    return
  }
  const { record, token } = createShareRecord({ videoId, days })
  writeShares([record, ...active])
  const title = videoTitle(videoId, resolved.name)
  res.json({
    success: true,
    data: {
      id: record.id,
      videoId,
      name: resolved.name,
      title,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      // Shown once; only the hash is persisted.
      token,
      url: `/s/${token}`,
    },
  })
})

app.get('/api/shares', (req, res) => {
  if (!managerOnly(req)) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const data = readShares().map(record => {
    const resolved = lookupVideoRaw(record.videoId)
    const name = resolved?.name ?? 'Unavailable video'
    return {
      id: record.id,
      videoId: record.videoId,
      name,
      title: videoTitle(record.videoId, name),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    }
  })
  res.json({ success: true, data })
})

app.delete('/api/shares/:id', (req, res) => {
  if (!managerOnly(req) || !isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const shares = readShares()
  const next = shares.filter(record => record.id !== req.params.id)
  if (next.length === shares.length) {
    res.status(404).json({ success: false, error: 'Share link not found' })
    return
  }
  writeShares(next)
  res.json({ success: true, data: { id: req.params.id } })
})

// --- Public read-only surface ---

app.get('/api/share/:token', (req, res) => {
  if (!publicLimiter.take(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many requests — try again in a moment' })
    return
  }
  const record = resolvePublicShare(req, res)
  if (!record) return
  const resolved = lookupVideoRaw(record.videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'This video is no longer available' })
    return
  }
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    success: true,
    data: {
      name: resolved.name,
      title: videoTitle(record.videoId, resolved.name),
      expiresAt: record.expiresAt,
      // Only a boolean: the concrete cache path never leaves the server.
      poster: publicPosterPath(record.videoId) !== null,
    },
  })
})

app.get('/api/share/:token/poster', (req, res) => {
  if (!publicLimiter.take(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many requests — try again in a moment' })
    return
  }
  const record = resolvePublicShare(req, res)
  if (!record) return
  const poster = publicPosterPath(record.videoId)
  if (!poster) {
    res.status(404).json({ success: false, error: 'No poster for this video' })
    return
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'image/jpeg')
  streamFile(poster, res)
})

app.get('/api/share/:token/stream', (req, res) => {
  const record = findShareByToken(readShares(), String(req.params.token ?? ''))
  if (!record) {
    res.status(404).json({ success: false, error: 'Share link not found' })
    return
  }
  const resolved = lookupVideoRaw(record.videoId)
  if (!resolved) {
    res.status(404).json({ success: false, error: 'This video is no longer available' })
    return
  }
  let servePath = resolved.path
  let contentType = MIME_TYPES[resolved.extension] || 'video/mp4'
  const remuxed = getRemuxPath(record.videoId)
  if (REMUX_EXTENSIONS.has(resolved.extension) && fs.existsSync(remuxed)) {
    servePath = remuxed
    contentType = 'video/mp4'
  }
  let size: number
  try {
    size = fs.statSync(servePath).size
  } catch {
    res.status(404).json({ success: false, error: 'This video is no longer available' })
    return
  }
  res.setHeader('Content-Type', contentType)
  res.setHeader('Accept-Ranges', 'bytes')
  // Revocation must take effect immediately, so no shared cache may keep a
  // copy of the media either.
  res.setHeader('Cache-Control', 'no-store')
  const range = parseRangeHeader(req.headers.range, size)
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' })
    res.end()
    return
  }
  if (range) {
    res.writeHead(206, {
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': range.end - range.start + 1,
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    })
    streamFile(servePath, res, range)
    return
  }
  res.writeHead(200, { 'Content-Length': size, 'Content-Type': contentType, 'Cache-Control': 'no-store' })
  streamFile(servePath, res)
})

app.get('/s/:token', (req, res) => {
  if (!publicLimiter.take(clientKey(req))) {
    res.status(429).type('html').send('<!doctype html><meta charset="utf-8"><title>Too many requests</title><p>Too many requests — try again in a moment.</p>')
    return
  }
  const token = typeof req.params.token === 'string' ? req.params.token : ''
  const record = findShareByToken(readShares(), token)
  const resolved = record ? lookupVideoRaw(record.videoId) : null
  if (!record || !resolved) {
    res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Link unavailable — VideoVault</title><body style="margin:0;background:#0b0d17;color:#eceefc;font-family:system-ui;display:grid;place-items:center;min-height:100vh"><p>This share link is invalid, expired or revoked.</p></body>')
    return
  }
  const title = videoTitle(record.videoId, resolved.name)
  const poster = publicPosterPath(record.videoId)
  const expires = new Date(record.expiresAt).toISOString().slice(0, 10)
  const posterTag = poster
    ? `<img class="poster" src="/api/share/${encodeURIComponent(token)}/poster" alt="">`
    : ''
  res.setHeader('Cache-Control', 'no-store')
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} — VideoVault</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#0b0d17;color:#eceefc;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;justify-content:center;padding:24px}
main{width:min(960px,100%)}
h1{font-size:20px;line-height:1.3;margin:0 0 6px}
.meta{margin:0 0 16px;color:#9aa0b8;font-size:13px}
.video{position:relative;background:#000;border-radius:12px;overflow:hidden;aspect-ratio:16/9}
video{display:block;width:100%;height:100%}
.poster{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none}
.hint{color:#9aa0b8;font-size:12px;margin:14px 0 0}
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p class="meta">Shared from VideoVault · read-only · expires ${escapeHtml(expires)}</p>
  <div class="video">
    ${posterTag}
    <video controls preload="metadata" src="/api/share/${encodeURIComponent(token)}/stream"></video>
  </div>
  <p class="hint">This link can be revoked by the host at any time.</p>
</main>
</body>
</html>`)
})
