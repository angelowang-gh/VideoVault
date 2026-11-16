import crypto from 'crypto'
import express from 'express'
import { app } from '../app'
import { withDbTransaction, execSql, selectSql } from '../core/data'
import { isTrustedWriteRequest } from '../core/access'
import { capabilityAtLeast } from '../core/capability'
import { parseVideoQuery } from './library'

// --- Saved searches ("smart collections") ---
// A saved filter stores the exact query parameters /api/videos accepts, so
// applying one is byte-identical to having typed the filters by hand. There
// is deliberately no member list: every open re-runs the query against the
// current library, so a saved filter can never go stale. Writes are
// manager-level like every other shared-library shape change; reading and
// applying is open to every viewer.

const SAVED_FILTER_MAX_COUNT = 100
const SAVED_NAME_MAX = 60

interface SavedFilterRow {
  id: string
  name: string
  criteria: string
  createdAt: number
  position: number
}

// The table lives outside the AppData mirror (it is small and read rarely),
// so the sanctioned direct-SQL accessors are the read path.
function readRows(): SavedFilterRow[] {
  return (selectSql('SELECT id, name, criteria, created_at, position FROM saved_filters ORDER BY position, rowid') as Array<{ id: string; name: string; criteria: string; created_at: number; position: number }>)
    .map(row => ({ id: row.id, name: row.name, criteria: row.criteria, createdAt: row.created_at, position: row.position }))
}

function view(row: SavedFilterRow): { id: string; name: string; criteria: Record<string, string>; createdAt: number; position: number } {
  let criteria: Record<string, string> = {}
  try {
    const parsed = JSON.parse(row.criteria) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') criteria[key] = value
      }
    }
  } catch { /* a corrupt row applies as empty */ }
  return { id: row.id, name: row.name, criteria, createdAt: row.createdAt, position: row.position }
}

function persistRows(rows: SavedFilterRow[]): void {
  withDbTransaction(() => {
    execSql('DELETE FROM saved_filters')
    for (const row of rows) {
      execSql('INSERT INTO saved_filters (id, name, criteria, created_at, position) VALUES (?, ?, ?, ?, ?)',
        row.id, row.name, row.criteria, row.createdAt, row.position)
    }
  })
}

// The criteria must be exactly what /api/videos accepts: running them through
// the real parser both validates the shape and rejects unknown keys (an
// unknown key would be silently ignored on apply — a typo'd saved filter).
// A saved filter without any criterion is pointless and rejected.
function validateCriteria(input: unknown): Record<string, string> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const criteria: Record<string, string> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value !== 'string' || value.length > 500) return null
    criteria[key] = value
  }
  try {
    const query = parseVideoQuery({ ...criteria, dir: undefined })
    if (!query) return null
  } catch {
    return null
  }
  return criteria
}

app.get('/api/saved-filters', (_req, res) => {
  res.json({ success: true, data: readRows().map(view) })
})

app.post('/api/saved-filters', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Saved filters are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { name, criteria } = req.body ?? {}
  if (typeof name !== 'string' || !name.trim() || name.trim().length > SAVED_NAME_MAX) {
    res.status(400).json({ success: false, error: `A name of 1-${SAVED_NAME_MAX} characters is required` })
    return
  }
  const validated = validateCriteria(criteria)
  if (!validated) {
    res.status(400).json({ success: false, error: 'criteria must be a non-empty /api/videos query parameter object' })
    return
  }
  const rows = readRows()
  if (rows.length >= SAVED_FILTER_MAX_COUNT) {
    res.status(409).json({ success: false, error: `At most ${SAVED_FILTER_MAX_COUNT} saved filters are supported` })
    return
  }
  const row: SavedFilterRow = {
    id: `sf_${crypto.randomBytes(8).toString('hex')}`,
    name: name.trim(),
    criteria: JSON.stringify(validated),
    createdAt: Date.now(),
    position: rows.reduce((max, entry) => Math.max(max, entry.position), 0) + 1,
  }
  rows.push(row)
  persistRows(rows)
  res.json({ success: true, data: view(row) })
})

app.put('/api/saved-filters/:id', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Saved filters are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const rows = readRows()
  const row = rows.find(entry => entry.id === req.params.id)
  if (!row) {
    res.status(404).json({ success: false, error: 'Saved filter not found' })
    return
  }
  const body = req.body ?? {}
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > SAVED_NAME_MAX) {
      res.status(400).json({ success: false, error: `A name of 1-${SAVED_NAME_MAX} characters is required` })
      return
    }
    row.name = body.name.trim()
  }
  if (body.criteria !== undefined) {
    const validated = validateCriteria(body.criteria)
    if (!validated) {
      res.status(400).json({ success: false, error: 'criteria must be a non-empty /api/videos query parameter object' })
      return
    }
    row.criteria = JSON.stringify(validated)
  }
  persistRows(rows)
  res.json({ success: true, data: view(row) })
})

app.delete('/api/saved-filters/:id', (req, res) => {
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Saved filters are only available to the host machine or same-origin clients' })
    return
  }
  if (!capabilityAtLeast(req, 'manager')) {
    res.status(403).json({ success: false, error: 'This action requires signing in with the manager password' })
    return
  }
  const rows = readRows()
  const index = rows.findIndex(entry => entry.id === req.params.id)
  if (index === -1) {
    res.status(404).json({ success: false, error: 'Saved filter not found' })
    return
  }
  rows.splice(index, 1)
  persistRows(rows)
  res.json({ success: true, data: { id: req.params.id } })
})
