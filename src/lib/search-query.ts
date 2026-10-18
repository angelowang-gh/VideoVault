import type { VideoFile } from './types'

// A tiny prefix query language for the search box, so one line can combine
// text, resolution, duration, rating, year, country, scene and person:
//
//   smith res:1080p dur:>10min rating:>=4 #tag @person
//
// Bare words stay free text (matched against the existing haystack + pinyin
// logic); prefixed terms parse into structured predicates. Unknown prefixes
// degrade to free text rather than erroring, so typing "res:" mid-word never
// blanks the grid. Prefix matching for country/scene/person/tag is a plain
// case-insensitive substring so partial values keep working.

export interface RatingPredicate {
  op?: '>=' | '<=' | '>' | '<'
  exact: number
}

export interface SearchPredicates {
  freeText: string[]
  resolutions: string[]
  durations: string[]
  ratings: RatingPredicate[]
  years: number[]
  countries: string[]
  scenes: string[]
  persons: string[]
  tagNames: string[]
}

export const EMPTY_PREDICATES: SearchPredicates = {
  freeText: [], resolutions: [], durations: [], ratings: [], years: [],
  countries: [], scenes: [], persons: [], tagNames: [],
}

const DURATION_VALUES = ['<1min', '1-5min', '5-10min', '10-30min', '30-60min', '>60min']
// dur:10-30min keeps its dash; only the comparison forms split on it.
const DURATION_COMPARISON_RE = /^(>=|<=|>|<)?(.+)$/

function parseRating(raw: string): RatingPredicate | null {
  const match = raw.match(/^(>=|<=|>|<)?(\d(?:\.\d)?)$/)
  if (!match) return null
  const value = Number(match[2])
  if (!Number.isFinite(value) || value < 0 || value > 5) return null
  return match[1] ? { op: match[1] as RatingPredicate['op'], exact: value } : { exact: value }
}

export function ratingMatches(video: VideoFile, rating: RatingPredicate): boolean {
  const value = video.meta.rating
  switch (rating.op) {
    case '>=': return value >= rating.exact
    case '<=': return value <= rating.exact
    case '>': return value > rating.exact
    case '<': return value < rating.exact
    default: return value === rating.exact
  }
}

export function parseSearchQuery(raw: string): SearchPredicates {
  const result: SearchPredicates = { ...EMPTY_PREDICATES, freeText: [], resolutions: [], durations: [], ratings: [], years: [], countries: [], scenes: [], persons: [], tagNames: [] }
  const query = raw.trim()
  if (!query) return result
  for (const token of query.split(/\s+/)) {
    if (token.length === 0) continue
    if (token.startsWith('#') && token.length > 1) {
      result.tagNames.push(token.slice(1).toLowerCase())
      continue
    }
    if (token.startsWith('@') && token.length > 1) {
      result.persons.push(token.slice(1).toLowerCase())
      continue
    }
    const colon = token.indexOf(':')
    if (colon <= 0 || colon === token.length - 1) {
      result.freeText.push(token.toLowerCase())
      continue
    }
    const prefix = token.slice(0, colon).toLowerCase()
    const value = token.slice(colon + 1)
    switch (prefix) {
      case 'res': {
        const resolution = value.toLowerCase()
        if (['4k', '2k', '1080p', '720p', '480p', 'other'].includes(resolution)) {
          result.resolutions.push(resolution === '4k' || resolution === '2k' ? resolution.toUpperCase() : resolution)
        } else {
          result.freeText.push(token.toLowerCase())
        }
        break
      }
      case 'dur': {
        const match = value.match(DURATION_COMPARISON_RE)
        const raw = match ? match[2].toLowerCase() : value.toLowerCase()
        const op = match?.[1]
        const direct = DURATION_VALUES.find(d => d === raw)
        if (direct) {
          result.durations.push(direct)
        } else if (op && (op === '>' || op === '>=')) {
          const minutes = Number(raw.replace(/min$/, ''))
          if (Number.isFinite(minutes)) {
            // Buckets only know their lower bound, so ">Nmin" maps to every
            // bucket at or above N — and, when N exceeds every bound, to the
            // top bucket, which is the only one that can hold such videos.
            const bounds = DURATION_VALUES.map(d => ({
              value: d,
              lo: Number(d.replace('min', '').split('-')[0].replace(/[<>]/g, '')),
            })).filter(b => Number.isFinite(b.lo))
            const covered = bounds.filter(b => b.lo >= minutes).map(b => b.value)
            result.durations.push(...(covered.length > 0 ? covered : [bounds[bounds.length - 1].value]))
          }
        } else {
          result.freeText.push(token.toLowerCase())
        }
        break
      }
      case 'rating': {
        const rating = parseRating(value)
        if (rating) result.ratings.push(rating)
        else result.freeText.push(token.toLowerCase())
        break
      }
      case 'year': {
        const year = Number(value)
        if (Number.isInteger(year) && year >= 1900 && year <= 2100) result.years.push(year)
        else result.freeText.push(token.toLowerCase())
        break
      }
      case 'country':
        result.countries.push(value.toLowerCase())
        break
      case 'scene':
        result.scenes.push(value.toLowerCase())
        break
      case 'person':
        result.persons.push(value.toLowerCase())
        break
      default:
        result.freeText.push(token.toLowerCase())
    }
  }
  return result
}
