import crypto from 'crypto'
import fs from 'fs'
import type express from 'express'
import { app } from '../app'
import { clientKey, isTrustedWriteRequest } from '../core/access'
import { hashSecret, verifySecret } from '../core/auth'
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
// Password guesses are far more valuable than page loads; a household link
// with a 4-digit code must not be brute-forceable from a script.
const unlockLimiter = createRateLimiter({ capacity: 10, refillPerSecond: 0.05 })

// An unlock is deliberately in-memory: restarting the server asks the
// recipient for the password again, and no grant can outlive the token itself.
// Bounded on all three sides: readShares() drops the grants of every link that
// was revoked or has expired, a revoke drops them at once, and one link holds
// at most SHARE_GRANTS_PER_LINK grants — oldest first — so repeated unlocks
// cannot grow the map without end.
const shareGrants = new Map<string, Set<string>>()
const SHARE_GRANT_COOKIE = 'vv_share_grant'
const SHARE_GRANTS_PER_LINK = 50

// Test seam: the grant table is module state and the VM harness only ever sees
// index.ts. Counts the live grants so a test can watch the table shrink.
export function shareGrantCount(): number {
  let total = 0
  for (const grants of shareGrants.values()) total += grants.size
  return total
}

function readCookie(req: express.Request, name: string): string | null {
  const header = req.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key !== name) continue
    // A hand-edited or truncated cookie can carry a bare '%', and
    // decodeURIComponent throws on it — which used to turn every share page
    // into a 500 for that browser. An unreadable cookie is no cookie.
    try { return decodeURIComponent(rest.join('=')) } catch { return null }
  }
  return null
}

function hasShareAccess(req: express.Request, record: ShareRecord): boolean {
  if (!record.passwordHash) return true
  const raw = readCookie(req, SHARE_GRANT_COOKIE)
  if (!raw) return false
  const separator = raw.indexOf('.')
  if (separator <= 0) return false
  const grant = raw.slice(separator + 1)
  return raw.slice(0, separator) === record.id && shareGrants.get(record.id)?.has(grant) === true
}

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
  const normalized = (Array.isArray(stored) ? stored : [])
    .filter(isValidShareRecord)
    .map(record => ({ ...record, allowDownload: record.allowDownload !== false, passwordHash: record.passwordHash ?? null }))
  const active = pruneShares(normalized)
  // Grants are keyed by link id and live only in memory: a link that was
  // revoked or has expired takes its grants along here, so the map never holds
  // a grant that cannot still open something.
  if (shareGrants.size > 0) {
    const live = new Set(active.map(record => record.id))
    for (const id of shareGrants.keys()) {
      if (!live.has(id)) shareGrants.delete(id)
    }
  }
  return active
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
  if (body.allowDownload !== undefined && typeof body.allowDownload !== 'boolean') {
    res.status(400).json({ success: false, error: 'allowDownload must be a boolean' })
    return
  }
  const password = body.password === undefined || body.password === null || body.password === '' ? null : body.password
  if (password !== null && (typeof password !== 'string' || password.length < 4 || password.length > 64)) {
    res.status(400).json({ success: false, error: 'password must be 4–64 characters' })
    return
  }
  const active = readShares()
  if (active.length >= SHARE_MAX_ACTIVE) {
    res.status(409).json({ success: false, error: `Too many active share links (${SHARE_MAX_ACTIVE}). Revoke one first.` })
    return
  }
  const { record, token } = createShareRecord({
    videoId,
    days,
    allowDownload: body.allowDownload !== false,
    passwordHash: password === null ? null : hashSecret(password),
  })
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
      allowDownload: record.allowDownload,
      hasPassword: record.passwordHash !== null,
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
      allowDownload: record.allowDownload,
      hasPassword: record.passwordHash !== null,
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
  // The record is gone, so the grants could not open anything any more — drop
  // them now rather than at the next prune.
  shareGrants.delete(req.params.id)
  res.json({ success: true, data: { id: req.params.id } })
})

// --- Public read-only surface ---

