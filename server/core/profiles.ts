import type express from 'express'
import { DEFAULT_PROFILE_ID, loadData } from './data'

// --- Current household profile ---
// The profile is a per-browser preference, not an identity: the chosen member
// id travels in a long-lived cookie and every per-profile read/write (watch
// progress, rating, favorite, history) resolves through here. An unknown or
// missing cookie falls back to the default profile, so a stale cookie (the
// profile was deleted on the host) never errors — it just lands on the shared
// member until the user picks again.

const PROFILE_COOKIE = 'vv_profile'
// One year: the choice should outlive sessions comfortably. Switching always
// refreshes it; a cookie past its age simply falls back to the default.
const PROFILE_COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60

function readProfileCookie(req: express.Request): string | null {
  const header = req.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === PROFILE_COOKIE) return part.slice(eq + 1).trim()
  }
  return null
}

// The profile every per-profile read/write for this request belongs to.
export function resolveProfileId(req: express.Request): string {
  const requested = readProfileCookie(req)
  if (requested) {
    // The list lives in memory, so the check is free and cannot be fooled by
    // a cookie naming a profile that no longer exists.
    if (loadData(true).profiles.some(profile => profile.id === requested)) return requested
  }
  return DEFAULT_PROFILE_ID
}

// Secure mirrors the session cookie: only set when the request actually
// arrived over TLS (directly or behind a trusted proxy).
export function profileCookieHeader(req: express.Request, res: express.Response, profileId: string): void {
  const secure = req.secure ? '; Secure' : ''
  res.setHeader('Set-Cookie',
    `${PROFILE_COOKIE}=${profileId}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${PROFILE_COOKIE_MAX_AGE_S}`)
}

export function clearProfileCookieHeader(req: express.Request, res: express.Response): void {
  const secure = req.secure ? '; Secure' : ''
  res.setHeader('Set-Cookie', `${PROFILE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`)
}
