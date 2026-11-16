import { useNavigate } from 'react-router-dom'
import { ArrowLeft, ListVideo, Monitor, Smartphone, Timer, Tv } from 'lucide-react'
import { formatFileSize } from '@/lib/utils'
import { ORIENTATION_LABELS, DURATION_LABELS } from '@/lib/types'
import type { VideoFile } from '@/lib/types'
import { Button } from '../ui/button'
import { AddToCollectionButton } from '../add-to-collection'
import { ProfileSwitcher } from '../profile-switcher'

// Player header: back navigation, title, the collection/series context badge
// and the file stats strip.
export function PlayerHeader({ video, contextName, collectionId }: {
  video: VideoFile
  contextName: string | undefined
  collectionId: string | null
}) {
  const navigate = useNavigate()
  return (
    <div className="flex items-center gap-3 border-b border-border px-5 py-2 shrink-0">
      <Button
        variant="ghost"
        size="icon"
        className="shrink-0"
        title="Back"
        onClick={() => {
          // window.close() only works on script-opened windows; a normal tab
          // goes back, and a direct entry lands on the library.
          if (window.history.length > 1) navigate(-1)
          else navigate('/')
        }}
      >
        <ArrowLeft className="h-5 w-5" />
      </Button>
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <h2 title={video.meta.title ? `${video.meta.title} (${video.name})` : video.name} className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{video.meta.title?.trim() || video.name}</h2>
        {contextName && (
          <span
            title={collectionId ? 'Collection playback: auto-advances to the next video' : 'Series playback: auto-advances to the next episode'}
            className="flex shrink-0 items-center gap-1 rounded-md bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary"
          >
            {collectionId ? <ListVideo className="h-3 w-3" /> : <Tv className="h-3 w-3" />}
            <span className="max-w-32 truncate">{contextName}</span>
          </span>
        )}
        <AddToCollectionButton videoIds={[video.id]} />
        <ProfileSwitcher compact />
        <div className="flex min-w-0 max-w-[65%] items-center gap-3 overflow-x-auto whitespace-nowrap text-xs text-muted-foreground [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>span]:shrink-0">
          <span>{formatFileSize(video.size)}</span>
          <span>{video.extension.toUpperCase()}</span>
          <span>{new Date(video.lastModified).toLocaleDateString()}</span>
          {video.meta.year ? <span title="Release year">{video.meta.year}</span> : null}
          {video.meta.resolution && (
            <span className="rounded bg-primary/20 px-1.5 py-0.5 text-[10px] font-bold text-primary">
              {video.meta.resolution}
            </span>
          )}
          {video.meta.orientation && (
            <span className="flex items-center gap-0.5">
              {video.meta.orientation === 'portrait' ? (
                <Smartphone className="h-3 w-3" />
              ) : (
                <Monitor className="h-3 w-3" />
              )}
              {ORIENTATION_LABELS[video.meta.orientation]}
            </span>
          )}
          {video.meta.width && video.meta.height && (
            <span>{video.meta.width}x{video.meta.height}</span>
          )}
          {video.meta.durationCategory && (
            <span className="flex items-center gap-0.5">
              <Timer className="h-3 w-3" />
              {DURATION_LABELS[video.meta.durationCategory]}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
