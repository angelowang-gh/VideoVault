import type express from 'express'
import { isLocalControlRequest, isTrustedWriteRequest } from './access'
import { hasManagerPassword, requestSession, type SessionRole } from './auth'

// --- Capability model: viewer < manager < host ---
//
// host    — requests from the server machine itself. Everything, including the
//           destructive and filesystem-facing surfaces (scan paths, recycle
//           bin, backups, password settings).
// manager — a session created with the manager password (or any session while
//           no manager password is configured — the single-password status
//           quo). Full library organization: tags, metadata, collections,
//           faces, duplicate scanning — but not the host machine's filesystem
//           or password surfaces.
// viewer  — a session created with the plain access password. Watch, search,
//           filter, and record personal data (progress, rating, favorite under
//           their profile), but no shared-library writes.
//
// The trusted-write gate (same-origin CSRF protection) stays in force for
// every write regardless of role — the role sits ON TOP of it, never instead
// of it.

export type Capability = 'viewer' | 'manager' | 'host'

const CAPABILITY_ORDER: Record<Capability, number> = { viewer: 0, manager: 1, host: 2 }

export function requestCapability(req: express.Request): Capability {
  if (isLocalControlRequest(req)) return 'host'
  const session = requestSession(req)
  if (session) return (session.role satisfies SessionRole) as Capability
  // Without any password configured the server is a trusted-LAN setup: every
  // request behaves like a manager session, exactly as before roles existed.
  if (!hasManagerPassword()) return 'manager'
  return 'viewer'
}

export function capabilityAtLeast(req: express.Request, minimum: Capability): boolean {
  return CAPABILITY_ORDER[requestCapability(req)] >= CAPABILITY_ORDER[minimum]
}

// Shared gate for library-organization writes: same-origin trust first (the
// CSRF wording), then the manager role. Returns false after answering.
export function requireTrustedManagerWrite(req: express.Request, res: express.Response): boolean {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Library editing is only available to the host machine or same-origin clients' })
    return false
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return false
  }
  return true
}
