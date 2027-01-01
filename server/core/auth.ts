import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { URL } from 'url'
import express from 'express'
import { clientKey, isLocalControlRequest } from './access'
import { DATA_DIR } from './paths'
import { METRICS_PATH, requestHasMetricsToken } from './metrics-token'

// --- Access password (opt-in LAN protection) ---
// One shared password for the whole household: while set, only the host
// machine (isLocalControlRequest) and browsers holding a session cookie get
// through. With no password the server behaves exactly as before — a trusted
// single-LAN setup. The hash lives in data/auth.json (never inside the
// settings table, so it cannot ride along in app-data exports).
//
// The DLNA protocol cannot authenticate, so a set password also pins DLNA
// sharing off (enforced in routes/dlna.ts and the settings switch route).

const AUTH_FILE = path.join(DATA_DIR, 'auth.json')
const SESSION_COOKIE = 'vv_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const SCRYPT_KEYLEN = 32

let passwordHash: string | null = readStoredHash().passwordHash
let managerPasswordHash: string | null = readStoredHash().managerPasswordHash

// VIDEOVAULT_PASSWORD is authoritative at boot: adopt it unless the stored
// hash already matches (a matching hash must not wipe live sessions).
const envPassword = process.env.VIDEOVAULT_PASSWORD
if (typeof envPassword === 'string' && envPassword.length > 0) {
  if (!(passwordHash && verifyAgainst(passwordHash, envPassword))) {
    storePasswordHash(hashPassword(envPassword))
    console.log('[auth] access password adopted from VIDEOVAULT_PASSWORD')
  }
}

function readStoredHash(): { passwordHash: string | null; managerPasswordHash: string | null } {
  try {
    const raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')) as { passwordHash?: unknown; managerPasswordHash?: unknown }
    return {
      passwordHash: typeof raw.passwordHash === 'string' && raw.passwordHash.includes(':') ? raw.passwordHash : null,
      // The manager hash may legitimately be absent (single-password
      // deployments keep the household-wide manager default).
      managerPasswordHash: typeof raw.managerPasswordHash === 'string' && raw.managerPasswordHash.includes(':') ? raw.managerPasswordHash : null,
    }
  } catch {
    return { passwordHash: null, managerPasswordHash: null }
  }
}

function storePasswordHash(hash: string | null | undefined, managerHash?: string | null): void {
  if (hash !== undefined) passwordHash = hash
  if (managerHash !== undefined) managerPasswordHash = managerHash
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    if (passwordHash === null && managerPasswordHash === null) fs.rmSync(AUTH_FILE, { force: true })
    else fs.writeFileSync(AUTH_FILE, JSON.stringify({
      ...(passwordHash !== null ? { passwordHash } : {}),
      ...(managerPasswordHash !== null ? { managerPasswordHash } : {}),
    }, null, 2))
  } catch (err) {
    console.error('[auth] persisting auth.json failed:', err instanceof Error ? err.message : err)
  }
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex')
  return `${salt}:${crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex')}`
}

