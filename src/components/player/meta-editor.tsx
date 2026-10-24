import { useMemo } from 'react'
import { Tag, Star, Heart, Globe, Clapperboard, Users, Film, Circle, CircleCheck } from 'lucide-react'
import { useApp } from '@/lib/store'
import type { Rating, VideoFile } from '@/lib/types'
import { TagBadge } from '../tag-badge'
import { MetaSelect, PersonSelect, AddTagDropdown, CastField, SynopsisField } from './metadata-fields'
import { useConfirm } from '../ui/confirm'
import { cn } from '@/lib/utils'

// Bottom panel of the player: watch/favorite toggles, rating, classification
// selects, cast, tags and the synopsis. All persistence goes through the
// store; the player only gets a hook into the unwatch side effect (stop +
// rewind + dismiss any end screens).
export function MetaEditor({ video, onUnwatch }: { video: VideoFile; onUnwatch: () => void }) {
  const {
    tags, updateVideoTags, updateVideoMeta,
    countries, scenes, persons,
    updateCountries, updateScenes, updatePersons,
    faceClusters, videos, setVideoWatched,
  } = useApp()
  const { confirm, dialog } = useConfirm()

  // Studio options come from the library itself; no global registry needed.
  const studioOptions = useMemo(() =>
    [...new Set(videos.map(v => v.meta.studio).filter((studio): studio is string => !!studio))].sort(),
  [videos])

  const videoTags = tags.filter(t => video.tagIds.includes(t.id))
  const availableTags = tags.filter(t => !video.tagIds.includes(t.id))

  const handleAddTag = async (tagId: string) => {
    const tag = tags.find(t => t.id === tagId)
    const ok = await confirm(`Add tag "${tag?.name}" to this video?`)
    if (!ok) return
    await updateVideoTags(video.id, [...video.tagIds, tagId])
  }

  const handleRemoveTag = async (tagId: string) => {
    const tag = tags.find(t => t.id === tagId)
    const ok = await confirm(`Remove tag "${tag?.name}" from this video?`)
    if (!ok) return
    await updateVideoTags(video.id, video.tagIds.filter(id => id !== tagId))
  }

  const handleSetRating = async (rating: Rating) => {
    await updateVideoMeta(video.id, { rating })
  }

  const handleToggleWatched = async () => {
    const nextWatched = !video.watch?.watched
    if (!nextWatched) onUnwatch()
    await setVideoWatched(video.id, nextWatched)
  }

  return (
    <div className="shrink-0 border-t border-border px-5 py-3">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-6 gap-y-2">
          {/* Watched toggle */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Watched:</span>
            <button
              onClick={() => void handleToggleWatched()}
              title={video.watch?.watched ? 'Mark as unwatched (clears progress)' : 'Mark as watched'}
              className="flex items-center gap-1 transition-smooth hover:scale-110"
            >
              {video.watch?.watched ? (
                <CircleCheck className="h-4 w-4 text-primary" />
              ) : (
                <Circle className="h-4 w-4 text-muted-foreground/60 hover:text-primary" />
              )}
              <span className={cn('text-xs', video.watch?.watched ? 'text-primary' : 'text-muted-foreground')}>
                {video.watch?.watched ? 'Watched' : 'Unwatched'}
              </span>
            </button>
          </div>

          {/* Favorite toggle */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Favorite:</span>
            <button
              onClick={() => void updateVideoMeta(video.id, { favorite: !video.meta.favorite })}
              title={video.meta.favorite ? 'Remove from favorites' : 'Add to favorites'}
              className="transition-smooth hover:scale-110"
            >
              <Heart className={cn('h-4 w-4', video.meta.favorite ? 'fill-destructive text-destructive' : 'text-muted-foreground/60 hover:text-destructive')} />
            </button>
          </div>

          {/* Star Rating */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Rating:</span>
            <div className="flex items-center gap-0.5" title={video.meta.ratingSource === 'folder' ? 'Inherited from the folder default — click a star to make it your own rating' : undefined}>
              {[1, 2, 3, 4, 5].map(i => (
                <button
                  key={i}
                  onClick={() => void handleSetRating((video.meta.rating === i ? 0 : i) as Rating)}
                  className="p-0.5 transition-smooth hover:scale-110"
                >
                  <Star
                    className={cn(
                      'h-4 w-4 transition-smooth',
                      i <= video.meta.rating
                        // Folder-default stars render dimmed until someone
                        // hand-sets a rating over them.
                        ? video.meta.ratingSource === 'folder'
                          ? 'fill-yellow-400/40 text-yellow-400/60'
                          : 'fill-yellow-400 text-yellow-400'
                        : 'text-muted-foreground/40 hover:text-yellow-400/60',
                    )}
                  />
                </button>
              ))}
            </div>
          </div>

          {/* Country */}
          <div className="flex items-center gap-2">
            <Globe className="h-3.5 w-3.5 text-muted-foreground" />
            <MetaSelect
              value={video.meta.country}
              options={countries}
              placeholder="Country"
              onChange={country => void updateVideoMeta(video.id, { country })}
              onAddOption={updateCountries}
            />
          </div>

          {/* Scene */}
          <div className="flex items-center gap-2">
            <Clapperboard className="h-3.5 w-3.5 text-muted-foreground" />
            <MetaSelect
              value={video.meta.scene}
              options={scenes}
              placeholder="Scene"
              onChange={scene => void updateVideoMeta(video.id, { scene })}
              onAddOption={updateScenes}
            />
          </div>

          {/* Person */}
          <div className="flex items-center gap-2">
            <Users className="h-3.5 w-3.5 text-muted-foreground" />
            <PersonSelect
              video={video}
              clusters={faceClusters}
              customPersons={persons}
              onChange={person => void updateVideoMeta(video.id, { person })}
              onAddPersons={updatePersons}
            />
          </div>

          {/* Studio */}
          <div className="flex items-center gap-2">
            <Film className="h-3.5 w-3.5 text-muted-foreground" />
            <MetaSelect
              value={video.meta.studio ?? ''}
              options={studioOptions}
              placeholder="Studio"
              onChange={studio => void updateVideoMeta(video.id, { studio })}
            />
          </div>

          {/* Cast */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Cast:</span>
            <CastField cast={video.meta.cast ?? []} onChange={cast => void updateVideoMeta(video.id, { cast })} />
          </div>
        </div>

        {/* Tags row */}
        <div className="ml-auto flex min-w-0 max-w-[45%] flex-wrap items-center justify-end gap-2 [&>span]:max-w-full [&>span]:break-all">
          <Tag className="h-4 w-4 text-muted-foreground shrink-0" />
          {videoTags.map(tag => (
            <TagBadge
              key={tag.id}
              name={tag.name}
              color={tag.color}
              size="md"
              removable
              onRemove={() => void handleRemoveTag(tag.id)}
            />
          ))}
          {availableTags.length > 0 && (
            <AddTagDropdown availableTags={availableTags} onAdd={tagId => void handleAddTag(tagId)} />
          )}
          {videoTags.length === 0 && availableTags.length === 0 && (
            <span className="text-xs text-muted-foreground">No tags available</span>
          )}
        </div>
      </div>

      {/* Synopsis row */}
      <div className="mt-2 border-t border-border/60 pt-2">
        <SynopsisField synopsis={video.meta.synopsis} onSave={synopsis => void updateVideoMeta(video.id, { synopsis })} />
      </div>
      {dialog}
    </div>
  )
}
