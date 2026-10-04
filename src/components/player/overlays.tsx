import { X, Play, RefreshCw, SkipForward, MonitorPlay, FolderOpen } from 'lucide-react'
import { Button } from '../ui/button'
import { Thumbnail } from '../video-card'
import { formatDuration } from '@/lib/utils'
import type { VideoFile, FaceClusterInfo } from '@/lib/types'

export function folderOf(video: VideoFile): string {
  return video.path.replace(/[\\/][^\\/]*$/, '').toLowerCase()
}

// Similarity first: shared tags weigh most, then person, face clusters and the
// same folder; country and scene are weak signals. Unwatched videos get a
// boost, and equal scores stay random. The ×100 keeps the random tiebreak from
// bridging a full similarity point.
export function pickRecommendations(current: VideoFile, videos: VideoFile[], clusters: FaceClusterInfo[]): VideoFile[] {
  const currentTags = new Set(current.tagIds)
  const currentFolder = folderOf(current)
  const clusterIdsByVideo = new Map<string, string[]>()
  for (const cluster of clusters) {
    for (const id of cluster.videoIds) {
      const list = clusterIdsByVideo.get(id)
      if (list) list.push(cluster.id)
      else clusterIdsByVideo.set(id, [cluster.id])
    }
  }
  const currentClusters = new Set(clusterIdsByVideo.get(current.id) ?? [])
  const scored = videos
    .filter(v => v.id !== current.id)
    .map(v => {
      let score = 0
      for (const tid of v.tagIds) if (currentTags.has(tid)) score += 4
      if (current.meta.person && v.meta.person === current.meta.person) score += 4
      for (const cid of clusterIdsByVideo.get(v.id) ?? []) if (currentClusters.has(cid)) score += 2
      if (currentFolder && folderOf(v) === currentFolder) score += 2
      if (current.meta.country && v.meta.country === current.meta.country) score += 1
      if (current.meta.scene && v.meta.scene === current.meta.scene) score += 1
      if (!v.watch?.watched) score += 3
      return { video: v, score: score * 100 + Math.random() * 90 }
    })
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, 15).map(entry => entry.video)
}

export function ResumeOverlay({ resumeInfo, onResume, onStartOver }: {
  resumeInfo: { position: number; duration: number }
  onResume: () => void
  onStartOver: () => void
}) {
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/70 backdrop-blur-sm animate-fade-in">
      <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-card-hover animate-scale-in">
        <h3 className="text-sm font-semibold text-foreground">Resume where you left off?</h3>
        <p className="mt-2 text-sm text-muted-foreground">
          You stopped at {formatDuration(resumeInfo.position)}
          {resumeInfo.duration > 0 ? ` (total ${formatDuration(resumeInfo.duration)})` : ''}.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onStartOver}>Start over</Button>
          <Button size="sm" onClick={onResume}>Resume</Button>
        </div>
      </div>
    </div>
  )
}

export function RemuxOverlay({ remuxStatus }: {
  remuxStatus: { percent: number; speed: number | null } | null
}) {
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/70 backdrop-blur-sm animate-fade-in">
      <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 text-center shadow-card-hover animate-scale-in">
        <div className="mx-auto h-6 w-6 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
        <h3 className="mt-3 text-sm font-semibold text-foreground">Preparing a compatible stream…</h3>
        <p className="mt-2 text-xs tabular-nums text-muted-foreground" aria-live="polite">
          {remuxStatus && (remuxStatus.percent > 0 || remuxStatus.speed)
            ? `Remuxing to MP4 (no re-encoding) — ${remuxStatus.percent}%${remuxStatus.speed ? ` · ${remuxStatus.speed}x speed` : ''}`
            : 'Remuxing the container to MP4 without re-encoding…'}
        </p>
        <p className="mt-1 text-[10px] text-muted-foreground">Large files take a while; this happens only once per video.</p>
      </div>
    </div>
  )
}

