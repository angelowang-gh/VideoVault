import fs from 'fs'
import path from 'path'
import { defaultMeta, loadData, persistVideoMeta } from './data'
import { getPosterPath } from './paths'
import { scanDirectoryRaw } from './scan'
import {
  MATCH_THRESHOLD, getMetadataProvider, rankCandidates,
  type MetadataCandidate, type MetadataProvider, type MetadataQuery,
} from './metadata-provider'
import type { VideoMeta } from './types'

// --- Batch online matching + apply queue ---
// One background pass searches every video whose metadata is still incomplete
// (or that has no downloaded poster yet), keeps the best candidate per video,
// and exposes that list for the settings page's preview-confirm dialog. Nothing
// is written during matching: the apply pass writes only empty fields, so a
// hand-typed title, year or cast always wins, and downloads the poster tiers
// into data/metadata/<id>/.
//
// The queue mirrors the conversion/meta-backfill workers: a single job slot,
// pollable progress, a cancel flag, and per-video failure details so a retry
// does not have to guess which file went wrong.

const POSTER_MAX_BYTES = 12 * 1024 * 1024
const POSTER_TIMEOUT_MS = 15_000
const MATCH_CONCURRENCY = 3
const APPLY_CONCURRENCY = 3
const PROPOSAL_LIMIT = 2000
// Same release/source tags the client's offline parser strips.
const TECH_TAG_RE = /(?:^|[\s._([])(?:\d{3,4}[pi]|x264|x265|h\.?264|h\.?265|hevc|avc|BluRay|Blu-Ray|BDRip|WEB-?DL|WEBRip|HDR|10bit|8bit|60fps|HFR|REMUX|AAC|FLAC|DTS(?:-HD)?|AC3|5\.1|7\.1|DualAudio|Sub(?:s|bed)?|Chs|Cht|GB|MP4|AVI|MKV)(?=$|[\s._)\]]|[.\-_]+)/gi

