import express from 'express'
import compression from 'compression'
import { isLocalControlRequest, hostAllowed, allowedHostsSummary, linkableAllowedHosts } from './core/access'
import { authGate } from './core/auth'
import { logInfo } from './core/logger'
import { TRUST_PROXY, TRUST_PROXY_HOPS } from './core/server-config'

const app = express()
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
// A blocked DOCUMENT navigation gets a self-contained HTML page that names the
// requested Host, lists the accepted ones and points at a working URL: the
// usual cause is the machine's network changing after the whitelist was
// computed (new Wi-Fi, VPN), and a wall of JSON 403 used to lock the operator
// out of even the login page. API and stream clients keep the JSON answer.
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

function hostBlockedPage(requested: string, suggestedUrls: string[]): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>VideoVault — wrong address</title></head>
<body style="font-family: system-ui, sans-serif; background: #101418; color: #e6e6e6; max-width: 640px; margin: 10vh auto; padding: 0 24px;">
<h1 style="font-size: 20px;">This address does not reach this VideoVault server</h1>
<p style="line-height: 1.6;">The browser asked for <code style="color:#f87171">${escapeHtml(requested ?? '(no Host header)')}</code>,
which is not a name of the machine running this server. That pattern is usually
DNS rebinding, or a network change the server has not seen — try one of these instead:</p>
<ul style="line-height: 1.8;">${suggestedUrls.map(url =>
    // `url` is built from this machine's own identity (interfaces, hostname,
    // operator config), never from the request, so raw interpolation is safe;
    // IPv6 entries keep their brackets.
    `<li><a style="color:#7dd3fc" href="${escapeHtml(url)}">${escapeHtml(url)}</a></li>`,
  ).join('')}</ul>
<p style="color:#9ca3af; font-size: 13px;">A different domain can be allowed permanently by starting the server with
VIDEOVAULT_ALLOWED_HOSTS (comma-separated, <code>*.suffix</code> covers subdomains).</p>
</body></html>`
}

app.use((req, res, next) => {
  const host = req.get('Host')
  if (hostAllowed(host)) { next(); return }
  const wantsHtml = req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')
    && !req.path.startsWith('/api') && !req.path.startsWith('/video-stream')
  if (wantsHtml) {
    // Only concrete hostnames link anywhere — a `*.suffix` policy entry is not
    // a URL. Scheme and port mirror the blocked request: behind a TLS reverse
    // proxy (VIDEOVAULT_TRUST_PROXY=1) req.protocol resolves the forwarded
    // https, and the port is the one this browser just used.
    const portSuffix = portSuffixOf(host ?? '')
    const suggestedUrls = linkableAllowedHosts().map(name => `${req.protocol}://${name}${portSuffix}`)
    res.status(403).type('html').send(hostBlockedPage(host ?? '', suggestedUrls))
    return
  }
  res.status(403).json({ success: false, error: 'Request Host is not this server' })
})

// Request log: one line per API call with status and duration. Registered
// before the routes (and before auth) so rejected and failed requests are
// logged too — a diagnosis problem should not need a reproduction.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api') && !req.path.startsWith('/video-stream')) { next(); return }
  const startedAt = Date.now()
  res.on('finish', () => {
    logInfo(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - startedAt}ms`)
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
app.use(express.json({ limit: '2mb' }))

export { app, PORT }