import express from 'express'
import compression from 'compression'
import { isLocalControlRequest, hostAllowed } from './core/access'
import { authGate } from './core/auth'
import { logInfo } from './core/logger'
import { TRUST_PROXY } from './core/server-config'

const app = express()
const PORT = 3001

// Forwarded headers are ignored unless the deployment declared a reverse
// proxy (VIDEOVAULT_TRUST_PROXY=1) — see server-config for the trust model.
if (TRUST_PROXY) app.set('trust proxy', true)

// Host gate, ahead of auth: every request must name this machine. The SPA
// always does (it is served from here; the dev proxy uses localhost), as does
// any client addressing the server by its LAN IP. A browser tricked into
// resolving an attacker-chosen domain at this machine's IP does not — DNS
// rebinding cannot even probe the API surface, let alone a local-only gate.
app.use((req, res, next) => {
  if (hostAllowed(req.get('Host'))) { next(); return }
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