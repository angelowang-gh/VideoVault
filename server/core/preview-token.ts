import { createHash, randomUUID } from 'node:crypto'

// --- Preview tokens for destructive endpoints ---
// The face-merge flow proved the pattern: a preview endpoint reports what a
// destructive action will touch and hands back a token derived from that exact
// scope; the write endpoint refuses to run unless it receives the token for the
// scope it is about to apply. A stale preview (the tag gained videos in another
// tab, the list grew) therefore fails instead of running wider than the user
// agreed to. The secret is per process — previews are acted on immediately,
// and a restart legitimately invalidates them.

const PREVIEW_SECRET = randomUUID()

// Stable serialization: key order must not change the token, or two
// semantically equal scopes would produce different tokens.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function previewToken(scope: string, payload: unknown): string {
  return createHash('sha256')
    .update(PREVIEW_SECRET)
    .update(scope)
    .update(canonical(payload))
    .digest('hex')
    .slice(0, 32)
}

export function verifyPreviewToken(scope: string, payload: unknown, token: unknown): boolean {
  if (typeof token !== 'string' || token.length !== 32) return false
  return previewToken(scope, payload) === token
}