export function DecodeFailedPanel({ codec, transcodeError, isLocal, onTranscode, onRetry, onReveal }: {
  codec?: string
  /** Server-side reason the live transcode failed, when one was attempted. */
  transcodeError?: string | null
  isLocal: boolean
  onTranscode: () => void
  onRetry: () => void
  onReveal: () => void
}) {
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/85 backdrop-blur-sm animate-fade-in">
      <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-card-hover text-center animate-scale-in">
        <MonitorPlay className="mx-auto h-8 w-8 text-muted-foreground" />
        <h3 className="mt-2 text-sm font-semibold text-foreground">This browser can't decode this file</h3>
        {transcodeError ? (
          <p className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-foreground">
            Live transcoding failed: {transcodeError} Retrying is paused for a few minutes — the source file may be corrupt or unreadable.
          </p>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">
            {codec
              ? `The video codec (${codec.toUpperCase()}) can't be decoded by browsers, so converting the container can't help. Watch it through a live transcode, or open its folder in Explorer.`
              : 'The container or codec (e.g. HEVC, AVI, WMV) isn\'t supported here. Watch it through a live transcode, or open its folder in Explorer.'}
          </p>
        )}
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <Button
            size="sm"
            title="Play while the file converts to H.264 in the background"
            onClick={onTranscode}
          >
            <MonitorPlay className="mr-1 h-3.5 w-3.5" />
            Transcode &amp; play
          </Button>
          <Button variant="outline" size="sm" onClick={onRetry}>Try again</Button>
          {isLocal && (
            <Button variant="outline" size="sm" onClick={onReveal}>
              <FolderOpen className="mr-1 h-3.5 w-3.5" />
              Open folder
            </Button>
          )}
        </div>
        <p className="mt-3 text-[10px] text-muted-foreground">
          Transcoding starts playing right away and converts the rest in the background — the whole timeline becomes seekable as the conversion advances.
        </p>
      </div>
    </div>
  )
}

export function UpNextOverlay({ upNext, countdown, isCollection, onCancel, onPlayNow }: {
  upNext: VideoFile
  countdown: number
  isCollection: boolean
  onCancel: () => void
  onPlayNow: () => void
}) {
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/85 backdrop-blur-sm animate-fade-in">
      <div className="mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-card-hover animate-scale-in text-center">
        <p className="text-xs text-muted-foreground">
          Auto-advancing in {countdown}s{isCollection ? '' : ' to the next episode'}
        </p>
        <div className="relative mx-auto mt-3 aspect-video w-56 overflow-hidden rounded-lg border border-border bg-surface">
          <Thumbnail key={`${upNext.id}:${upNext.meta.cover?.version ?? 0}`} videoId={upNext.id} coverVersion={upNext.meta.cover?.version} />
        </div>
        <p className="mt-2 truncate text-sm font-medium text-foreground" title={upNext.name}>{upNext.name}</p>
        <div className="mt-4 flex justify-center gap-2">
          <Button variant="outline" size="sm" onClick={onCancel}>Cancel, show picks</Button>
          <Button size="sm" onClick={onPlayNow}>
            <SkipForward className="h-3.5 w-3.5 mr-1" />
            Play now
          </Button>
        </div>
      </div>
    </div>
  )
}

export function RecommendationsOverlay({ videos, onClose, onShuffle, onPlay }: {
  videos: VideoFile[]
  onClose: () => void
  onShuffle: () => void
  onPlay: (video: VideoFile) => void
}) {
  return (
    <div className="absolute inset-0 z-20 overflow-y-auto scrollbar-thin bg-background/95 backdrop-blur-sm p-5 animate-fade-in">
      <div className="mb-4 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-foreground">Finished · recommended by tags / people / folder similarity, unwatched first</h3>
        <button
          onClick={onClose}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,190px),1fr))]">
        {videos.map(v => (
          <a
            key={v.id}
            href={`/video/${v.id}`}
            onClick={e => { e.preventDefault(); onPlay(v) }}
            className="group block"
          >
            <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-border bg-surface">
              <Thumbnail key={`${v.id}:${v.meta.cover?.version ?? 0}`} videoId={v.id} coverVersion={v.meta.cover?.version} className="group-hover:scale-105" />
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-smooth bg-background/30">
                <div className="h-8 w-8 rounded-full gradient-primary flex items-center justify-center shadow-glow">
                  <Play className="h-3.5 w-3.5 text-primary-foreground ml-0.5" />
                </div>
              </div>
            </div>
            <div className="mt-1 truncate text-[11px] text-foreground group-hover:text-primary transition-smooth">
              {v.name}
            </div>
          </a>
        ))}
      </div>
      <div className="mt-5 flex justify-center">
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          title="Re-roll the recommendations"
          onClick={onShuffle}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Shuffle
        </Button>
      </div>
    </div>
  )
}
