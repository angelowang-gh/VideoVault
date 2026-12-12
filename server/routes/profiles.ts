import crypto from 'crypto'
import express from 'express'
import { app } from '../app'
import type { AppData, Profile } from '../core/types'
import { loadData, withDbTransaction, execSql } from '../core/data'
import { DEFAULT_PROFILE_ID } from '../core/data'
import { isLocalControlRequest, isTrustedWriteRequest } from '../core/access'
import { hashSecret, verifySecret, loginRateLimited, noteLoginFailure, noteLoginSuccess } from '../core/auth'
import { resolveProfileId, profileCookieHeader } from '../core/profiles'

// --- Household profiles ---
// Lightweight members: a name, an optional switch PIN, and their own slice of
// watch progress / rating / favorite. There is no account system — the chosen
// profile lives in a cookie, and "managing" the list (create, rename, delete,
// set a PIN) stays a host-machine decision like the other library-shape
// settings. Switching is a plain trusted write so every family device can
// pick its member.

// Generated ids never contain ':' (the composite key format depends on it)
// and never collide with the default profile's literal id.
function generateProfileId(): string {
  return `p_${crypto.randomBytes(8).toString('hex')}`
}

const PROFILE_NAME_MAX = 40
const PROFILE_MAX_COUNT = 20

function profileView(profile: Profile): { id: string; name: string; hasPin: boolean; position: number } {
  return { id: profile.id, name: profile.name, hasPin: profile.pinHash !== null, position: profile.position }
}

// The authoritative store is the profiles table; the short list is rewritten
// whole on every change (≤20 rows) instead of diffed. Imports and seeds cover
// the same table through persistAllData, so no redundant settings row exists.
function persistProfiles(data: AppData): void {
  withDbTransaction(() => {
    execSql('DELETE FROM profiles')
    for (const profile of data.profiles) {
      execSql('INSERT INTO profiles (id, name, pin_hash, position, created_at) VALUES (?, ?, ?, ?, ?)',
        profile.id, profile.name, profile.pinHash, profile.position, profile.createdAt)
    }
  })
}

app.get('/api/profiles', (req, res) => {
  const data = loadData(true)
  res.json({
    success: true,
    data: {
      profiles: [...data.profiles]
        .sort((a, b) => a.position - b.position)
        .map(profileView),
      current: resolveProfileId(req),
    },
  })
})

