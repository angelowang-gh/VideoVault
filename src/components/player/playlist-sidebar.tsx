import { ListVideo, Tv } from 'lucide-react'
import type { VideoFile } from '@/lib/types'
import { Thumbnail } from '../video-card'
import { cn } from '@/lib/utils'

// Playlist sidebar: six thumbnails around the current video, ordered by the
// playback context (collection/series) or the main grid.
export function PlaylistSidebar({ playlist, activeId, contextName, collectionId, onSelect }: {
  playlist: VideoFile[]
  activeId: string | undefined
  contextName: string | undefined
  collectionId: string | null
  onSelect: (videoId: string) => void
}) {
  return (
    // Hidden below md: a fixed 12rem column leaves a portrait phone (~390px)
    // roughly 200px for the video itself. Small screens get PlaylistStrip
    // (a horizontal filmstrip under the video) instead.
    <aside className="hidden w-48 shrink-0 overflow-hidden border-l border-border p-3 md:block">
      <div className="flex h-full flex-col gap-2">
        {contextName && (
          <p className="flex shrink-0 items-center gap-1 text-[10px] font-medium text-muted-foreground" title={contextName}>
            {collectionId ? <ListVideo className="h-3 w-3 shrink-0" /> : <Tv className="h-3 w-3 shrink-0" />}
            <span className="truncate">{collectionId ? 'Collection' : 'Series'}: {contextName}</span>
          </p>
        )}
        {playlist.map(video => (
          <NavThumb
            key={video.id}
            video={video}
            active={video.id === activeId}
            onClick={() => onSelect(video.id)}
          />
        ))}
      </div>
    </aside>
  )
}

function NavThumb({ video, active, onClick }: { video: VideoFile; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      title={video.name}
      className={cn(
        'group relative min-h-0 flex-1 overflow-hidden rounded-lg border text-left transition-smooth',
        active
          ? 'border-primary'
          : 'border-border hover:border-primary/50',
      )}
    >
      <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} className="object-contain group-hover:scale-105" />
      {active && (
        <span className="pointer-events-none absolute left-1 top-1 z-10 rounded bg-primary px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground">
          Now playing
        </span>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-background/95 via-background/60 to-transparent px-1.5 pb-1 pt-4">
        <p className={cn(
          'truncate text-[10px] leading-tight',
          active ? 'font-medium text-primary' : 'text-foreground',
        )}>
          {video.name}
        </p>
      </div>
    </button>
  )
}

// Small-screen counterpart of PlaylistSidebar: the same neighbours as a
// horizontally scrollable filmstrip under the video, so a portrait phone keeps
// its full width for playback instead of losing 12rem to a fixed column.
export function PlaylistStrip({ playlist, activeId, onSelect }: {
  playlist: VideoFile[]
  activeId: string | undefined
  onSelect: (videoId: string) => void
}) {
  if (playlist.length === 0) return null
  return (
    <div className="shrink-0 border-t border-border px-2 py-2 md:hidden">
      <div className="flex gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {playlist.map(video => (
          <button
            key={video.id}
            onClick={() => onSelect(video.id)}
            title={video.name}
            className={cn(
              'relative h-16 w-28 shrink-0 overflow-hidden rounded-lg border text-left transition-smooth',
              video.id === activeId ? 'border-primary' : 'border-border',
            )}
          >
            <Thumbnail
              key={`${video.id}:${video.meta.cover?.version ?? 0}`}
              videoId={video.id}
              coverVersion={video.meta.cover?.version}
              className="object-cover"
            />
            {video.id === activeId && (
              <span className="pointer-events-none absolute left-1 top-1 z-10 rounded bg-primary px-1 py-0.5 text-[9px] font-bold text-primary-foreground">
                Now
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  )
}
