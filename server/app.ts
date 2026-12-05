import express from 'express'
import compression from 'compression'
import { performance } from 'node:perf_hooks'
import { isLocalControlRequest, hostAllowed, clientKey } from './core/access'
import { authGate } from './core/auth'
import { logInfo } from './core/logger'
import { recordRequest, routeTemplateOf } from './core/metrics'
import { TRUST_PROXY, TRUST_PROXY_HOPS } from './core/server-config'

const app = express()
// Do not advertise the runtime. The rest of the response headers are set once,
// ahead of every route (including the host gate) so blocked pages are covered
// too. The CSP leaves the SPA's Vite assets and its blob/data media working.
app.disable('x-powered-by')
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join('; '))
  next()
})
// The EADDRINUSE message has always told operators to set PORT, but nothing
// ever read it. A plain integer wins; anything unparsable keeps the default so
// a stray PORT= from the environment cannot break startup.
const DEFAULT_PORT = 3001
function resolvePort(): number {
  const raw = process.env.PORT
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    console.warn(`[startup] ignoring invalid PORT="${raw}" — using ${DEFAULT_PORT}`)
    return DEFAULT_PORT
  }
  return parsed
}
const PORT = resolvePort()

// Forwarded headers are ignored unless the deployment declared a reverse
// proxy (VIDEOVAULT_TRUST_PROXY=1) — see server-config for the trust model.
// The hop count is deliberate: `true` believes the leftmost X-Forwarded-For
// entry, which any client can forge because the usual proxy preset appends
// rather than overwrites. Counting hops from the socket means only the entry
// the proxy itself wrote is decided on.
if (TRUST_PROXY) app.set('trust proxy', TRUST_PROXY_HOPS)

// Host gate, ahead of auth: every request must name this machine. The SPA
// always does (it is served from here; the dev proxy uses localhost), as does
// any client addressing the server by its LAN IP. A browser tricked into
// resolving an attacker-chosen domain at this machine's IP does not — DNS
// rebinding cannot even probe the API surface, let alone a local-only gate.
//
// A blocked DOCUMENT navigation gets a small self-contained page with a fixed
// localhost entry so the operator can reach the settings page. It deliberately
// does NOT echo the requested Host or enumerate this machine's interfaces and
// hostname: in a DNS-rebinding attack the page is same-origin with the
// attacker's domain, and inline script could read any address listed here.
// API and stream clients keep the JSON answer.
const escapeHtml = (value: string) => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// The port suffix of a Host header, if it carries one — the port the browser
// actually reached us on is the port a working suggestion needs. One colon
// separates name and port; several mean a bare (bracketed) IPv6 address.
function portSuffixOf(hostHeader: string): string {
  const colon = hostHeader.lastIndexOf(':')
  if (colon === -1) return ''
  const afterAddress = hostHeader.startsWith('[') ? colon > hostHeader.indexOf(']') : hostHeader.indexOf(':') === colon
  const rawPort = afterAddress ? hostHeader.slice(colon + 1) : ''
  return /^\d+$/.test(rawPort) ? `:${rawPort}` : ''
}

