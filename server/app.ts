import express from 'express'
import cors from 'cors'
import { isLocalControlRequest } from './core/access'

const app = express()
const PORT = 3001

app.use(cors())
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