function cleanTitle(raw: string): string {
  return raw
    .replace(/[._]+/g, ' ')
    .replace(/\s*[-–—|]+\s*$/, '')
    .replace(/^\s*[-–—|]+\s*/, '')
    .replace(/[\s.\-_[\]()]+$/g, '')
    .replace(/^[\s.\-_[\]()]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// Server-side twin of the client's parseTitleInfo: the batch worker only has
// the filename, and shipping the client bundle into the server would drag the
// whole UI into the test harness. The rules stay identical (season/episode
// markers, last standalone year, release tags).
export function deriveMetadataQuery(fileName: string, durationSeconds: number | null): MetadataQuery {
  const base = fileName.replace(/\.[^.]+$/, '')
  let working = base
  const series = /\b[Ss]0*\d{1,2}[\s._-]*[Ee]0*\d{1,3}\b|第\s*0*\d{1,3}\s*[集话話回]|[Ee][Pp]0*\d{1,3}(?!\d)/.exec(working)
  if (series) working = working.replace(series[0], ' ')

  let year: number | null = null
  const yearMatches = [...working.matchAll(/(?:^|[^\d])((?:19|20)\d{2})(?![\d])/g)]
  if (yearMatches.length > 0) {
    const last = yearMatches[yearMatches.length - 1]
    const value = Number(last[1])
    if (value >= 1900 && value <= 2100) {
      year = value
      const start = last.index ?? 0
      working = working.slice(0, start) + ' ' + working.slice(start + last[0].length)
    }
  }
  working = working.replace(TECH_TAG_RE, ' ')
  return { title: cleanTitle(working) || base, year, durationSeconds }
}

export interface OnlineMetadataFailure {
  videoId: string
  name: string
  error: string
}

export interface OnlineMatchProposal {
  videoId: string
  name: string
  currentTitle: string | null
  currentYear: number | null
  candidateTitle: string
  candidateYear: number | null
  candidateOriginalTitle: string | null
  providerId: string
  score: number
  reasons: string[]
  hasPoster: boolean
  durationSeconds: number | null
}

interface MatchState {
  running: boolean
  cancelled: boolean
  total: number
  processed: number
  matched: number
  unmatched: number
  skipped: number
  failed: number
  startedAt: number
  finishedAt: number | null
  lastError: string | null
  failures: OnlineMetadataFailure[]
}

interface ApplyState {
  running: boolean
  cancelled: boolean
  total: number
  processed: number
  applied: number
  skipped: number
  posters: number
  failed: number
  startedAt: number
  finishedAt: number | null
  failures: OnlineMetadataFailure[]
}

function emptyMatchState(): MatchState {
  return {
    running: false, cancelled: false, total: 0, processed: 0, matched: 0, unmatched: 0,
    skipped: 0, failed: 0, startedAt: 0, finishedAt: null, lastError: null, failures: [],
  }
}

function emptyApplyState(): ApplyState {
  return {
    running: false, cancelled: false, total: 0, processed: 0, applied: 0, skipped: 0,
    posters: 0, failed: 0, startedAt: 0, finishedAt: null, failures: [],
  }
}

let matchState = emptyMatchState()
let applyState = emptyApplyState()
let proposals = new Map<string, OnlineMatchProposal>()
// The applied candidates, kept apart from the preview because apply needs the
// provider fields (cast/studio/overview) that the preview never shows.
let candidates = new Map<string, MetadataCandidate>()
let activeJob: 'matching' | 'applying' | null = null
let activeMatch: Promise<void> | null = null
let activeApply: Promise<void> | null = null

type PosterFetcher = (url: string) => Promise<Buffer>
let posterFetcher: PosterFetcher | null = null

export function __setPosterFetcherForTests(fetcher: PosterFetcher | null): void {
  posterFetcher = fetcher
}

async function fetchPosterBytes(url: string): Promise<Buffer> {
  if (posterFetcher) return posterFetcher(url)
  const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : null
  if (!fetchImpl) throw new Error('Poster download requires a runtime with fetch()')
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), POSTER_TIMEOUT_MS) : null
  try {
    const response = await fetchImpl(url, controller ? { signal: controller.signal } : undefined)
    if (!response.ok) throw new Error(`Poster answered ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length === 0) throw new Error('Poster was empty')
    if (buffer.length > POSTER_MAX_BYTES) throw new Error('Poster was too large')
    return buffer
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new Error('Poster download timed out', { cause: err })
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// Writes one poster tier atomically. Returns false when the file already
// exists, which is what keeps a repeated apply from re-downloading artwork.
async function writePoster(url: string, destPath: string): Promise<boolean> {
  if (fs.existsSync(destPath)) return false
  const bytes = await fetchPosterBytes(url)
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmpPath, bytes)
    fs.renameSync(tmpPath, destPath)
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }) } catch { /* best effort */ }
    throw err
  }
  return true
}

// Only empty fields are written. Returns the field names that changed, which
// the apply summary reports and the tests assert on.
export function mergeCandidateFields(meta: VideoMeta, candidate: MetadataCandidate): string[] {
  const changed: string[] = []
  if (!meta.title && candidate.title) { meta.title = candidate.title; changed.push('title') }
  if ((meta.year === undefined || meta.year === null) && candidate.year !== null) {
    meta.year = candidate.year
    changed.push('year')
  }
  if ((!meta.cast || meta.cast.length === 0) && candidate.cast.length > 0) {
    meta.cast = candidate.cast.slice(0, 15)
    changed.push('cast')
  }
  if (!meta.studio && candidate.studio) { meta.studio = candidate.studio; changed.push('studio') }
  if (!meta.synopsis && candidate.overview) { meta.synopsis = candidate.overview; changed.push('synopsis') }
  return changed
}

function hasPoster(videoId: string): boolean {
  return fs.existsSync(getPosterPath(videoId, 320))
}

function needsMatch(videoId: string, meta: VideoMeta | undefined): boolean {
  if (!meta) return true
  if (!meta.title) return true
  if (meta.year === undefined || meta.year === null) return true
  if (!meta.cast || meta.cast.length === 0) return true
  // Complete fields but no artwork: still worth one search so the card can
  // leave the screenshot fallback behind.
  return !hasPoster(videoId)
}

function proposalFor(entry: { id: string; name: string }, meta: VideoMeta | undefined, candidate: MetadataCandidate,
  score: number, reasons: string[]): OnlineMatchProposal {
  return {
    videoId: entry.id,
    name: entry.name,
    currentTitle: meta?.title ?? null,
    currentYear: meta?.year ?? null,
    candidateTitle: candidate.title,
    candidateYear: candidate.year,
    candidateOriginalTitle: candidate.originalTitle,
    providerId: candidate.providerId,
    score: Number(score.toFixed(3)),
    reasons,
    hasPoster: Boolean(candidate.posterPath),
    durationSeconds: meta?.duration ?? null,
  }
}

async function matchOne(provider: MetadataProvider, entry: { id: string; name: string }): Promise<boolean> {
  const meta = loadData().videoMeta[entry.id]
  const query = deriveMetadataQuery(entry.name, meta?.duration ?? null)
  const results = await provider.search(query)
  const ranked = rankCandidates(query, results, 5)
  const best = ranked[0]
  if (!best || best.score < MATCH_THRESHOLD) return false
  candidates.set(entry.id, best.candidate)
  proposals.set(entry.id, proposalFor(entry, meta, best.candidate, best.score, best.reasons))
  return true
}

async function runMatch(provider: MetadataProvider, queue: Array<{ id: string; name: string }>): Promise<void> {
  let cursor = 0
  const worker = async () => {
    while (cursor < queue.length && !matchState.cancelled) {
      const entry = queue[cursor++]
      try {
        const matched = await matchOne(provider, entry)
        if (matched) matchState.matched++
        else matchState.unmatched++
      } catch (err) {
        matchState.failed++
        matchState.failures.push({
          videoId: entry.id,
          name: entry.name,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      matchState.processed++
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(MATCH_CONCURRENCY, queue.length) }, worker))
  } catch (err) {
    matchState.lastError = err instanceof Error ? err.message : String(err)
  } finally {
    matchState.running = false
    matchState.finishedAt = Date.now()
    activeJob = null
  }
}

export function startOnlineMetadataMatch(): { started: boolean; reason?: 'not-configured' | 'busy'; total?: number } {
  if (!getMetadataProvider()) return { started: false, reason: 'not-configured' }
  if (activeJob) return { started: false, reason: 'busy' }
  const provider = getMetadataProvider()!
  const data = loadData()
  const queue: Array<{ id: string; name: string }> = []
  let skipped = 0
  for (const scanPath of data.scanPaths) {
    for (const entry of scanDirectoryRaw(scanPath)) {
      if (needsMatch(entry.id, data.videoMeta[entry.id])) queue.push({ id: entry.id, name: entry.name })
      else skipped++
    }
  }
  proposals = new Map()
  candidates = new Map()
  matchState = emptyMatchState()
  matchState.running = true
  matchState.total = queue.length
  matchState.skipped = skipped
  matchState.startedAt = Date.now()
  activeJob = 'matching'
  if (queue.length === 0) {
    matchState.running = false
    matchState.finishedAt = Date.now()
    activeJob = null
    return { started: true, total: 0 }
  }
  activeMatch = runMatch(provider, queue)
  return { started: true, total: queue.length }
}

export function cancelOnlineMetadataJob(): boolean {
  if (activeJob === 'matching') { matchState.cancelled = true; return true }
  if (activeJob === 'applying') { applyState.cancelled = true; return true }
  return false
}

async function applyOne(provider: MetadataProvider, videoId: string):
  Promise<{ fields: string[]; poster: boolean; error: string | null }> {
  const base = candidates.get(videoId)
  if (!base) return { fields: [], poster: false, error: 'No matched candidate for this video' }
  let candidate = base
  try {
    candidate = await provider.details(base)
  } catch {
    // A details failure must not lose the title/year a search already proved;
    // cast/studio/synopsis simply stay empty for a later retry.
  }
  const data = loadData()
  const meta: VideoMeta = data.videoMeta[videoId] ?? { ...defaultMeta }
  const fields = mergeCandidateFields(meta, candidate)
  let poster = false
  for (const size of [320, 1280] as const) {
    const url = provider.posterUrl(candidate, size)
    if (!url) continue
    try {
      if (await writePoster(url, getPosterPath(videoId, size))) poster = true
    } catch (err) {
      // Artwork is optional: the card keeps its screenshot fallback.
      console.error('[metadata-online] poster download failed:', videoId, err)
    }
  }
  if (poster) {
    const previous = meta.cover
    meta.cover = {
      version: Math.max(Date.now(), (previous?.version ?? 0) + 1),
      shotIndex: previous?.shotIndex ?? 0,
      shotVersion: previous?.shotVersion ?? 0,
    }
  }
  if (fields.length > 0 || poster) {
    data.videoMeta[videoId] = meta
    persistVideoMeta(videoId)
  }
  return { fields, poster, error: null }
}

async function runApply(provider: MetadataProvider, ids: string[]): Promise<void> {
  let cursor = 0
  const worker = async () => {
    while (cursor < ids.length && !applyState.cancelled) {
      const videoId = ids[cursor++]
      const proposal = proposals.get(videoId)
      const name = proposal?.name ?? videoId
      try {
        const result = await applyOne(provider, videoId)
        if (result.error) {
          applyState.failed++
          applyState.failures.push({ videoId, name, error: result.error })
        } else if (result.fields.length === 0 && !result.poster) {
          applyState.skipped++
        } else {
          applyState.applied++
          if (result.poster) applyState.posters++
          // Keep only what was not written: a retry then re-checks the poster.
          proposals.delete(videoId)
          candidates.delete(videoId)
        }
      } catch (err) {
        applyState.failed++
        applyState.failures.push({ videoId, name, error: err instanceof Error ? err.message : String(err) })
      }
      applyState.processed++
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(APPLY_CONCURRENCY, ids.length) }, worker))
  } catch (err) {
    applyState.failures.push({ videoId: '', name: '', error: err instanceof Error ? err.message : String(err) })
  } finally {
    applyState.running = false
    applyState.finishedAt = Date.now()
    activeJob = null
  }
}

export function applyOnlineMetadataMatch(videoIds: string[]):
  { started: boolean; reason?: 'not-configured' | 'busy' | 'no-proposals'; total?: number } {
  const provider = getMetadataProvider()
  if (!provider) return { started: false, reason: 'not-configured' }
  if (activeJob) return { started: false, reason: 'busy' }
  const ids = [...new Set(videoIds)].filter(id => proposals.has(id))
  if (ids.length === 0) return { started: false, reason: 'no-proposals' }
  applyState = emptyApplyState()
  applyState.running = true
  applyState.total = ids.length
  applyState.startedAt = Date.now()
  activeJob = 'applying'
  activeApply = runApply(provider, ids)
  return { started: true, total: ids.length }
}

export interface OnlineMetadataStatus {
  configured: boolean
  phase: 'idle' | 'matching' | 'applying'
  match: MatchState & { proposals: number }
  apply: ApplyState
}

export function getOnlineMetadataStatus(): OnlineMetadataStatus {
  return {
    configured: getMetadataProvider() !== null,
    phase: activeJob ?? 'idle',
    // A five-figure library can produce hundreds of failures; the panel needs
    // the first samples plus the counts, not a multi-megabyte response.
    match: { ...matchState, failures: matchState.failures.slice(0, 100), proposals: proposals.size },
    apply: { ...applyState, failures: applyState.failures.slice(0, 100) },
  }
}

export function getOnlineMetadataProposals(): OnlineMatchProposal[] {
  return [...proposals.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, PROPOSAL_LIMIT)
}

// Test hooks: run the background job to completion inside one test and reset
// every module-level piece of state afterwards.
export async function __runOnlineMetadataMatchForTests(): Promise<void> {
  if (activeMatch) await activeMatch
}

export async function __runOnlineMetadataApplyForTests(): Promise<void> {
  if (activeApply) await activeApply
}

export interface OnlineMetadataTestState {
  match: MatchState
  apply: ApplyState
  proposals: OnlineMatchProposal[]
  candidates: MetadataCandidate[]
}

export function __onlineMetadataTestState(): OnlineMetadataTestState {
  return {
    match: { ...matchState },
    apply: { ...applyState },
    proposals: getOnlineMetadataProposals(),
    candidates: [...candidates.values()],
  }
}

export function __resetOnlineMetadataForTests(): void {
  matchState = emptyMatchState()
  applyState = emptyApplyState()
  proposals = new Map()
  candidates = new Map()
  activeJob = null
  activeMatch = null
  activeApply = null
  posterFetcher = null
}