// Exchanges the per-link password for an HttpOnly grant cookie. The grant lives
// in memory, so a restart simply asks for the password again.
app.post('/api/share/:token/unlock', (req, res) => {
  const token = String(req.params.token ?? '')
  const record = findShareByToken(readShares(), token)
  if (!record) {
    res.status(404).json({ success: false, error: 'Share link not found' })
    return
  }
  if (!record.passwordHash) {
    res.redirect(303, `/s/${token}`)
    return
  }
  const isForm = String(req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded')
  if (!unlockLimiter.take(clientKey(req))) {
    if (isForm) res.redirect(303, `/s/${token}?locked=1`)
    else res.status(429).json({ success: false, error: 'Too many attempts — try again later' })
    return
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  if (!verifySecret(record.passwordHash, password)) {
    if (isForm) res.redirect(303, `/s/${token}?locked=1`)
    else res.status(401).json({ success: false, error: 'Incorrect password' })
    return
  }
  const grant = crypto.randomBytes(24).toString('base64url')
  const grants = shareGrants.get(record.id) ?? new Set<string>()
  grants.add(grant)
  // A Set keeps insertion order: the grant that was minted first goes first,
  // and the browser holding it is simply asked for the password again.
  while (grants.size > SHARE_GRANTS_PER_LINK) {
    const oldest = grants.values().next().value
    if (oldest === undefined) break
    grants.delete(oldest)
  }
  shareGrants.set(record.id, grants)
  const maxAge = Math.max(0, Math.floor((record.expiresAt - Date.now()) / 1000))
  res.setHeader('Set-Cookie', `${SHARE_GRANT_COOKIE}=${record.id}.${grant}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`)
  if (isForm) res.redirect(303, `/s/${token}`)
  else res.json({ success: true, data: { unlocked: true } })
})

app.get('/api/share/:token', (req, res) => {
  if (!publicLimiter.take(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many requests — try again in a moment' })
    return
  }
  const record = resolvePublicShare(req, res)
  if (!record) return
  if (!hasShareAccess(req, record)) {
    res.status(401).json({ success: false, requiresPassword: true, error: 'This link requires a password' })
    return
  }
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
  if (!hasShareAccess(req, record)) {
    res.status(401).json({ success: false, requiresPassword: true, error: 'This link requires a password' })
    return
  }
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
  if (!hasShareAccess(req, record)) {
    res.status(401).json({ success: false, requiresPassword: true, error: 'This link requires a password' })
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
  res.setHeader('Cache-Control', 'no-store')

  // A locked link shows only the password form; nothing about the video (title,
  // poster, stream URL) is sent before the password is verified.
  if (!hasShareAccess(req, record)) {
    const wrong = req.query.locked === '1'
    const limited = req.query.limited === '1'
    res.status(401).type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Password required — VideoVault</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#0b0d17;color:#eceefc;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:grid;place-items:center;padding:24px}
form{width:min(360px,100%);background:#151a2c;border:1px solid #263049;border-radius:14px;padding:22px}
h1{font-size:18px;margin:0 0 4px}
p{color:#9aa0b8;font-size:13px;margin:0 0 16px}
input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid #2d3a56;background:#0f1422;color:inherit;font-size:15px}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:8px;background:#4f6ef7;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
.err{color:#ff8a8a;font-size:12px;margin:0 0 12px}
</style>
</head>
<body>
<form method="post" action="/api/share/${encodeURIComponent(token)}/unlock">
  <h1>This link is password-protected</h1>
  <p>Ask the person who shared it for the password.</p>
  ${wrong ? '<p class="err">That password did not match. Try again.</p>' : ''}
  ${limited ? '<p class="err">Too many attempts. Wait a few minutes and try again.</p>' : ''}
  <input name="password" type="password" placeholder="Password" autocomplete="off" required autofocus>
  <button type="submit">Unlock</button>
</form>
</body>
</html>`)
    return
  }

  const posterTag = poster
    ? `<img class="poster" src="/api/share/${encodeURIComponent(token)}/poster" alt="">`
    : ''
  const downloadTag = record.allowDownload
    ? `<p class="hint"><a href="/api/share/${encodeURIComponent(token)}/stream" download>Download a copy</a></p>`
    : ''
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
.hint a{color:#9fb0ff}
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p class="meta">Shared from VideoVault · read-only${record.allowDownload ? '' : ' · playback only'} · expires ${escapeHtml(expires)}</p>
  <div class="video">
    ${posterTag}
    <video controls preload="metadata" controlsList="${record.allowDownload ? 'nodownload' : 'nodownload noplaybackrate'}" src="/api/share/${encodeURIComponent(token)}/stream"></video>
  </div>
  <p class="hint">This link can be revoked by the host at any time.</p>
  ${downloadTag}
</main>
</body>
</html>`)
})
