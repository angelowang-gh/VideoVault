import type { HlsQuality } from './types'

const TIERS: HlsQuality[] = ['1080', '720', '480']
const HEIGHT: Record<HlsQuality, number> = { 1080: 1080, 720: 720, 480: 480 }

// Picks the first live-transcode tier for a viewer. Each tier is an independent
// server-side transcode, so starting at 1080p on a phone hotspot makes the
// first segment wait for a full-speed 1080p encode; picking from the reported
// downlink avoids that. Unknown connections get 720p — good enough to start
// quickly and cheap enough not to look broken. The choice is capped by the
// source resolution: a 720p file never requests an upscaled 1080p tier.
export function pickInitialQuality(sourceHeight: number | undefined, downlinkMbps: number | undefined): HlsQuality {
  const source = sourceHeight && sourceHeight > 0 ? sourceHeight : 1080
  const wanted: HlsQuality = downlinkMbps === undefined || !Number.isFinite(downlinkMbps)
    ? '720'
    : downlinkMbps < 2 ? '480' : downlinkMbps < 6 ? '720' : '1080'
  const affordable = TIERS.find(tier => HEIGHT[tier] <= source) ?? '480'
  return HEIGHT[wanted] <= HEIGHT[affordable] ? wanted : affordable
}