function hostBlockedPage(requested: string, portSuffix: string): string {
  // Echoing the caller's own Host is harmless — it already knows it. What must
  // never appear here is THIS machine's interface list or hostname: the page is
  // same-origin with the attacker's domain under DNS rebinding, so any script
  // could read them. Those details stay on the local-only settings page.
  const entry = escapeHtml(`http://localhost${portSuffix}`)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>VideoVault — wrong address</title></head>
<body style="font-family: system-ui, sans-serif; background: #101418; color: #e6e6e6; max-width: 640px; margin: 10vh auto; padding: 0 24px;">
<h1 style="font-size: 20px;">This address does not reach this VideoVault server</h1>
<p style="line-height: 1.6;">The browser asked for <code style="color:#f87171">${escapeHtml(requested || '(no Host header)')}</code>,
which is not one of this server's addresses. If you are on the same machine, open
<a style="color:#7dd3fc" href="${entry}">${entry}</a>. The full list of LAN addresses is only shown on
the settings page from the host machine.</p>
</body></html>`
}

app.use((req, res, next) => {
  const host = req.get('Host')
  if (hostAllowed(host)) { next(); return }
  const wantsHtml = req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')
    && !req.path.startsWith('/api') && !req.path.startsWith('/video-stream')
  if (wantsHtml) {
    // No machine identifiers are listed — only the caller's own Host and a
    // fixed localhost entry with the port this browser actually used.
    res.status(403).type('html').send(hostBlockedPage(host ?? '', portSuffixOf(host ?? '')))
    return
  }
  res.status(403).json({ success: false, error: 'Request Host is not this server' })
})

// Request log: one line per API call with status and duration. Registered
// before the routes (and before auth) so rejected and failed requests are
// logged too — a diagnosis problem should not need a reproduction.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api') && !req.path.startsWith('/video-stream')) { next(); return }
  // A monotonic clock: Date.now() jumps with the wall clock, and a request
  // that straddles a time adjustment must not be filed as instant or eternal.
  const startedAt = performance.now()
  res.on('finish', () => {
    const elapsedMs = performance.now() - startedAt
    // The same measurement feeds the log line and the latency histogram, filed
    // under the route's template so a series per video id can never appear.
    recordRequest(res.statusCode, { method: req.method, route: routeTemplateOf(req), seconds: elapsedMs / 1000 })
    logInfo(`${req.method} ${req.originalUrl} ${res.statusCode} ${Math.round(elapsedMs)}ms`)
    // Durable audit line for every mutation: who (client address), from where
    // (host or LAN), what and the outcome. The plain request line above stays
    // as the compact diagnosis view; this one is what a "who deleted this?"
    // question is answered from.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      logInfo(`[audit] ${req.method} ${req.originalUrl} ${res.statusCode} from ${clientKey(req)} (${isLocalControlRequest(req) ? 'host' : 'lan'})`)
    }
  })
  next()
})

// The access-password gate runs before everything: body parsing included, so
// unauthenticated write attempts never reach a parser. With no password set
// (and on every request from the host machine) it is a pass-through.
app.use(authGate)
// The video list is a multi-megabyte JSON document (a whole library, no
// pagination); gzip shrinks it ~6x and every other JSON answer similarly.
// The default filter skips already-compressed types, so JPEG thumbnails and
// HLS media segments pass through untouched.
app.use(compression())
// Same-origin by construction — the SPA is served by this very server, both in
// production (dist/) and in dev (vite proxies /api) — so no CORS is granted
// to anyone: cross-origin pages can neither read responses nor preflight.
// The import endpoint receives full app-data payloads, and since a complete
// export also carries the session log, recycle bin and merge history it can
// legitimately outgrow the old 32 MB allowance: a library that exports its own
// backup must be able to import it. Parsed before the global 2 MB json limit;
// body-parser skips when req._body is already set, so the parser below stays a
// no-op for it.
app.use('/api/app-data/import', (req, res, next) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data import is only available to local clients' })
    return
  }
  next()
}, express.json({ limit: '256mb' }))
// Subtitle uploads carry the file base64-encoded, so the JSON body legitimately
// reaches ~13 MB for a 10 MB subtitle. The real route (routes/stream.ts) mounts
// its own 16 MB parser, but this module evaluates first and the global parser
// below would reject anything over 2 MB with a 413 before that parser ever
// runs. Mount the same parser here so the body is parsed before the global
// limit; body-parser skips when req._body is already set, so the parser inside
// the route stays a no-op for it.
app.post('/api/videos/:videoId/subtitles', express.json({ limit: '16mb' }))
app.use(express.json({ limit: '2mb' }))
// Only the share unlock form posts urlencoded; parsing it here keeps the route
// free of its own body handler.
app.use(express.urlencoded({ extended: false, limit: '16kb' }))

export { app, PORT }