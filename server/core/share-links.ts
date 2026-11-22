import crypto from 'crypto'

// Read-only share links: a manager mints a link for one video, and anyone who
// holds it can watch (never edit, never browse the library). Only the SHA-256
// of the token is stored, so a stolen database or backup cannot be replayed as
// a working link; the raw token leaves the server exactly once, at creation.
export interface ShareRecord {
  id: string
  videoId: string
  tokenHash: string
  createdAt: number
  expiresAt: number
  // Older records predate these two fields; readShares() normalises the
  // defaults (downloads allowed, no extra password) instead of dropping links.
  allowDownload: boolean
  passwordHash: string | null
}

// 32 random bytes → 43 base64url characters. Guessing one is infeasible, which
// is what lets the public endpoints skip per-token login throttling.
export const SHARE_TOKEN_BYTES = 32
export const SHARE_EXPIRY_DAYS = [1, 7, 30] as const
// A bound on the settings row: expired records are pruned on every read, and
// a manager who needs more can revoke old links first.
export const SHARE_MAX_ACTIVE = 200

export type ShareExpiryDays = (typeof SHARE_EXPIRY_DAYS)[number]

export function hashShareToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export function newShareToken(): string {
  return crypto.randomBytes(SHARE_TOKEN_BYTES).toString('base64url')
}

export function createShareRecord(
  input: { videoId: string; days: number; now?: number; allowDownload?: boolean; passwordHash?: string | null },
): { record: ShareRecord; token: string } {
  const token = newShareToken()
  const now = input.now ?? Date.now()
  const record: ShareRecord = {
    id: crypto.randomUUID(),
    videoId: input.videoId,
    tokenHash: hashShareToken(token),
    createdAt: now,
    expiresAt: now + input.days * 24 * 60 * 60 * 1000,
    allowDownload: input.allowDownload !== false,
    passwordHash: input.passwordHash ?? null,
  }
  return { record, token }
}

export function isShareActive(record: ShareRecord, now = Date.now()): boolean {
  return record.expiresAt > now
}

export function pruneShares(records: ShareRecord[], now = Date.now()): ShareRecord[] {
  return records.filter(record => isShareActive(record, now))
}

// Hash lookup rather than string compare: the stored value is already a digest,
// and comparing digests avoids leaking the token prefix through timing.
export function findShareByToken(records: ShareRecord[], token: string, now = Date.now()): ShareRecord | null {
  if (!token) return null
  const hash = hashShareToken(token)
  return records.find(record => record.tokenHash === hash && isShareActive(record, now)) ?? null
}

export function isValidShareRecord(value: unknown): value is ShareRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as ShareRecord
  return typeof record.id === 'string'
    && typeof record.videoId === 'string'
    && typeof record.tokenHash === 'string'
    && /^[0-9a-f]{64}$/.test(record.tokenHash)
    && Number.isFinite(record.createdAt)
    && Number.isFinite(record.expiresAt)
    && (record.allowDownload === undefined || typeof record.allowDownload === 'boolean')
    && (record.passwordHash === undefined || record.passwordHash === null || typeof record.passwordHash === 'string')
}

export function isShareExpiryDays(value: unknown): value is ShareExpiryDays {
  return SHARE_EXPIRY_DAYS.includes(value as ShareExpiryDays)
}
