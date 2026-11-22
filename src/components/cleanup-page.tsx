import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Equal, Recycle, RefreshCw } from 'lucide-react'
import { api } from '@/lib/api'
import { useApp } from '@/lib/store'
import { formatFileSize } from '@/lib/utils'
import type { ScanResult, VideoFile } from '@/lib/types'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { Thumbnail } from './video-card'

// The two cleanup views the roadmap asks for, both rule-based: finished videos
// that are still on disk (largest first, so the reclaim is obvious) and
// duplicate groups where every copy is rated low. Nothing here deletes
// silently — every action confirms and the files land in the recycle bin.
const WATCHED_LIMIT = 100
const LOW_RATING = 2

export function CleanupPage({ onOpenDuplicates }: { onOpenDuplicates: () => void }) {
  const { deleteVideos, refreshVideos, duplicateScan } = useApp()
  const { confirm, dialog } = useConfirm()
  const [watched, setWatched] = useState<ScanResult | null>(null)
  const [groupVideos, setGroupVideos] = useState<Record<string, VideoFile>>({})
  const [busyId, setBusyId] = useState<string | null>(null)

  const loadWatched = useCallback(async () => {
    try {
      setWatched(await api.getVideos({
        limit: WATCHED_LIMIT,
        query: { watchFilter: 'watched', sort: 'size', dir: 'desc' },
      }))
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not load watched videos', 'error')
    }
  }, [])
  useEffect(() => { void loadWatched() }, [loadWatched])

  // A duplicate scan stores ids only, and members can sit outside the loaded
  // grid window; the batch-ids endpoint resolves their ratings.
  const groups = useMemo(() => duplicateScan?.groups ?? [], [duplicateScan])
  const groupIds = useMemo(() => [...new Set(groups.flat())], [groups])
  useEffect(() => {
    if (groupIds.length === 0) return
    let cancelled = false
    api.getVideosByIds(groupIds)
      .then(list => {
        if (!cancelled) setGroupVideos(Object.fromEntries(list.map(video => [video.id, video])))
      })
      .catch(() => { /* the section falls back to the scan hint */ })
    return () => { cancelled = true }
  }, [groupIds])

  const lowRated = useMemo(() => groups.filter(group => group.length >= 2 && group.every(id => {
    const video = groupVideos[id]
    return !!video && video.meta.rating > 0 && video.meta.rating <= LOW_RATING
  })), [groups, groupVideos])

  const recycle = async (video: VideoFile) => {
    const ok = await confirm(`Recycle "${video.name}"?\nIt moves to the recycle bin and can be restored from there.`)
    if (!ok) return
    setBusyId(video.id)
    try {
      const result = await deleteVideos([video.id])
      if (result.deleted.length === 0) {
        toast(result.kept[0]?.error ?? 'The file could not be recycled', 'error')
      } else {
        toast(`Recycled "${video.name}" — restorable from the recycle bin`, 'success')
      }
      await Promise.all([loadWatched(), refreshVideos()])
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Recycle failed', 'error')
    } finally {
      setBusyId(null)
    }
  }

  const rows = watched?.videos ?? []

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        <header>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-foreground">
            <Recycle className="h-4 w-4 text-muted-foreground" />
            Cleanup
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Review finished videos and low-rated duplicate groups before reclaiming disk space.
          </p>
        </header>

        <section aria-label="Watched videos still on disk" className="rounded-xl border border-border bg-card p-4">
          <div className="mb-3 flex items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">Watched, not deleted</h3>
            <span className="text-xs text-muted-foreground">
              {watched ? `${watched.total} video(s)` : 'loading…'} · largest first
            </span>
            <Button variant="ghost" size="sm" className="ml-auto" title="Reload" onClick={() => void loadWatched()}>
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>

          {rows.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {watched ? 'Nothing to clean up — no watched videos are still on disk.' : 'Loading…'}
            </p>
          ) : (
            <div className="space-y-2">
              {rows.map(video => (
                <div key={video.id} className="flex items-center gap-3 rounded-lg border border-border/60 p-2">
                  <Link to={`/video/${video.id}`} className="relative block h-14 w-24 shrink-0 overflow-hidden rounded bg-surface" tabIndex={-1}>
                    <Thumbnail videoId={video.id} coverVersion={video.meta.cover?.version} />
                  </Link>
                  <div className="min-w-0 flex-1">
                    <Link to={`/video/${video.id}`} className="block truncate text-sm font-medium text-foreground hover:text-primary">
                      {video.name}
                    </Link>
                    <p className="truncate text-xs text-muted-foreground" title={video.path}>{video.path}</p>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">{formatFileSize(video.size)}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busyId === video.id}
                    onClick={() => void recycle(video)}
                  >
                    <Recycle className="mr-1 h-3.5 w-3.5" /> Recycle
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section aria-label="Low-rated duplicate groups" className="rounded-xl border border-border bg-card p-4">
          <div className="mb-2 flex items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">Low-rated duplicates</h3>
            <span className="text-xs text-muted-foreground">
              every copy rated 1–{LOW_RATING}★
            </span>
          </div>
          <p className="text-sm text-muted-foreground">
            {duplicateScan === null
              ? 'Run a duplicate scan to see groups where every copy is rated low.'
              : `${lowRated.length} group(s) qualify. Duplicates keeps the best copy and merges metadata first.`}
          </p>
          <Button variant="outline" size="sm" className="mt-3" onClick={onOpenDuplicates}>
            <Equal className="mr-1 h-3.5 w-3.5" /> Review in Duplicates
          </Button>
        </section>
      </div>
      {dialog}
    </div>
  )
}
