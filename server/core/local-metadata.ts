import fs from 'fs'
import path from 'path'
import { defaultMeta, loadData, persistVideoMeta } from './data'
import { getCoverPath } from './paths'
import type { VideoMeta } from './types'

// --- Local metadata provider (NFO + sibling poster) ---
// The zero-network half of the metadata pipeline: a Kodi/Jellyfin-style
// `<name>.nfo` (or a folder-wide `movie.nfo`) next to the video, plus
// `poster.jpg` / `<name>-poster.jpg` artwork. No API key, no external request,
// works on an offline LAN — and it only ever fills fields that are still
// empty, so anything typed by hand always wins.
//
// A remote provider (TMDB) can be layered later behind the same kind of
// per-video entry point; keeping the local half dependency-free is what makes
// the feature useful today.

const NFO_MAX_BYTES = 2 * 1024 * 1024
const POSTER_MAX_BYTES = 24 * 1024 * 1024

export interface LocalMetadata {
  title?: string
  year?: number
  cast?: string[]
  studio?: string
  synopsis?: string
  posterPath?: string
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
}

// NFO is XML, but the handful of tags read here do not justify an XML
// dependency. Tag bodies may contain markup (plot text) or CDATA, so both are
// flattened before entity decoding.
function firstTag(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)
  if (!match) return null
  const text = match[1]
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, '')
    .trim()
  return text ? decodeXmlEntities(text) : null
}

export function parseNfo(xml: string): LocalMetadata {
  const result: LocalMetadata = {}
  const title = firstTag(xml, 'title') ?? firstTag(xml, 'originaltitle')
  if (title) result.title = title
  // <year> is the canonical field; <premiered> is the fallback and only its
  // four-digit year is used.
  const yearText = firstTag(xml, 'year') ?? firstTag(xml, 'premiered') ?? firstTag(xml, 'releasedate')
  const yearMatch = yearText ? /(?:19|20)\d{2}/.exec(yearText) : null
  if (yearMatch) result.year = Number(yearMatch[0])
  const synopsis = firstTag(xml, 'plot') ?? firstTag(xml, 'synopsis') ?? firstTag(xml, 'outline')
  if (synopsis) result.synopsis = synopsis
  const studio = firstTag(xml, 'studio')
  if (studio) result.studio = studio
  const cast: string[] = []
  for (const actor of xml.match(/<actor(?:\s[^>]*)?>[\s\S]*?<\/actor>/gi) ?? []) {
    // Kodi nests <name>; some generators emit the bare name as text content.
    const name = firstTag(actor, 'name') ?? firstTag(actor, 'actor')
      ?? decodeXmlEntities(actor.replace(/<[^>]*>/g, '').trim())
    if (name && !cast.includes(name)) cast.push(name)
  }
  if (cast.length > 0) result.cast = cast.slice(0, 30)
  return result
}

// Reads the NFO and the first existing poster candidate for one video. Missing
// files are normal, so every failure is swallowed into "no local metadata".
export function readLocalMetadata(videoPath: string): LocalMetadata {
  const dir = path.dirname(videoPath)
  const base = path.basename(videoPath, path.extname(videoPath))
  const result: LocalMetadata = {}
  for (const name of [`${base}.nfo`, 'movie.nfo']) {
    const nfoPath = path.join(dir, name)
    try {
      const stat = fs.statSync(nfoPath)
      if (!stat.isFile() || stat.size > NFO_MAX_BYTES) continue
      const parsed = parseNfo(fs.readFileSync(nfoPath, 'utf8'))
      // Per-field merge, first file wins: a movie.nfo can still fill what a
      // sparse <name>.nfo left out.
      if (result.title === undefined && parsed.title !== undefined) result.title = parsed.title
      if (result.year === undefined && parsed.year !== undefined) result.year = parsed.year
      if (result.cast === undefined && parsed.cast !== undefined) result.cast = parsed.cast
      if (result.studio === undefined && parsed.studio !== undefined) result.studio = parsed.studio
      if (result.synopsis === undefined && parsed.synopsis !== undefined) result.synopsis = parsed.synopsis
    } catch { /* absent or unreadable NFO */ }
  }
  for (const name of [`${base}-poster.jpg`, `${base}-poster.jpeg`, 'poster.jpg', 'folder.jpg']) {
    const posterPath = path.join(dir, name)
    try {
      const stat = fs.statSync(posterPath)
      if (stat.isFile() && stat.size > 0 && stat.size <= POSTER_MAX_BYTES) {
        result.posterPath = posterPath
        break
      }
    } catch { /* try the next candidate */ }
  }
  return result
}

// Only empty fields are written: a hand-typed title or an existing cast list is
// never replaced by a file on disk.
function applyLocalMetadata(meta: VideoMeta, local: LocalMetadata): boolean {
  let changed = false
  if (local.title && !meta.title) { meta.title = local.title; changed = true }
  if (local.year !== undefined && (meta.year === undefined || meta.year === null)) {
    meta.year = local.year
    changed = true
  }
  if (local.cast && local.cast.length > 0 && (!meta.cast || meta.cast.length === 0)) {
    meta.cast = local.cast
    changed = true
  }
  if (local.studio && !meta.studio) { meta.studio = local.studio; changed = true }
  if (local.synopsis && !meta.synopsis) { meta.synopsis = local.synopsis; changed = true }
  return changed
}

export interface LocalMetadataImport {
  fields: boolean
  poster: boolean
}

// Imports one video. Idempotent: filled fields and an existing cover make a
// second run a no-op, which is what lets the explicit route be repeated.
export function importLocalMetadataForVideo(videoId: string, videoPath: string): LocalMetadataImport {
  try {
    const local = readLocalMetadata(videoPath)
    if (local.title === undefined && local.year === undefined && local.cast === undefined
      && local.studio === undefined && local.synopsis === undefined && local.posterPath === undefined) {
      return { fields: false, poster: false }
    }
    const data = loadData()
    const meta: VideoMeta = data.videoMeta[videoId] ?? { ...defaultMeta }
    const fields = applyLocalMetadata(meta, local)
    if (fields) data.videoMeta[videoId] = meta
    let poster = false
    // The cover slot doubles as "explicit artwork already chosen": a user
    // cover, a poster imported on an earlier run, or a retained cover after a
    // path remap all live at the same path and must not be overwritten here.
    const coverPath = getCoverPath(videoId)
    if (local.posterPath && !fs.existsSync(coverPath)) {
      try {
        const bytes = fs.readFileSync(local.posterPath)
        if (bytes.length > 0 && bytes.length <= POSTER_MAX_BYTES) {
          fs.mkdirSync(path.dirname(coverPath), { recursive: true })
          const tmpPath = `${coverPath}.${process.pid}.tmp`
          fs.writeFileSync(tmpPath, bytes)
          fs.renameSync(tmpPath, coverPath)
          const current = data.videoMeta[videoId] ?? meta
          // A version bump tells every client to drop its cached thumbnail.
          current.cover = { version: Date.now(), shotIndex: 0, shotVersion: 0 }
          data.videoMeta[videoId] = current
          poster = true
        }
      } catch { /* a locked or unwritable poster loses artwork, never the fields */ }
    }
    if (fields || poster) persistVideoMeta(videoId)
    return { fields, poster }
  } catch (err) {
    console.error('[local-metadata] import failed:', videoId, err)
    return { fields: false, poster: false }
  }
}
