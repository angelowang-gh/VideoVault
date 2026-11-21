import { app } from '../app'
import { isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { loadData } from '../core/data'
import { scanDirectoryRaw } from '../core/scan'
import { importLocalMetadataForVideo } from '../core/local-metadata'

// Explicit whole-library import of local NFO files and sibling posters.
// The background prober picks these up for newly found videos, but a library
// that predates the feature (or a folder whose posters were added later) needs
// a deliberate trigger. Only empty fields are filled and an existing cover is
// never replaced, so this is safe to repeat.
app.post('/api/library/metadata/import-local', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Local metadata import is not allowed from this client' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const data = loadData()
  let scanned = 0
  let updated = 0
  let posters = 0
  for (const scanPath of data.scanPaths) {
    for (const entry of scanDirectoryRaw(scanPath)) {
      scanned++
      const result = importLocalMetadataForVideo(entry.id, entry.path)
      if (result.fields) updated++
      if (result.poster) posters++
    }
  }
  res.json({ success: true, data: { scanned, updated, posters } })
})
