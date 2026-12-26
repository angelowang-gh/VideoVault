import { URLSearchParams } from 'url'
import { logWarn } from './logger'

// --- Online metadata provider ---
// The network half of the metadata pipeline. Local NFO files stay the first
// source (see local-metadata.ts); this layer is an optional enhancement that
// only fills what a file on disk could not. TMDB is the only provider because
// it has a stable public API and a permissive poster CDN; Douban is linked
// from the detail page but never scraped.
//
// The shape is deliberately small: a provider answers "which movies could this
// filename be" and can enrich one candidate. Matching, ranking, previewing and
// writing live in metadata-online.ts so they can be tested without any network
// call and without knowing which provider produced the candidates.

export interface MetadataQuery {
  title: string
  year: number | null
  durationSeconds: number | null
}

export interface MetadataCandidate {
  providerId: string
  title: string
  originalTitle: string | null
  year: number | null
  overview: string | null
  cast: string[]
  studio: string | null
  /** Provider-relative image path; posterUrl() turns it into a usable URL. */
  posterPath: string | null
  popularity: number
  runtimeMinutes: number | null
}

export interface MetadataProvider {
  id: string
  search(query: MetadataQuery): Promise<MetadataCandidate[]>
  /** Enriches one candidate with cast/studio/runtime/overview. */
  details(candidate: MetadataCandidate): Promise<MetadataCandidate>
  posterUrl(candidate: MetadataCandidate, size: 320 | 1280): string | null
}

// Duck-typed fetch so tests can answer from a literal object and the VM test
// sandbox (which has no global fetch) never reaches the network unless a test
// deliberately installs an implementation.
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

const DEFAULT_LANGUAGE = 'zh-CN'
const DEFAULT_TIMEOUT_MS = 8000
// TMDB allows far more, but a batch that walks a five-figure library should not
// look like an attack from a home IP. One request every 250 ms is ~4/s.
const DEFAULT_MIN_INTERVAL_MS = 250
const FAILURE_TTL_MS = 5 * 60 * 1000
const SEARCH_LIMIT = 10

export function tmdbApiKey(): string | null {
  const key = process.env.VIDEOVAULT_TMDB_API_KEY?.trim()
  return key ? key : null
}

export function tmdbLanguage(): string {
  const raw = process.env.VIDEOVAULT_TMDB_LANGUAGE?.trim()
  return raw && /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(raw) ? raw : DEFAULT_LANGUAGE
}

export function isOnlineMetadataConfigured(): boolean {
  return tmdbApiKey() !== null
}

let cachedProvider: { signature: string; provider: MetadataProvider } | null = null
let testProvider: MetadataProvider | null | undefined

// The configured provider, or null when no key is present (the feature is then
// hidden in the UI instead of failing every click with a network error).
export function getMetadataProvider(): MetadataProvider | null {
  if (testProvider !== undefined) return testProvider
  const apiKey = tmdbApiKey()
  if (!apiKey) return null
  const language = tmdbLanguage()
  const signature = `${apiKey}:${language}`
  if (cachedProvider?.signature === signature) return cachedProvider.provider
  const provider = createTmdbProvider({ apiKey, language })
  cachedProvider = { signature, provider }
  return provider
}

// Test hooks: install a scripted provider (or null to simulate "not
// configured") and drop the cached real one afterwards.
export function __setMetadataProviderForTests(provider: MetadataProvider | null): void {
  testProvider = provider
}

export function __resetMetadataProviderForTests(): void {
  testProvider = undefined
  cachedProvider = null
}

function normalizeTitle(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ')
    .trim()
}

// 0..1 similarity: exact, one containing the other, then token overlap (Dice).
// The original title is checked too — a localized result often matches the
// release name the file carries.
export function titleSimilarity(query: string, candidate: string, original?: string | null): number {
  const q = normalizeTitle(query)
  if (!q) return 0
  let best = 0
  for (const raw of [candidate, original ?? '']) {
    const c = normalizeTitle(raw)
    if (!c) continue
    if (c === q) { best = Math.max(best, 1); continue }
    if (c.includes(q) || q.includes(c)) {
      const shorter = Math.min(c.length, q.length)
      const longer = Math.max(c.length, q.length)
      best = Math.max(best, 0.7 + 0.3 * (shorter / longer))
      continue
    }
    const qTokens = new Set(q.split(' ').filter(Boolean))
    const cTokens = new Set(c.split(' ').filter(Boolean))
    let shared = 0
    for (const token of qTokens) if (cTokens.has(token)) shared++
    const total = qTokens.size + cTokens.size
    if (total > 0) best = Math.max(best, (2 * shared) / total)
  }
  return best
}

