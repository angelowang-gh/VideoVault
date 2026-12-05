import { createHash, timingSafeEqual } from 'node:crypto'

// A read-only credential for /api/metrics, and nothing else.
//
// Without it the scrape target answers the host machine, or a browser session
// when an access password is set — and a session can write. A monitor on
// another machine needs something that grants the scrape and nothing more:
// VIDEOVAULT_METRICS_TOKEN, sent as `Authorization: Bearer <token>`, unlocks
// exactly one GET route. It is compared through its SHA-256 digest so the
// comparison neither leaks by timing nor by length, and it is never logged
// (the request log prints the path, and a token has no business in a URL).
//
// Too short a value is refused rather than honoured: at 8 characters a token
// can be guessed at the speed a LAN allows. Refused means the variable is
// ignored and /api/metrics stays host-only — with a line in the log, once.
export const METRICS_TOKEN_ENV = 'VIDEOVAULT_METRICS_TOKEN'
export const METRICS_TOKEN_MIN_LENGTH = 16
export const METRICS_PATH = '/api/metrics'

let warnedAboutLength = false

function configuredToken(): string | null {
  const raw = process.env[METRICS_TOKEN_ENV]
  if (raw === undefined || raw === '') return null
  if (raw.length < METRICS_TOKEN_MIN_LENGTH) {
    if (!warnedAboutLength) {
      warnedAboutLength = true
      console.error(`[metrics] ${METRICS_TOKEN_ENV} is shorter than ${METRICS_TOKEN_MIN_LENGTH} characters — ignored; /api/metrics stays available to the host only`)
    }
    return null
  }
  return raw
}

export function metricsTokenConfigured(): boolean {
  return configuredToken() !== null
}

export function requestHasMetricsToken(req: { headers: { authorization?: string | undefined } }): boolean {
  const token = configuredToken()
  if (!token) return false
  const header = req.headers.authorization
  const match = typeof header === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null
  if (!match) return false
  const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()
  return timingSafeEqual(digest(match[1]), digest(token))
}
