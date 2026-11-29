import { useMemo } from 'react'
import { canManage } from '@/lib/api'
import { Tag, Star, Heart, Globe, Clapperboard, Users, Film, Circle, CircleCheck, ExternalLink } from 'lucide-react'
import { useApp } from '@/lib/store'
import type { Rating, VideoFile, VideoMeta } from '@/lib/types'
import { TagBadge } from '../tag-badge'
import { MetaSelect, PersonSelect, AddTagDropdown, CastField, SynopsisField } from './metadata-fields'
import { toast, toastUndo } from '../ui/toast'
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

  // Studio options come from the library itself; no global registry needed.
  const studioOptions = useMemo(() =>
    [...new Set(videos.map(v => v.meta.studio).filter((studio): studio is string => !!studio))].sort(),
  [videos])

  const videoTags = tags.filter(t => video.tagIds.includes(t.id))
  const availableTags = tags.filter(t => !video.tagIds.includes(t.id))

  // Every control here saves in the background. A failed write has to be
  // visible — otherwise the panel keeps showing the edit as if it were stored.
  // saveTags reports whether the write landed, so an Undo is offered only for
  // a change that actually happened.
  const saveMeta = async (patch: Partial<VideoMeta>) => {
    try {
      await updateVideoMeta(video.id, patch)
    } catch (err) {
      toast(err instanceof Error ? `Couldn't save: ${err.message}` : "Couldn't save this change", 'error')
    }
  }

  const saveTags = async (tagIds: string[]): Promise<boolean> => {
    try {
      await updateVideoTags(video.id, tagIds)
      return true
    } catch (err) {
      toast(err instanceof Error ? `Couldn't save tags: ${err.message}` : "Couldn't save tags", 'error')
      return false
    }
  }

  // Tags are L0 (risk-tier review): adding or removing one tag on one video
  // is reversible and trivially re-done, so it takes effect at once and
  // offers Undo — no dialog per click. Confirming each one made tagging a
  // video a gauntlet of identical prompts.
  const handleAddTag = async (tagId: string) => {
    const tag = tags.find(t => t.id === tagId)
    const previous = video.tagIds
    if (!(await saveTags([...previous, tagId]))) return
    toastUndo(`Added tag "${tag?.name}"`, async () => { await saveTags(previous) })
  }

  const handleRemoveTag = async (tagId: string) => {
    const tag = tags.find(t => t.id === tagId)
    const previous = video.tagIds
    if (!(await saveTags(previous.filter(id => id !== tagId)))) return
    toastUndo(`Removed tag "${tag?.name}"`, async () => { await saveTags(previous) })
  }

  const handleSetRating = async (rating: Rating) => {
    await saveMeta({ rating })
  }

  const handleToggleWatched = async () => {
    const nextWatched = !video.watch?.watched
    if (!nextWatched) onUnwatch()
    try {
      await setVideoWatched(video.id, nextWatched)
    } catch (err) {
      toast(err instanceof Error ? `Couldn't update watch state: ${err.message}` : "Couldn't update watch state", 'error')
    }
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
              onClick={() => void saveMeta({ favorite: !video.meta.favorite })}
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

          {/* Shared classification is a manager concern; a viewer's editor
              shows only the personal watched/favorite/rating slice. */}
          {canManage() ? (<>
          {/* Country */}
          <div className="flex items-center gap-2">
            <Globe className="h-3.5 w-3.5 text-muted-foreground" />
            <MetaSelect
              value={video.meta.country}
              options={countries}
              placeholder="Country"
              onChange={country => void saveMeta({ country })}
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
              onChange={scene => void saveMeta({ scene })}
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
              onChange={person => void saveMeta({ person })}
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
              onChange={studio => void saveMeta({ studio })}
            />
          </div>

          {/* Cast */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Cast:</span>
            <CastField cast={video.meta.cast ?? []} onChange={cast => void saveMeta({ cast })} />
          </div>

          {/* Douban is a jump-out only: its pages are never scraped. */}
          <div className="flex items-center gap-2">
            <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
            <a
              href={`https://search.douban.com/movie/subject_search?search_text=${encodeURIComponent(video.meta.title || video.name.replace(/\.[^.]+$/, ''))}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              Search on Douban
            </a>
          </div>
          </>
          ) : null}
        </div>

        {canManage() ? (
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
        ) : null}
      </div>

      {canManage() ? (
      <div className="mt-2 border-t border-border/60 pt-2">
        <SynopsisField synopsis={video.meta.synopsis} onSave={synopsis => void saveMeta({ synopsis })} />
      </div>
      ) : null}
    </div>
  )
}