// Below this a preview row is noise: a different movie with a similar word.
export const MATCH_THRESHOLD = 0.62

export interface ScoredCandidate {
  candidate: MetadataCandidate
  score: number
  reasons: string[]
}

// Rules are fixed and explainable: title carries most of the weight, an exact
// year adds a lot, and a runtime close to the probe adds a little. Popularity
// only breaks ties; it never rescues a bad title.
export function scoreCandidate(query: MetadataQuery, candidate: MetadataCandidate): { score: number; reasons: string[] } {
  const reasons: string[] = []
  let score = 0
  const similarity = titleSimilarity(query.title, candidate.title, candidate.originalTitle)
  if (similarity >= 0.98) reasons.push('title exact')
  else if (similarity >= 0.7) reasons.push('title close')
  score += similarity * 0.7

  if (query.year && candidate.year) {
    const diff = Math.abs(query.year - candidate.year)
    if (diff === 0) { score += 0.25; reasons.push(`year ${candidate.year}`) }
    else if (diff <= 1) { score += 0.08; reasons.push(`year within 1 (${candidate.year})`) }
    else { score -= 0.05 }
  } else if (!query.year) {
    score += 0.08
  }

  if (query.durationSeconds && candidate.runtimeMinutes) {
    const diff = Math.abs(query.durationSeconds / 60 - candidate.runtimeMinutes)
    if (diff <= 5) { score += 0.05; reasons.push('runtime within 5 min') }
    else if (diff <= 15) { score += 0.02; reasons.push('runtime within 15 min') }
    else if (diff > 60) { score -= 0.1 }
  }

  score += Math.min(Math.max(candidate.popularity, 0), 200) / 200 * 0.02
  return { score: Math.max(0, Math.min(1, score)), reasons }
}