function verifyAgainst(stored: string, password: string): boolean {
  const [salt, expectedHex] = stored.split(':')
  if (!salt || !expectedHex) return false
  const actual = crypto.scryptSync(password, salt, SCRYPT_KEYLEN)
  const expected = Buffer.from(expectedHex, 'hex')
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

export function hasPassword(): boolean {
  return passwordHash !== null
}

// --- Cast tokens ---
// A TV renderer fetches the media itself and cannot carry the session cookie,
// so with a password set every cast would 401 at /video-stream. The signed-in
// browser mints a short-lived token bound to one video id; the stream routes
// accept it in the query string and propagate it into the HLS playlists.
// The secret is per process: restarting the server invalidates outstanding
// tokens, which is the right lifetime for a casting session. It is also
// rotated with the access password (see setPassword), so a token minted while
// the library was open cannot outlive the moment it is locked.
const CAST_TOKEN_TTL_MS = 2 * 60 * 60 * 1000
let castSecret = crypto.randomBytes(32)

function castSignature(videoId: string, expiresAt: number): string {
  return crypto.createHmac('sha256', castSecret).update(`${videoId}:${expiresAt}`).digest('base64url')
}

export function revokeCastTokens(): void {
  castSecret = crypto.randomBytes(32)
}

export function createCastToken(videoId: string, now = Date.now()): { token: string; expiresAt: number } {
  const expiresAt = now + CAST_TOKEN_TTL_MS
  return { token: `${expiresAt}.${castSignature(videoId, expiresAt)}`, expiresAt }
}

export function verifyCastToken(videoId: string, token: unknown, now = Date.now()): boolean {
  if (typeof token !== 'string' || token.length > 200) return false
  const separator = token.indexOf('.')
  if (separator <= 0) return false
  const expiresAt = Number(token.slice(0, separator))
  const signature = token.slice(separator + 1)
  if (!Number.isFinite(expiresAt) || expiresAt < now || !signature) return false
  const expected = Buffer.from(castSignature(videoId, expiresAt))
  const actual = Buffer.from(signature)
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

export function hasManagerPassword(): boolean {
  return managerPasswordHash !== null
}

export function verifyManagerPassword(password: string): boolean {
  return managerPasswordHash !== null && verifyAgainst(managerPasswordHash, password)
}

// The manager password is optional: while unset, every successful sign-in is
// a manager session (the single-password status quo). Setting or clearing it
// drops every session — a role change must never leave stale-role cookies
// behind.
export function setManagerPassword(password: string | null): void {
  if (password === null || password.length === 0) {
    storePasswordHash(undefined, null)
  } else {
    storePasswordHash(undefined, hashPassword(password))
  }
  destroyAllSessions()
}

// Shared scrypt helpers for other short-secret stores (the per-profile switch
// PIN lives in the profiles table, not in auth.json — it protects nothing the
// access password does not already gate, and it must travel with the library
// export).
export function hashSecret(secret: string): string {
  return hashPassword(secret)
}

export function verifySecret(stored: string | null, secret: string): boolean {
  return stored !== null && verifyAgainst(stored, secret)
}

export function verifyPassword(password: string): boolean {
  return passwordHash !== null && verifyAgainst(passwordHash, password)
}

// Empty string clears the password (back to open-LAN mode). Any change drops
// every live session and every cast token so no credential issued under the
// previous setting outlives it — a cast token minted on an open library must
// not keep streaming after a password goes on.
export function setPassword(password: string): void {
  if (password.length === 0) {
    storePasswordHash(null)
  } else {
    storePasswordHash(hashPassword(password))
    destroyAllSessions()
  }
  revokeCastTokens()
}

// --- Sessions (in-memory on purpose: a restart signs everyone out instead of
// leaving bearer tokens on disk) ---
// A session carries the role it was created with: signing in with the manager
// password grants 'manager', the plain access password grants 'viewer'. There
// is no per-session elevation — switching roles means signing in again.
export type SessionRole = 'viewer' | 'manager'

interface SessionRecord { expiresAt: number; role: SessionRole }
const sessions = new Map<string, SessionRecord>()

const SESSION_MAX_COUNT = 500
export function createSession(role: SessionRole): string {
  const token = crypto.randomBytes(32).toString('hex')
  sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS, role })
  if (sessions.size > SESSION_MAX_COUNT) {
    const now = Date.now()
    for (const [existing, record] of sessions) {
      if (record.expiresAt <= now) sessions.delete(existing)
    }
    // 500 was a soft cap: a LAN full of devices with long-lived sessions could
    // grow the map without bound. The oldest tokens go first.
    while (sessions.size > SESSION_MAX_COUNT) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined) break
      sessions.delete(oldest)
    }
  }
  return token
}

