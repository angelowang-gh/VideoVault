// OpenSubtitles REST client (api.opensubtitles.com).
//
// Opt-in: without VIDEOVAULT_OPENSUBTITLES_API_KEY every call fails with a
// "not configured" error the route turns into a friendly message. Search is a
// plain GET; downloading spends the account's daily quota, so the route limits
// it separately from local subtitle uploads.
import { gunzipSync } from 'zlib'

const DEFAULT_BASE_URL = 'https://api.opensubtitles.com/api/v1'
const REQUEST_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 20_000
const MAX_SUBTITLE_BYTES = 10 * 1024 * 1024

// Languages offered in the player. OpenSubtitles uses the same codes.
export const ONLINE_SUBTITLE_LANGUAGES = [
  { code: 'zh-cn', label: '简体中文' },
  { code: 'zh-tw', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
] as const

export type OnlineSubtitleLanguage = typeof ONLINE_SUBTITLE_LANGUAGES[number]['code']

export interface OnlineSubtitleCandidate {
  fileId: number
  language: string
  release: string
  downloads: number
  hearingImpaired: boolean
}

export interface OnlineSubtitleQuery {
  title: string
  year?: number | null
  season?: number | null
  episode?: number | null
  language: string
}

export class OpenSubtitlesError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message)
    this.name = 'OpenSubtitlesError'
  }
}

export function openSubtitlesApiKey(): string | null {
  const key = process.env.VIDEOVAULT_OPENSUBTITLES_API_KEY?.trim()
  return key ? key : null
}

export function isOpenSubtitlesConfigured(): boolean {
  return openSubtitlesApiKey() !== null
}

function baseUrl(): string {
  return (process.env.VIDEOVAULT_OPENSUBTITLES_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '')
}

function headers(key: string, json = false): Record<string, string> {
  return {
    'Api-Key': key,
    // OpenSubtitles asks for an identifying User-Agent; the override lets an
    // operator satisfy their own naming convention.
    'User-Agent': process.env.VIDEOVAULT_OPENSUBTITLES_USER_AGENT?.trim() || 'VideoVault',
    Accept: 'application/json',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  }
}

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new OpenSubtitlesError(timedOut ? 'OpenSubtitles did not answer in time' : 'Could not reach OpenSubtitles')
  }
}

function upstreamMessage(status: number): string {
  if (status === 401 || status === 403) return 'The OpenSubtitles API key was rejected'
  if (status === 406) return 'OpenSubtitles could not satisfy this request'
  if (status === 429) return 'OpenSubtitles rate limit reached — try again later'
  return `OpenSubtitles request failed (HTTP ${status})`
}

export async function searchOpenSubtitles(query: OnlineSubtitleQuery): Promise<OnlineSubtitleCandidate[]> {
  const key = openSubtitlesApiKey()
  if (!key) throw new OpenSubtitlesError('Online subtitles are not configured', 503)
  const title = query.title.trim()
  if (!title) return []

  const params = new URLSearchParams({
    query: title,
    languages: query.language,
    order_by: 'download_count',
    order_direction: 'desc',
  })
  if (query.year) params.set('year', String(query.year))
  if (query.season) params.set('season_number', String(query.season))
  if (query.episode) params.set('episode_number', String(query.episode))

  const response = await request(`${baseUrl()}/subtitles?${params.toString()}`, { headers: headers(key) }, REQUEST_TIMEOUT_MS)
  if (!response.ok) throw new OpenSubtitlesError(upstreamMessage(response.status), response.status === 429 ? 429 : 502)

  const payload = await response.json() as {
    data?: Array<{
      attributes?: {
        language?: unknown
        release?: unknown
        download_count?: unknown
        hearing_impaired?: unknown
        files?: Array<{ file_id?: unknown }>
      }
    }>
  }
  const seen = new Set<number>()
  const results: OnlineSubtitleCandidate[] = []
  for (const entry of payload.data ?? []) {
    const attributes = entry.attributes ?? {}
    const fileId = Number(attributes.files?.[0]?.file_id)
    if (!Number.isInteger(fileId) || fileId <= 0 || seen.has(fileId)) continue
    seen.add(fileId)
    results.push({
      fileId,
      language: typeof attributes.language === 'string' ? attributes.language : query.language,
      release: typeof attributes.release === 'string' ? attributes.release : '',
      downloads: Number(attributes.download_count) || 0,
      hearingImpaired: attributes.hearing_impaired === true,
    })
    if (results.length >= 10) break
  }
  return results
}

// Opens a fresh download link then fetches the file. The link is short-lived
// and does not need the API key; gzip is unwrapped because some mirrors still
// serve .srt.gz even when srt was requested.
export async function downloadOpenSubtitles(fileId: number, language: string): Promise<{ bytes: Buffer; fileName: string; language: string }> {
  const key = openSubtitlesApiKey()
  if (!key) throw new OpenSubtitlesError('Online subtitles are not configured', 503)

  const ticket = await request(`${baseUrl()}/download`, {
    method: 'POST',
    headers: headers(key, true),
    body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }),
  }, REQUEST_TIMEOUT_MS)
  if (!ticket.ok) throw new OpenSubtitlesError(upstreamMessage(ticket.status), ticket.status === 429 ? 429 : 502)
  const issued = await ticket.json() as { link?: unknown; file_name?: unknown }
  if (typeof issued.link !== 'string' || !issued.link) {
    throw new OpenSubtitlesError('OpenSubtitles returned no download link')
  }

  const file = await request(issued.link, {
    headers: { 'User-Agent': process.env.VIDEOVAULT_OPENSUBTITLES_USER_AGENT?.trim() || 'VideoVault' },
  }, DOWNLOAD_TIMEOUT_MS)
  if (!file.ok) throw new OpenSubtitlesError(upstreamMessage(file.status), 502)
  const declared = Number(file.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_SUBTITLE_BYTES) {
    throw new OpenSubtitlesError('The subtitle file is larger than 10 MB')
  }
  let bytes = Buffer.from(await file.arrayBuffer())
  if (bytes.length > MAX_SUBTITLE_BYTES) throw new OpenSubtitlesError('The subtitle file is larger than 10 MB')
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = gunzipSync(bytes, { maxOutputLength: MAX_SUBTITLE_BYTES })
    } catch {
      throw new OpenSubtitlesError('The downloaded subtitle archive is damaged')
    }
  }
  const fileName = typeof issued.file_name === 'string' && issued.file_name ? issued.file_name : `subtitle-${fileId}.srt`
  return { bytes, fileName, language }
}