export function rankCandidates(query: MetadataQuery, candidates: MetadataCandidate[], limit = 5): ScoredCandidate[] {
  return candidates
    .map(candidate => ({ candidate, ...scoreCandidate(query, candidate) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

function yearOf(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = /(?:19|20)\d{2}/.exec(value)
  return match ? Number(match[0]) : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export interface TmdbOptions {
  apiKey: string
  language?: string
  fetchImpl?: FetchLike
  timeoutMs?: number
  minIntervalMs?: number
  failureTtlMs?: number
}

interface CachedFailure { at: number; message: string }

export function createTmdbProvider(options: TmdbOptions): MetadataProvider {
  const language = options.language ?? DEFAULT_LANGUAGE
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
  const failureTtlMs = options.failureTtlMs ?? FAILURE_TTL_MS
  const failures = new Map<string, CachedFailure>()
  let lastRequestAt = 0

  const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

  async function request(path: string, params: Record<string, string>): Promise<unknown> {
    const fetchImpl: FetchLike | undefined = options.fetchImpl
      ?? (typeof globalThis.fetch === 'function' ? (globalThis.fetch as unknown as FetchLike) : undefined)
    if (!fetchImpl) throw new Error('Online metadata requires a runtime with fetch()')
    const cacheKey = `${path}?${JSON.stringify(params)}`
    const cached = failures.get(cacheKey)
    if (cached && Date.now() - cached.at < failureTtlMs) throw new Error(cached.message)

    // Space requests out instead of firing the whole batch at the API.
    const wait = lastRequestAt + minIntervalMs - Date.now()
    if (wait > 0) await sleep(wait)
    lastRequestAt = Date.now()

    const query = new URLSearchParams({ ...params, api_key: options.apiKey, language })
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
    try {
      const response = await fetchImpl(`https://api.themoviedb.org/3${path}?${query.toString()}`,
        controller ? { signal: controller.signal } : undefined)
      if (!response.ok) throw new Error(`TMDB answered ${response.status}`)
      const payload = await response.json()
      failures.delete(cacheKey)
      return payload
    } catch (err) {
      const message = err instanceof Error && err.name === 'AbortError'
        ? 'TMDB did not answer in time'
        : err instanceof Error ? err.message : String(err)
      failures.set(cacheKey, { at: Date.now(), message })
      logWarn('[metadata-online] request failed:', path, message)
      throw new Error(message, { cause: err })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function mapResult(raw: unknown): MetadataCandidate | null {
    if (!raw || typeof raw !== 'object') return null
    const entry = raw as Record<string, unknown>
    const id = entry.id === undefined || entry.id === null ? null : String(entry.id)
    const title = textOrNull(entry.title) ?? textOrNull(entry.original_title)
    if (!id || !title) return null
    return {
      providerId: id,
      title,
      originalTitle: textOrNull(entry.original_title),
      year: yearOf(entry.release_date),
      overview: textOrNull(entry.overview),
      cast: [],
      studio: null,
      posterPath: textOrNull(entry.poster_path),
      popularity: numberOrNull(entry.popularity) ?? 0,
      runtimeMinutes: null,
    }
  }

  return {
    id: 'tmdb',
    async search(query: MetadataQuery): Promise<MetadataCandidate[]> {
      const baseParams: Record<string, string> = { query: query.title, include_adult: 'false', page: '1' }
      const toCandidates = (payload: unknown): MetadataCandidate[] => {
        const results = payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>).results
          : null
        if (!Array.isArray(results)) return []
        return results
          .slice(0, SEARCH_LIMIT)
          .map(mapResult)
          .filter((entry): entry is MetadataCandidate => entry !== null)
      }
      if (query.year) {
        const filtered = toCandidates(await request('/search/movie', { ...baseParams, year: String(query.year) }))
        if (filtered.length > 0) return filtered
        // A remaster or a differently-dated release misses the exact-year
        // filter; one unfiltered retry is cheaper than a missing poster, and
        // the scorer still penalizes a year that does not match.
      }
      return toCandidates(await request('/search/movie', baseParams))
    },
    async details(candidate: MetadataCandidate): Promise<MetadataCandidate> {
      const payload = await request(`/movie/${encodeURIComponent(candidate.providerId)}`, {
        append_to_response: 'credits',
      })
      if (!payload || typeof payload !== 'object') return candidate
      const entry = payload as Record<string, unknown>
      const credits = entry.credits && typeof entry.credits === 'object'
        ? (entry.credits as Record<string, unknown>)
        : null
      const cast = credits && Array.isArray(credits.cast)
        ? credits.cast
          .map(person => person && typeof person === 'object' ? textOrNull((person as Record<string, unknown>).name) : null)
          .filter((name): name is string => !!name)
          .slice(0, 15)
        : []
      const companies = Array.isArray(entry.production_companies) ? entry.production_companies : []
      const firstCompany = companies[0] && typeof companies[0] === 'object'
        ? textOrNull((companies[0] as Record<string, unknown>).name)
        : null
      return {
        ...candidate,
        // The details response is localized as well; prefer it when present.
        title: textOrNull(entry.title) ?? candidate.title,
        originalTitle: textOrNull(entry.original_title) ?? candidate.originalTitle,
        year: yearOf(entry.release_date) ?? candidate.year,
        overview: textOrNull(entry.overview) ?? candidate.overview,
        cast,
        studio: firstCompany,
        runtimeMinutes: numberOrNull(entry.runtime),
        posterPath: textOrNull(entry.poster_path) ?? candidate.posterPath,
      }
    },
    posterUrl(candidate: MetadataCandidate, size: 320 | 1280): string | null {
      if (!candidate.posterPath) return null
      // w342/w1280 are TMDB's fixed CDN widths; the stored tiers stay 320/1280.
      return `https://image.tmdb.org/t/p/${size === 1280 ? 'w1280' : 'w342'}${candidate.posterPath}`
    },
  }
}