function sessionValid(token: string): boolean {
  const record = sessions.get(token)
  if (record === undefined) return false
  if (Date.now() > record.expiresAt) {
    sessions.delete(token)
    return false
  }
  return true
}

export function requestSession(req: express.Request): SessionRecord | null {
  const token = readSessionToken(req)
  if (token === null || !sessionValid(token)) return null
  return sessions.get(token)!
}

function destroyAllSessions(): void {
  sessions.clear()
}

// Secure only when the request actually arrived over TLS — req.secure is true
// behind a TLS-terminating proxy once VIDEOVAULT_TRUST_PROXY=1 is set, and
// always false on the default plain HTTP listener (where the flag would make
// the cookie unsendable and log every device out on every request).
export function sessionCookieHeader(req: express.Request, res: express.Response, token: string): void {
  const secure = req.secure ? '; Secure' : ''
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`)
}

export function clearSessionCookieHeader(req: express.Request, res: express.Response): void {
  const secure = req.secure ? '; Secure' : ''
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=0`)
}

function readSessionToken(req: express.Request): string | null {
  const header = req.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === SESSION_COOKIE) return part.slice(eq + 1).trim()
  }
  return null
}

export function requestAuthenticated(req: express.Request): boolean {
  const token = readSessionToken(req)
  return token !== null && sessionValid(token)
}

// Logout must kill the token server-side, not just drop the cookie.
export function destroyRequestSession(req: express.Request): void {
  const token = readSessionToken(req)
  if (token !== null) sessions.delete(token)
}

// --- Login throttling: per-IP fixed window, enough to make brute force
// pointless on a home LAN without growing unbounded ---
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_FAILURES = 8
// A failed attempt from an address that never tries again used to leave its
// window entry behind forever. The cap is far above any real LAN's device count.
const LOGIN_FAILURES_MAX_ENTRIES = 1000
const loginFailures = new Map<string, { count: number; windowStart: number }>()

function loginBlocked(remote: string): boolean {
  const entry = loginFailures.get(remote)
  if (!entry) return false
  if (Date.now() - entry.windowStart > LOGIN_WINDOW_MS) {
    loginFailures.delete(remote)
    return false
  }
  return entry.count >= LOGIN_MAX_FAILURES
}

function recordLoginFailure(remote: string): void {
  const now = Date.now()
  const entry = loginFailures.get(remote)
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    loginFailures.set(remote, { count: 1, windowStart: now })
  } else {
    entry.count += 1
  }
  if (loginFailures.size > LOGIN_FAILURES_MAX_ENTRIES) pruneLoginFailures(now)
}

function pruneLoginFailures(now = Date.now()): void {
  for (const [remote, entry] of loginFailures) {
    if (now - entry.windowStart > LOGIN_WINDOW_MS) loginFailures.delete(remote)
  }
  while (loginFailures.size > LOGIN_FAILURES_MAX_ENTRIES) {
    const oldest = loginFailures.keys().next().value
    if (oldest === undefined) break
    loginFailures.delete(oldest)
  }
}

