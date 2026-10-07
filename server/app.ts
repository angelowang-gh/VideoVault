import express from 'express'
import compression from 'compression'
import { isLocalControlRequest } from './core/access'
import { authGate } from './core/auth'

const app = express()
const PORT = 3001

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
// The import endpoint receives full app-data payloads (~1.7MB today and growing);
// parse it before the global 2MB json limit applies. body-parser skips when
// req._body is already set, so the global parser below stays a no-op for it.
app.use('/api/app-data/import', (req, res, next) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Data import is only available to local clients' })
    return
  }
  next()
}, express.json({ limit: '32mb' }))
app.use(express.json({ limit: '2mb' }))

export { app, PORT }