app.post('/api/profiles/switch', (req, res) => {
  // A PIN is 4-8 digits: without throttling, a 4-digit code falls to minute-scale
  // enumeration — and each attempt pays a blocking scryptSync on the event loop.
  // The login limiter (15-minute window, 8 failures per address, shared with the
  // access-password gate) is exactly the right shape for that, so it is reused
  // rather than a profile-private counter.
  if (loginRateLimited(req, res)) return
  if (!isTrustedWriteRequest(req)) {
    res.status(403).json({ success: false, error: 'Profile switching is only available to the host machine or same-origin clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const { id, pin } = req.body ?? {}
  if (typeof id !== 'string' || !id) {
    res.status(400).json({ success: false, error: 'A profile id is required' })
    return
  }
  const profile = loadData(true).profiles.find(entry => entry.id === id)
  if (!profile) {
    res.status(404).json({ success: false, error: 'Profile not found' })
    return
  }
  if (profile.pinHash !== null) {
    // "No PIN supplied" and "wrong PIN supplied" are distinct answers on
    // purpose: the first is the stale-hasPin fallback's cue to open the PIN
    // prompt, the second is feedback the prompt shows inline so a typo does
    // not silently reopen a blank box. Both failures still consume one entry
    // of the shared login limiter, so neither can be used to guess the PIN;
    // and hasPin itself is already visible to same-origin clients through
    // GET /api/profiles, so the split adds no new information about which
    // members are protected.
    if (typeof pin !== 'string') {
      noteLoginFailure(req)
      res.status(403).json({ success: false, error: 'This profile is protected by a PIN' })
      return
    }
    if (!verifySecret(profile.pinHash, pin)) {
      noteLoginFailure(req)
      res.status(403).json({ success: false, error: 'Incorrect PIN' })
      return
    }
    noteLoginSuccess(req)
  }
  profileCookieHeader(req, res, profile.id)
  res.json({ success: true, data: { current: profile.id, name: profile.name } })
})

// The next four routes shape the member list itself; they are host-only like
// every other setting that affects the whole library.
function requireLocal(req: express.Request, res: express.Response): boolean {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Profile management is only available to local clients' })
    return false
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return false
  }
  return true
}

app.post('/api/profiles', (req, res) => {
  if (!requireLocal(req, res)) return
  const { name } = req.body ?? {}
  if (typeof name !== 'string' || !name.trim() || name.trim().length > PROFILE_NAME_MAX) {
    res.status(400).json({ success: false, error: `A name of 1-${PROFILE_NAME_MAX} characters is required` })
    return
  }
  const data = loadData()
  if (data.profiles.length >= PROFILE_MAX_COUNT) {
    res.status(409).json({ success: false, error: `At most ${PROFILE_MAX_COUNT} profiles are supported` })
    return
  }
  const profile: Profile = {
    id: generateProfileId(),
    name: name.trim(),
    pinHash: null,
    position: data.profiles.reduce((max, entry) => Math.max(max, entry.position), 0) + 1,
    createdAt: Date.now(),
  }
  data.profiles.push(profile)
  persistProfiles(data)
  res.json({ success: true, data: profileView(profile) })
})

app.put('/api/profiles/:id', (req, res) => {
  if (!requireLocal(req, res)) return
  const { name } = req.body ?? {}
  if (typeof name !== 'string' || !name.trim() || name.trim().length > PROFILE_NAME_MAX) {
    res.status(400).json({ success: false, error: `A name of 1-${PROFILE_NAME_MAX} characters is required` })
    return
  }
  const data = loadData()
  const profile = data.profiles.find(entry => entry.id === req.params.id)
  if (!profile) {
    res.status(404).json({ success: false, error: 'Profile not found' })
    return
  }
  profile.name = name.trim()
  persistProfiles(data)
  res.json({ success: true, data: profileView(profile) })
})

app.put('/api/profiles/:id/pin', (req, res) => {
  if (!requireLocal(req, res)) return
  const { pin } = req.body ?? {}
  // null clears the PIN; a string must be 4-8 digits. Anything else (an empty
  // string, letters) is a rejected request, not a cleared PIN.
  if (pin !== null && (typeof pin !== 'string' || !/^\d{4,8}$/.test(pin))) {
    res.status(400).json({ success: false, error: 'pin must be null or 4-8 digits' })
    return
  }
  const data = loadData()
  const profile = data.profiles.find(entry => entry.id === req.params.id)
  if (!profile) {
    res.status(404).json({ success: false, error: 'Profile not found' })
    return
  }
  profile.pinHash = pin === null ? null : hashSecret(pin)
  persistProfiles(data)
  res.json({ success: true, data: profileView(profile) })
})

// Deleting a profile removes every row that belongs to it (progress, session
// history, rating/favorite overrides). The default profile is the fallback
// landing spot for unknown cookies and legacy rows, so it can never go away.
app.delete('/api/profiles/:id', (req, res) => {
  if (!requireLocal(req, res)) return
  const { id } = req.params
  if (id === DEFAULT_PROFILE_ID) {
    res.status(400).json({ success: false, error: 'The default profile cannot be deleted' })
    return
  }
  const data = loadData()
  const index = data.profiles.findIndex(entry => entry.id === id)
  if (index === -1) {
    res.status(404).json({ success: false, error: 'Profile not found' })
    return
  }
  withDbTransaction(() => {
    execSql('DELETE FROM watch_state WHERE profile_id = ?', id)
    execSql('DELETE FROM play_events WHERE profile_id = ?', id)
    execSql('DELETE FROM profile_video_meta WHERE profile_id = ?', id)
  })
  data.profiles.splice(index, 1)
  for (const key of Object.keys(data.watchState)) {
    if (key.startsWith(`${id}:`)) delete data.watchState[key]
  }
  for (const key of Object.keys(data.profileVideoMeta)) {
    if (key.startsWith(`${id}:`)) delete data.profileVideoMeta[key]
  }
  persistProfiles(data)
  res.json({ success: true, data: { id } })
})
