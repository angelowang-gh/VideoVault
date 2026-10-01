import type { VideoFile } from './types'
import { parseSeriesInfo } from './series'

// Offline filename → title/year suggestions (smart recognition). Everything runs
// locally: strip technical tags and season/episode markers, lift a standalone
// year out, and clean separators. TMDb-style online scraping can build on
// these candidates later; nothing here ever touches the network.
export interface TitleSuggestion {
  title: string | null
  year: number | null
}

const TECH_TAG_RE = /(?:^|[\s._\-(\[])(?:\d{3,4}[pi]|x264|x265|h\.?264|h\.?265|hevc|avc|BluRay|Blu-Ray|BDRip|WEB-?DL|WEBRip|HDR|10bit|8bit|60fps|HFR|REMUX|AAC|FLAC|DTS(?:-HD)?|AC3|5\.1|7\.1|DualAudio|Sub(?:s|bed)?|Chs|Cht|GB|MP4|AVI|MKV)(?=$|[\s._\)\]]|[.\-_]+)/gi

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

export function parseTitleInfo(fileName: string, filePath?: string): TitleSuggestion {
  const base = fileName.replace(/\.[^.]+$/, '')

  // The series marker is stripped first so "Show S01E02" suggests the show.
  const seriesInfo = parseSeriesInfo(base, filePath)
  let working = base
  if (seriesInfo) {
    const marker = new RegExp(`[Ss]0*${seriesInfo.season}[\\s._-]*[Ee]0*${seriesInfo.episode}`
      + `|第\\s*0*${seriesInfo.season}\\s*季[\\s\\S]{0,10}?第\\s*0*${seriesInfo.episode}\\s*[集话話回]`
      + `|第\\s*0*${seriesInfo.episode}\\s*[集话話回]`
      + `|[Ee][Pp]0*${seriesInfo.episode}(?!\\d)`)
    working = working.replace(marker, ' ')
  }

  // Year: prefer the last standalone 19xx/20xx (titles rarely end in one).
  let year: number | null = null
  const yearMatches = [...working.matchAll(/(?:^|[^\d])(19\d{2}|20\d{2})(?![\d])/g)]
  if (yearMatches.length > 0) {
    const last = yearMatches[yearMatches.length - 1]
    const value = Number(last[1])
    if (value >= 1900 && value <= 2100) {
      year = value
      working = working.slice(0, last.index) + ' ' + working.slice((last.index ?? 0) + last[0].length)
    }
  }

  working = working.replace(TECH_TAG_RE, ' ')

  let title = cleanTitle(working)
  if (!title && seriesInfo) title = cleanTitle(seriesInfo.name)

  return {
    title: title || null,
    year,
  }
}

// Batch suggestions keyed by video id, skipping videos whose filename offers
// nothing new (the parsed title equals the raw name and no year was found).
export function suggestTitleInfos(videos: VideoFile[]): Map<string, TitleSuggestion & { changed: boolean }> {
  const result = new Map<string, TitleSuggestion & { changed: boolean }>()
  for (const video of videos) {
    const suggestion = parseTitleInfo(video.name, video.path)
    const changed = !!suggestion.title && suggestion.title !== video.name
      || suggestion.year !== undefined && suggestion.year !== null
    result.set(video.id, { ...suggestion, changed })
  }
  return result
}
