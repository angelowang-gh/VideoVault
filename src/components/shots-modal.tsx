import { useEffect, useMemo, useRef, useState } from 'react'
import { deferWhileHidden } from '@/lib/use-poll'
import { useModalA11y } from '@/lib/use-modal-a11y'
import { createPortal } from 'react-dom'
import { api, ApiError, isLocalClient } from '@/lib/api'
import { useApp } from '@/lib/store'
import { cn, formatDuration } from '@/lib/utils'
import type { VideoFile, VideoShot, FaceCatalogEntry } from '@/lib/types'
import { X, RefreshCw, Check, ChevronLeft, ChevronRight, Trash2, UserMinus } from 'lucide-react'
import { PersonNameSuggestionsDialog } from './person-name-suggestions'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'

interface ShotsModalProps {
  video: VideoFile
  onClose: () => void
}

export function ShotsModal({ video, onClose }: ShotsModalProps) {
  const { refreshFaces, setVideoCover, deleteVideos, faceClusters } = useApp()
  const { confirm, dialog } = useConfirm()
  const [shots, setShots] = useState<VideoShot[] | null>(null)
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)
  const [showNameSuggestions, setShowNameSuggestions] = useState(false)
  const [savingCoverIndex, setSavingCoverIndex] = useState<number | null>(null)
  const [coverError, setCoverError] = useState<string | null>(null)
  const [coverSaved, setCoverSaved] = useState(false)
  const coverSavingRef = useRef(false)
  const previewRef = useRef<HTMLDialogElement>(null)
  const selectedShot = selectedIndex === null ? null : shots?.[selectedIndex]
  const shotCount = shots?.length ?? 0
  const [version, setVersion] = useState(0)
  const [mode, setMode] = useState<'scene' | 'random'>('random')
  const [error, setError] = useState<string | null>(null)
  const [regenerating, setRegenerating] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // Faces are detected by the server pipeline; this modal reviews and fixes
  // its output per video: move a face to another person, mark it as a false
  // positive, or re-run the analysis.
  const [videoFaces, setVideoFaces] = useState<FaceCatalogEntry[] | null>(null)
  const [busyFaceId, setBusyFaceId] = useState<string | null>(null)
  const [reanalyzing, setReanalyzing] = useState(false)
  // The library has thousands of persons; recommending the nine that appear in
  // the most videos keeps the per-face dropdown usable (rarer targets are still
  // reachable from the people page).
  const frequentClusters = useMemo(
    () => [...faceClusters].sort((a, b) => b.videoIds.length - a.videoIds.length).slice(0, 9),
    [faceClusters]
  )

  useEffect(() => {
    let cancelled = false
    setShots(null)
    setSelectedIndex(null)
    setError(null)
    api.getVideoShots(video.id)
      .then(data => { if (!cancelled) { setShots(data.shots); setVersion(data.version); setMode(data.mode ?? 'random') } })
      .catch(err => {
        if (cancelled) return
        // Screenshots are generated on the host machine only, so a LAN device
        // can never rebuild a missing or old-format cache. Say where to do it
        // instead of offering a "Try again" that is guaranteed to fail.
        if (err instanceof ApiError && err.code === 'shots-host-generation' && !isLocalClient) {
          setError('Screenshots have not been generated on the host machine yet — open this video there to create them.')
          return
        }
        setError((err as Error).message)
      })
    return () => { cancelled = true }
  }, [video.id])

  // Every caller — the open effect, the re-analysis poll, a finished face
  // operation — refreshes through here, and the calls can overlap: a slow
  // answer that arrives after a newer request must not put the older list
  // back over it. The last request wins.
  const facesRequestRef = useRef(0)
  const loadFaces = () => {
    const generation = ++facesRequestRef.current
    api.getVideoFaces(video.id)
      .then(data => { if (generation === facesRequestRef.current) setVideoFaces(data.faces) })
      .catch(() => { if (generation === facesRequestRef.current) setVideoFaces([]) })
  }

  useEffect(() => {
    loadFaces()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video.id])

  // Re-analysis runs server-side; poll until the queue is done with this
  // video, then refresh the face list.
  useEffect(() => {
    if (!reanalyzing) return
    let cancelled = false
    const poll = async () => {
      for (let i = 0; i < 200 && !cancelled; i++) {
        await deferWhileHidden(2500)
        if (cancelled) return
        try {
          const status = await api.getFaceEngineStatus()
          if (status.running && status.currentVideoId === video.id) continue
          if (status.running) continue // this video is queued behind another
        } catch {
          continue
        }
        if (!cancelled) {
          loadFaces()
          setReanalyzing(false)
        }
        return
      }
      if (!cancelled) setReanalyzing(false)
    }
    void poll()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reanalyzing, video.id])

  useEffect(() => {
    const dialog = previewRef.current
    if (selectedIndex !== null) {
      if (!dialog?.open) dialog?.showModal()
    } else {
      dialog?.close()
    }
  }, [selectedIndex])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (showNameSuggestions || confirmingDelete) return
      if (e.key === 'Escape') {
        e.preventDefault()
        if (selectedIndex !== null) setSelectedIndex(null)
        else onClose()
      } else if (selectedIndex !== null && shotCount > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()
        const step = e.key === 'ArrowLeft' ? -1 : 1
        setSelectedIndex(index => index === null ? null : (index + step + shotCount) % shotCount)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, selectedIndex, shotCount, showNameSuggestions, confirmingDelete])

  const isCover = (shot: VideoShot) => video.meta.cover?.shotVersion === version && video.meta.cover.shotIndex === shot.index

  const handleSetCover = async (shot: VideoShot) => {
    if (coverSavingRef.current || regenerating || isCover(shot)) return
    coverSavingRef.current = true
    setSavingCoverIndex(shot.index)
    setCoverError(null)
    setCoverSaved(false)
    try {
      await setVideoCover(video.id, shot.index, version)
      setCoverSaved(true)
    } catch (err) {
      setCoverError(`Failed to save cover: ${(err as Error).message}`)
    } finally {
      coverSavingRef.current = false
      setSavingCoverIndex(null)
    }
  }

  // The two destructive-ish actions are mutually exclusive: a delete takes the
  // file out from under a regeneration (and scrubs the shot cache the new run
  // would repopulate), so a running delete blocks regenerate the same way a
  // running regeneration blocks delete.
  const handleRegenerate = async () => {
    if (regenerating || coverSavingRef.current || deleting) return
    setRegenerating(true)
    setSelectedIndex(null)
    setCoverError(null)
    setCoverSaved(false)
    try {
      const data = await api.regenerateVideoShots(video.id)
      setShots(data.shots)
      setVersion(data.version)
      setMode(data.mode ?? 'random')
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setRegenerating(false)
    }
  }

  const handleReanalyze = async () => {
    if (reanalyzing) return
    setReanalyzing(true)
    try {
      await api.reanalyzeFaces([video.id])
    } catch (err) {
      setReanalyzing(false)
      toast(`Could not queue re-analysis: ${(err as Error).message}`, 'error')
    }
  }

  const handleMoveFace = async (face: FaceCatalogEntry, clusterId: string) => {
    if (busyFaceId) return
    setBusyFaceId(face.id)
    try {
      const result = await api.moveFaces([face.id], { clusterId })
      await refreshFaces()
      loadFaces()
      toast(`Face moved to "${result.name}"`, 'success')
    } catch (err) {
      toast(`Could not move the face: ${(err as Error).message}`, 'error')
    } finally {
      setBusyFaceId(null)
    }
  }

  const handleNewPersonForFace = async (face: FaceCatalogEntry) => {
    if (busyFaceId) return
    setBusyFaceId(face.id)
    try {
      const result = await api.moveFaces([face.id], {})
      await refreshFaces()
      loadFaces()
      toast(`Face moved to the new person "${result.name}"`, 'success')
    } catch (err) {
      toast(`Could not create a person: ${(err as Error).message}`, 'error')
    } finally {
      setBusyFaceId(null)
    }
  }

  // Removing marks the face as a false positive: the server remembers its
  // descriptor and drops the same wrong detection on every re-analysis.
  const handleRemoveFace = async (face: FaceCatalogEntry) => {
    if (busyFaceId) return
    let ok = false
    try {
      ok = await confirm(`Remove this face and mark it as a false positive?\n"${face.clusterName || 'Unnamed person'}" loses this face and re-analysis will not re-add it.`)
    } catch { /* dialog dismissed */ }
    if (!ok) return
    setBusyFaceId(face.id)
    try {
      const impact = await api.getFaceDeleteImpact(face.id, true)
      await api.deleteFace(face.id, true, impact.previewToken)
      await refreshFaces()
      loadFaces()
      toast('Face removed and marked as false positive', 'success')
    } catch (err) {
      toast(`Could not remove the face: ${(err as Error).message}`, 'error')
    } finally {
      setBusyFaceId(null)
    }
  }

  // Delete the video file itself (to the recycle bin) from this modal. On
  // success the store drops the video and the grid unmounts this modal.
  const handleDelete = async () => {
    if (deleting) return
    setConfirmingDelete(true)
    let ok: boolean
    try {
      ok = await confirm(
        `Delete this video file?\nIt moves to the recycle bin:\n${video.path}\nIts thumbnails, screenshots and face data are cleaned up too.`
      )
    } finally {
      setConfirmingDelete(false)
    }
    if (!ok) return
    setDeleting(true)
    setDeleteError(null)
    try {
      const { deleted, kept } = await deleteVideos([video.id])
      if (deleted.length === 0) {
        setDeleteError(kept[0]?.error
          ? `The file could not be deleted: ${kept[0].error}`
          : 'The file could not be deleted (locked or already gone) — try again later')
        setDeleting(false)
        return
      }
      onClose()
    } catch (err) {
      setDeleteError(`Delete failed: ${(err as Error).message}`)
      setDeleting(false)
    }
  }

  // Portal to the body: video cards live inside the virtualized grid's
  // transformed rows, which would otherwise become the containing block for
  // this fixed overlay — shrinking it to the row and trapping it under the
  // card's overflow-hidden clip.
  const shellRef = useModalA11y<HTMLDivElement>(onClose)
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm p-2 sm:p-4 animate-fade-in" onClick={onClose}>
      <div
        ref={shellRef}
        role="dialog"
        aria-modal="true"
        aria-label="Video shots"
        tabIndex={-1}
        className="flex max-h-[92dvh] w-full max-w-[1440px] flex-col rounded-xl border border-border bg-card shadow-card-hover animate-scale-in outline-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">
              {mode === 'scene' ? 'Scene Chapter Shots' : 'Random Shots'}{shots && ` (${shots.length})`}
              {mode === 'scene' && (
                <span className="ml-2 rounded bg-primary/15 px-1.5 py-0.5 align-middle text-[10px] font-medium text-primary">scene detection</span>
              )}
            </h3>
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={video.name}>{video.name}</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            <button
              type="button"
              onClick={() => setShowNameSuggestions(true)}
              className="rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover hover:text-primary"
            >
              Name suggestions
              <span className="sr-only"> (text clues only)</span>
            </button>
            {isLocalClient && (
              <button
                onClick={handleRegenerate}
                disabled={regenerating || savingCoverIndex !== null || deleting || (!shots && !error)}
                className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth disabled:pointer-events-none disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', regenerating && 'animate-spin')} />
                Regenerate
              </button>
            )}
            {isLocalClient && (
              <button
                type="button"
                onClick={() => void handleDelete()}
                disabled={deleting || regenerating || savingCoverIndex !== null}
                aria-label="Delete this video file"
                title="Move this video file to the recycle bin"
                className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-red-500 transition-smooth hover:bg-red-500/10 hover:text-red-600 disabled:pointer-events-none disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            )}
            <button
              onClick={onClose}
              aria-label="Close shots"
              className="rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin p-4">
          <p className="mb-3 text-xs text-muted-foreground">Choose any screenshot as the video cover. Regenerating screenshots will not change your saved cover.</p>
          {coverError && <p role="alert" className="mb-3 text-xs text-destructive">{coverError}</p>}
          {deleteError && <p role="alert" className="mb-3 text-xs text-destructive">{deleteError}</p>}
          {coverSaved && <p role="status" className="mb-3 text-xs text-primary">Cover updated</p>}
          {error ? (
            <div className="flex flex-col items-center gap-3 py-10">
              <p className="text-sm text-muted-foreground">{error}</p>
              {isLocalClient && (
                <button onClick={handleRegenerate} className="text-xs text-primary hover:underline underline-offset-2">
                  Try again
                </button>
              )}
            </div>
          ) : !shots ? (
            <div className="flex flex-col items-center justify-center gap-3 py-10">
              <div className="h-6 w-6 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              <p className="text-xs text-muted-foreground">Generating 36 screenshots…</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {shots.map((shot, index) => (
                <div key={shot.url} className={cn('overflow-hidden rounded-lg border bg-surface', isCover(shot) ? 'border-primary' : 'border-border')}>
                  <button
                    type="button"
                    onClick={() => setSelectedIndex(index)}
                    aria-label={`Zoom shot ${index + 1}, ${formatDuration(shot.time)}`}
                    className="relative block w-full cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
                  >
                    <img
                      src={`${shot.url}?v=${version}`}
                      alt={`Screenshot at ${formatDuration(shot.time)}`}
                      loading="lazy"
                      className="aspect-video w-full object-contain"
                    />
                    <span className="absolute bottom-2 right-2 rounded bg-background/80 px-1.5 py-0.5 text-xs font-medium text-foreground backdrop-blur-sm">
                      {formatDuration(shot.time)}
                    </span>
                  </button>
                  {isLocalClient && (
                    <button
                      type="button"
                      disabled={regenerating || savingCoverIndex !== null || isCover(shot)}
                      onClick={() => handleSetCover(shot)}
                      aria-label={isCover(shot) ? `Shot ${index + 1} is the current cover` : `Set shot ${index + 1} as cover`}
                      className="flex w-full items-center justify-center gap-1 border-t border-border px-2 py-2 text-xs text-primary transition-smooth hover:bg-surface-hover disabled:cursor-default disabled:opacity-60"
                    >
                      {isCover(shot) && <Check className="h-3.5 w-3.5" />}
                      {savingCoverIndex === shot.index ? 'Saving…' : isCover(shot) ? 'Current cover' : 'Set as cover'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Faces the server pipeline found in this video — review and fix */}
        <div className="shrink-0 border-t border-border px-4 py-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              Faces in this video{videoFaces ? ` (${videoFaces.length})` : ''}
            </p>
            {isLocalClient && (
              <button
                type="button"
                onClick={() => void handleReanalyze()}
                disabled={reanalyzing}
                className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-primary disabled:pointer-events-none disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3 w-3', reanalyzing && 'animate-spin')} />
                {reanalyzing ? 'Re-analyzing…' : 'Re-analyze faces'}
              </button>
            )}
          </div>
          {videoFaces === null ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="h-3.5 w-3.5 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              Loading detected faces…
            </p>
          ) : videoFaces.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {reanalyzing ? 'Re-analysis is queued — faces appear when it finishes.' : 'No faces detected in this video yet.'}
            </p>
          ) : (
            <div className="flex flex-wrap items-start gap-3">
              {videoFaces.map(face => (
                <div key={face.id} className="flex w-24 flex-col items-center gap-1 rounded-lg border border-border bg-background/50 p-2">
                  <img
                    src={face.thumbUrl}
                    alt={`Face from ${face.videoName ?? 'video'}`}
                    className="h-12 w-12 rounded-full border border-border object-cover"
                  />
                  <span className="w-full truncate text-center text-[10px] text-muted-foreground" title={face.clusterName}>
                    {face.clusterName || 'Unnamed'}
                  </span>
                  <select
                    aria-label={`Move this face to another person (currently ${face.clusterName || 'unnamed'})`}
                    value=""
                    disabled={busyFaceId !== null}
                    onChange={e => {
                      const target = e.target.value
                      if (!target) return
                      if (target === '__new__') void handleNewPersonForFace(face)
                      else void handleMoveFace(face, target)
                    }}
                    className="h-6 w-full rounded border border-border bg-surface px-1 text-[10px] text-foreground disabled:opacity-50"
                  >
                    <option value="">Move to…</option>
                    <option value="__new__">New person</option>
                    {frequentClusters.filter(c => c.id !== face.clusterId).map(cluster => (
                      <option key={cluster.id} value={cluster.id}>{cluster.name}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={busyFaceId !== null}
                    onClick={() => void handleRemoveFace(face)}
                    title="Remove this face and mark it as a false positive (re-analysis will not re-add it)"
                    className="flex items-center gap-1 text-[10px] text-red-500 transition-smooth hover:text-red-600 disabled:pointer-events-none disabled:opacity-50"
                  >
                    <UserMinus className="h-3 w-3" />
                    False positive
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <dialog
        ref={previewRef}
        aria-label="Shot preview"
        onCancel={e => { e.preventDefault(); setSelectedIndex(null) }}
        onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) setSelectedIndex(null) }}
        className="fixed inset-0 m-auto h-[100dvh] max-h-none w-screen max-w-none border-0 bg-black/95 p-0 text-white backdrop:bg-black/80"
      >
        {/* The viewer closes through the dialog backdrop, the X button or Esc;
            the content wrapper below carries no click handler. */}
        {selectedShot && selectedIndex !== null && (
          <div className="flex h-full flex-col">
            <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm" title={video.name}>{video.name}</p>
                <p className="mt-1 text-xs text-white/70" aria-live="polite">
                  {selectedIndex + 1} / {shotCount} · {formatDuration(selectedShot.time)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={regenerating || savingCoverIndex !== null || isCover(selectedShot)}
                  onClick={() => handleSetCover(selectedShot)}
                  className="flex items-center gap-1 rounded-md bg-white/15 px-3 py-2 text-xs transition-colors hover:bg-white/25 disabled:cursor-default disabled:opacity-60"
                >
                  {isCover(selectedShot) && <Check className="h-3.5 w-3.5" />}
                  {savingCoverIndex === selectedShot.index ? 'Saving…' : isCover(selectedShot) ? 'Current cover' : 'Set as cover'}
                </button>
                <button
                  type="button"
                  autoFocus
                  aria-label="Close preview"
                  onClick={() => setSelectedIndex(null)}
                  className="shrink-0 rounded-full p-3 transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <X className="h-6 w-6" />
                </button>
              </div>
            </div>
            {coverError && <p role="alert" className="shrink-0 px-4 pb-2 text-xs text-red-300">{coverError}</p>}
            {coverSaved && <p role="status" className="shrink-0 px-4 pb-2 text-xs text-green-300">Cover updated</p>}
            <div className="relative flex min-h-0 flex-1 items-center justify-center px-12 sm:px-20">
              <button
                type="button"
                aria-label="Previous shot"
                title="Previous (←)"
                disabled={shotCount < 2}
                onClick={() => setSelectedIndex(index => index === null ? null : (index - 1 + shotCount) % shotCount)}
                className="absolute left-1 z-10 rounded-full bg-white/10 p-2 transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-30 sm:left-4 sm:p-3"
              >
                <ChevronLeft className="h-6 w-6 sm:h-8 sm:w-8" />
              </button>
              <img
                src={`${selectedShot.url}?v=${version}`}
                alt={`Screenshot at ${formatDuration(selectedShot.time)}`}
                draggable={false}
                className="h-full w-full object-contain"
              />
              <button
                type="button"
                aria-label="Next shot"
                title="Next (→)"
                disabled={shotCount < 2}
                onClick={() => setSelectedIndex(index => index === null ? null : (index + 1) % shotCount)}
                className="absolute right-1 z-10 rounded-full bg-white/10 p-2 transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-30 sm:right-4 sm:p-3"
              >
                <ChevronRight className="h-6 w-6 sm:h-8 sm:w-8" />
              </button>
            </div>
            <p className="shrink-0 py-3 text-center text-xs text-white/60">← → switch shots · Esc closes</p>
          </div>
        )}
      </dialog>
      {showNameSuggestions && <PersonNameSuggestionsDialog key={video.id} video={video} onClose={() => setShowNameSuggestions(false)} />}
      {/* The confirm overlay must not bubble its clicks to the modal backdrop,
          which closes this modal and would orphan the pending confirm. */}
      <span onClick={e => e.stopPropagation()}>{dialog}</span>
    </div>,
    document.body,
  )
}