// --- The gate: mounted first in app.ts, ahead of every route and body
// parser. Surfaces that must stay reachable without a session: the /auth
// login page itself, /dlna (renderers cannot authenticate — routes/dlna.ts
// answers 404 there while a password is set), and everything from the host
// machine. API-ish paths answer 401 JSON; document navigations bounce to the
// login page. ---
function authGate(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!hasPassword()) { next(); return }
  if (isLocalControlRequest(req)) { next(); return }
  if (req.path === '/auth' || req.path.startsWith('/auth/')) { next(); return }
  if (req.path.startsWith('/dlna')) { next(); return }
  // Health is the one API a monitor must reach without credentials; it exposes
  // no library data, only whether the service is alive and its dependencies are.
  if (req.path === '/api/health') { next(); return }
  // The scrape token is the credential for exactly one read-only route. It has
  // to be honoured here, ahead of the session check, or a monitor on another
  // machine could never reach /api/metrics to present it; the route itself
  // checks it again, so nothing else is ever answered to a token bearer.
  if (req.path === METRICS_PATH && (req.method === 'GET' || req.method === 'HEAD') && requestHasMetricsToken(req)) { next(); return }
  // A share link is itself the credential: the manager mints it deliberately,
  // and the recipient has no account. Only the public read-only surfaces are
  // exempt — /api/shares (create/list/revoke) stays behind the gate.
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (req.path.startsWith('/api/share/') || req.path === '/s' || req.path.startsWith('/s/')) { next(); return }
  }
  if (requestAuthenticated(req)) { next(); return }
  // A cast renderer carries no cookie: a signed token bound to this video id is
  // its credential. Only the media and artwork it needs are unlocked.
  if (req.method === 'GET' || req.method === 'HEAD') {
    const parts = req.path.split('/')
    const castVideoId = req.path.startsWith('/video-stream/')
      ? parts[2]
      : req.path.startsWith('/api/thumbnails/') ? parts[3] : null
    if (castVideoId && verifyCastToken(castVideoId, req.query.token)) { next(); return }
  }

  const apiSurface = req.path.startsWith('/api') || req.path.startsWith('/video-stream')
  const writeVerb = req.method !== 'GET' && req.method !== 'HEAD'
  if (apiSurface || writeVerb) {
    res.status(401).json({ success: false, error: 'Authentication required — sign in at /auth' })
    return
  }
  res.redirect(302, `/auth?next=${encodeURIComponent(sanitizeNext(req.originalUrl) ?? '/')}`)
}

// Only same-app paths may be used as a post-login target. It has to be a
// string that starts with a single "/", and it still has to point at this app
// once a browser has parsed it. A browser reads "\" as "/" in an http URL, so
// "/\evil.example" is a protocol-relative URL to another host although it
// starts with one slash — the earlier "no //" rule let it through, and the
// login page then sent a freshly signed-in browser to that host. Parsing the
// value is what settles it: the result has to stay on the origin it was
// resolved against, and only its path, query and fragment are handed out —
// and that path is checked too, because parsing can produce one: "/..//host"
// stays on the origin but shortens to the path "//host", which names the
// other host again the moment a browser reads it back.
// A value that is not a string — a repeated query parameter arrives as an
// array — is not a target, rather than a 500 from the login it interrupted.
// C0 controls and DEL have no place in a link's target. A code-point scan
// rather than a pattern: the range would have to be written with control
// character escapes, which is exactly what no-control-regex objects to.
function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function sanitizeNext(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return null
  if (url.includes('\\') || hasControlCharacter(url)) return null
  try {
    const resolved = new URL(url, 'http://videovault.invalid')
    if (resolved.origin !== 'http://videovault.invalid') return null
    const target = `${resolved.pathname}${resolved.search}${resolved.hash}`
    if (target.startsWith('//')) return null
    return target
  } catch {
    return null
  }
}

// Bucket by the same clientKey every other limiter uses. Behind a reverse
// proxy every socket is the proxy address — a raw-remote bucket let one bad
// client lock out the whole household for 15 minutes.
export function loginRateLimited(req: express.Request, res: express.Response): boolean {
  if (loginBlocked(clientKey(req))) {
    res.status(429).json({ success: false, error: 'Too many failed attempts — try again later' })
    return true
  }
  return false
}

export function noteLoginFailure(req: express.Request): void {
  recordLoginFailure(clientKey(req))
}

export function noteLoginSuccess(req: express.Request): void {
  loginFailures.delete(clientKey(req))
}

// Test hooks: each fixture compiles a fresh module, but one fixture may run
// several scenarios — reset the in-memory maps between them.
function resetInMemoryState(): void {
  sessions.clear()
  loginFailures.clear()
}

export {
  authGate, sanitizeNext,
  resetInMemoryState as __resetInMemoryState,
}
