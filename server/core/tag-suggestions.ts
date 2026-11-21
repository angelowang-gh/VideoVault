import type { VideoMeta } from './types'

// Rule-based tag suggestions: predictable, explainable and cheap. No model,
// no inference — each rule reads a fact the prober already stored and proposes
// one tag. Only videos missing that tag are counted, so re-running the pass
// converges instead of piling up duplicates.

export type SuggestionRule = 'resolution' | 'decade' | 'duration'

export interface SuggestionInput {
  videoId: string
  name: string
  meta: VideoMeta
  /** Tag names already on the video (case-insensitive matching). */
  tagNames: string[]
}

export interface TagSuggestion {
  tag: string
  rule: SuggestionRule
  reason: string
  videoIds: string[]
  examples: string[]
}

const MIN_YEAR = 1900
const MAX_EXAMPLES = 5

const RULE_LABELS: Record<SuggestionRule, string> = {
  resolution: 'Resolution',
  decade: 'Release decade',
  duration: 'Duration',
}

// The tag vocabulary is intentionally tiny and English, matching the UI. A
// filter of the same name on the video is respected (no duplicate casing).
export function suggestTags(videos: SuggestionInput[], limit = 40): TagSuggestion[] {
  const currentYear = new Date().getFullYear()
  const buckets = new Map<string, { tag: string; rule: SuggestionRule; ids: string[]; examples: string[] }>()

  const propose = (video: SuggestionInput, tag: string, rule: SuggestionRule) => {
    const key = tag.toLowerCase()
    if (video.tagNames.some(name => name.toLowerCase() === key)) return
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { tag, rule, ids: [], examples: [] }
      buckets.set(key, bucket)
    }
    if (bucket.ids.includes(video.videoId)) return
    bucket.ids.push(video.videoId)
    if (bucket.examples.length < MAX_EXAMPLES) bucket.examples.push(video.name)
  }

  for (const video of videos) {
    const height = typeof video.meta.height === 'number' ? video.meta.height : 0
    if (height >= 2000) propose(video, '4K', 'resolution')
    else if (height >= 1000) propose(video, '1080p', 'resolution')
    else if (height >= 700) propose(video, '720p', 'resolution')

    const year = video.meta.year
    if (typeof year === 'number' && year >= MIN_YEAR && year <= currentYear + 1) {
      propose(video, `${Math.floor(year / 10) * 10}s`, 'decade')
    }

    const duration = typeof video.meta.duration === 'number' ? video.meta.duration : 0
    if (duration >= 9000) propose(video, 'Long', 'duration')
    else if (duration > 0 && duration <= 600) propose(video, 'Short', 'duration')
  }

  return [...buckets.values()]
    .map(bucket => ({
      tag: bucket.tag,
      rule: bucket.rule,
      reason: RULE_LABELS[bucket.rule],
      videoIds: bucket.ids,
      examples: bucket.examples,
    }))
    .sort((a, b) => b.videoIds.length - a.videoIds.length || a.tag.localeCompare(b.tag))
    .slice(0, limit)
}
