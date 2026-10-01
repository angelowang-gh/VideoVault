import type { SeriesEpisode, SeriesGroup, SeriesInfo, VideoFile } from './types'

// Filename → series membership. Recognized patterns, first match wins:
//   1. "S01E02" / "s1 e2" (separators tolerated) → season 1, episode 2
//   2. "第2季 第05集" (Chinese markers) -> season 2, episode 5
//   3. "EP05" as a standalone token → season 1, episode 5
//   4. "第05集" alone -> season 1, episode 5
// The series name is the text before the match; when the filename carries only
// the marker (e.g. "S01E02.mkv"), the parent folder names the show.
interface SeriesPattern {
  pattern: RegExp
  // null = no season in the filename (defaults to 1)
  seasonGroup: number | null
  episodeGroup: number
}

const SERIES_PATTERNS: SeriesPattern[] = [
  { pattern: /[Ss](\d{1,2})(?!\d)[\s._-]*[Ee](\d{1,3})(?!\d)/, seasonGroup: 1, episodeGroup: 2 },
  { pattern: /第\s*(\d{1,3})\s*季[\s\S]{0,10}?第\s*(\d{1,4})\s*[集话話回]/, seasonGroup: 1, episodeGroup: 2 },
  { pattern: /(?:^|[^\p{L}\p{N}])[Ee][Pp](\d{1,4})(?!\p{N})/u, seasonGroup: null, episodeGroup: 1 },
  { pattern: /第\s*(\d{1,4})\s*[集话話回]/, seasonGroup: null, episodeGroup: 1 },
]

function parentFolder(filePath: string | undefined): string {
  if (!filePath) return ''
  const dir = filePath.replace(/[\\/][^\\/]*$/, '')
  return dir.split(/[\\/]/).filter(Boolean).pop() ?? ''
}

export function parseSeriesInfo(fileName: string, filePath?: string): SeriesInfo | null {
  const base = fileName.replace(/\.[^.]+$/, '')
  for (const { pattern, seasonGroup, episodeGroup } of SERIES_PATTERNS) {
    const match = pattern.exec(base)
    if (!match) continue
    const season = seasonGroup === null ? 1 : Number(match[seasonGroup])
    const episode = Number(match[episodeGroup])
    if (!Number.isFinite(season) || !Number.isFinite(episode) || season <= 0 || episode <= 0) continue
    const prefix = base.slice(0, match.index).replace(/[\s._\-–—[\]()]+$/, '').trim()
    const name = prefix || parentFolder(filePath) || base
    return { key: name.trim().toLowerCase(), name, season, episode }
  }
  return null
}

export interface SeriesIndex {
  // Only shows with at least two parsed episodes become groups.
  groups: SeriesGroup[]
  infoByVideoId: Map<string, SeriesInfo>
}

export function buildSeriesIndex(videos: VideoFile[]): SeriesIndex {
  const byKey = new Map<string, SeriesGroup>()
  const infoByVideoId = new Map<string, SeriesInfo>()
  for (const video of videos) {
    const info = parseSeriesInfo(video.name, video.path)
    if (!info) continue
    infoByVideoId.set(video.id, info)
    let group = byKey.get(info.key)
    if (!group) {
      group = { key: info.key, name: info.name, episodes: [] }
      byKey.set(info.key, group)
    }
    group.episodes.push({ video, season: info.season, episode: info.episode })
  }
  const groups: SeriesGroup[] = []
  for (const group of byKey.values()) {
    if (group.episodes.length < 2) continue
    group.episodes.sort((a, b) => a.season - b.season
      || a.episode - b.episode
      || a.video.name.localeCompare(b.video.name))
    groups.push(group)
  }
  groups.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  return { groups, infoByVideoId }
}

export function compareEpisodes(a: SeriesEpisode, b: SeriesEpisode): number {
  return a.season - b.season
    || a.episode - b.episode
    || a.video.name.localeCompare(b.video.name)
}
