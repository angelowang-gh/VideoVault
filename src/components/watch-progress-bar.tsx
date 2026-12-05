import { formatDuration } from '@/lib/utils'
import type { VideoFile } from '@/lib/types'

// Thin progress line for a video left mid-way; hidden once finished.
export function WatchProgressBar({ video }: { video: VideoFile }) {
  const watch = video.watch
  if (!watch || watch.watched || watch.position <= 0) return null
  const pct = watch.duration > 0
    ? Math.min(100, Math.max(2, (watch.position / watch.duration) * 100))
    : 8
  return (
    <div title={`Stopped at ${formatDuration(watch.position)}`} className="absolute inset-x-0 bottom-0 z-10 h-[3px] bg-black/50">
      <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
    </div>
  )
}
