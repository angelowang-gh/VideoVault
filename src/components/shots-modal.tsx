import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '@/lib/api'
import { useApp } from '@/lib/store'
import { loadFaceModels, detectFacesInCanvas, dedupeFaces, type DetectedFace } from '@/lib/face-detect'
import { cn, formatDuration } from '@/lib/utils'
import type { VideoFile, VideoShot, FaceRecommendation } from '@/lib/types'
import { X, RefreshCw, Check, UserPlus, ChevronLeft, ChevronRight, Trash2 } from 'lucide-react'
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
  const [detectedFaces, setDetectedFaces] = useState<DetectedFace[] | null>(null)
  // Faces are assigned one at a time: recommendations from a whole frame can
  // be driven by a different face than the one that gets bound, so the user
  // picks the face first, then its person.
  const [selectedFaceIndex, setSelectedFaceIndex] = useState(0)
  const [assignedIndices, setAssignedIndices] = useState<Set<number>>(new Set())
  const [recommendations, setRecommendations] = useState<FaceRecommendation[] | null>(null)
  const [assigning, setAssigning] = useState(false)
  const [assignedName, setAssignedName] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setShots(null)
    setSelectedIndex(null)
    setError(null)
    setDetectedFaces(null)
    setAssignedIndices(new Set())
    setSelectedFaceIndex(0)
    setRecommendations(null)
    setAssignedName(null)
    api.getVideoShots(video.id)
      .then(data => { if (!cancelled) { setShots(data.shots); setVersion(data.version); setMode(data.mode ?? 'random') } })
      .catch(err => { if (!cancelled) setError((err as Error).message) })
    return () => { cancelled = true }
  }, [video.id])

  // Detect actor faces across the shots once they are loaded; the matched
  // person suggestions follow per selected face in the effect below.
  useEffect(() => {
    if (!shots) return
    let cancelled = false
    ;(async () => {
      const ok = await loadFaceModels()
      if (!ok || cancelled) {
        if (!cancelled) setDetectedFaces([])
        return
      }
      const all: DetectedFace[] = []
      // Every other shot keeps per-person recall at half the detection cost;
      // descriptors from one clean frame are enough to match a person.
      for (let i = 0; i < shots.length; i += 2) {
        const shot = shots[i]
        try {
          const img = new Image()
          img.src = `${shot.url}?v=${version}`
          await img.decode()
          if (cancelled) return
          const canvas = document.createElement('canvas')
          canvas.width = Math.min(800, img.naturalWidth)
          canvas.height = Math.round(img.naturalHeight * canvas.width / img.naturalWidth)
          const ctx = canvas.getContext('2d')
          if (!ctx) continue
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
          all.push(...await detectFacesInCanvas(canvas))
        } catch {
          // Skip undecodable frames
        }
      }
      const unique = dedupeFaces(all)
      if (cancelled) return
      setDetectedFaces(unique)
      setAssignedIndices(new Set())
      setSelectedFaceIndex(0)
    })()
    return () => { cancelled = true }
  }, [shots, version])

  // Recommendations are per face: matching a whole multi-person frame at once
  // answers "which cluster is anywhere in here", not "who is this face".
  useEffect(() => {
    const face = detectedFaces?.[selectedFaceIndex]
    if (!face || assignedIndices.has(selectedFaceIndex)) {
      setRecommendations(null)
      return
    }
    let cancelled = false
    setRecommendations(null)
    api.matchFaces([face.descriptor])
      .then(result => { if (!cancelled) setRecommendations(result.recommendations) })
      .catch(() => { if (!cancelled) setRecommendations([]) })
    return () => { cancelled = true }
  }, [detectedFaces, selectedFaceIndex, assignedIndices])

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

  const handleRegenerate = async () => {
    if (regenerating || coverSavingRef.current) return
    setRegenerating(true)
    setSelectedIndex(null)
    setCoverError(null)
    setCoverSaved(false)
    setDetectedFaces(null)
    setAssignedIndices(new Set())
    setSelectedFaceIndex(0)
    setRecommendations(null)
    setAssignedName(null)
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

  const handleAssign = async (clusterId: string | null) => {
    if (!detectedFaces || assigning || assignedName) return
    const face = detectedFaces[selectedFaceIndex]
    if (!face || assignedIndices.has(selectedFaceIndex)) return
    setAssigning(true)
    try {
      const result = await api.assignFaces(video.id, clusterId, [face])
      await refreshFaces()
      const nextAssigned = new Set(assignedIndices)
      nextAssigned.add(selectedFaceIndex)
      setAssignedIndices(nextAssigned)
      const name = result.name ?? 'New person'
      const remaining = detectedFaces.length - nextAssigned.size
      if (remaining === 0) {
        setAssignedName(name)
      } else {
        toast(`Face added to "${name}" — ${remaining} left in this video`, 'success')
        setSelectedFaceIndex(detectedFaces.findIndex((_, index) => !nextAssigned.has(index)))
      }
    } catch {
      // Keep the choices visible so the user can retry
    } finally {
      setAssigning(false)
    }
  }

  // Delete the video file itself (to the recycle bin) from this modal. On
  // success the store drops the video and the grid unmounts this modal.
  const handleDelete = async () => {
    if (deleting) return
    setConfirmingDelete(true)
    let ok = false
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
      const deleted = await deleteVideos([video.id])
      if (deleted.length === 0) {
        setDeleteError('The file could not be deleted (locked or already gone) — try again later')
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
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm p-2 sm:p-4 animate-fade-in" onClick={onClose}>
      <div
        className="flex max-h-[92dvh] w-full max-w-[1440px] flex-col rounded-xl border border-border bg-card shadow-card-hover animate-scale-in"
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
            <button
              onClick={handleRegenerate}
              disabled={regenerating || savingCoverIndex !== null || (!shots && !error)}
              className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth disabled:pointer-events-none disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', regenerating && 'animate-spin')} />
              Regenerate
            </button>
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
              <button onClick={handleRegenerate} className="text-xs text-primary hover:underline underline-offset-2">
                Try again
              </button>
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
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Actor recommendations from face detection on the shots */}
        <div className="shrink-0 border-t border-border px-4 py-3">
          {detectedFaces === null ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="h-3.5 w-3.5 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              Detecting actor faces…
            </p>
          ) : detectedFaces.length === 0 ? (
            <p className="text-xs text-muted-foreground">No faces detected</p>
          ) : assignedName ? (
            <p className="flex items-center gap-1.5 text-xs font-medium text-primary">
              <Check className="h-3.5 w-3.5" />
              Added to the "{assignedName}" album
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {detectedFaces.length > 1 && (
                <div className="flex w-full flex-wrap items-center gap-1.5">
                  {detectedFaces.map((face, index) => {
                    const assigned = assignedIndices.has(index)
                    const isSelected = index === selectedFaceIndex
                    return (
                      <button
                        key={index}
                        type="button"
                        disabled={assigned || assigning}
                        onClick={() => setSelectedFaceIndex(index)}
                        title={assigned ? 'Already assigned' : `Assign face ${index + 1} of ${detectedFaces.length}`}
                        className={cn(
                          'relative h-9 w-9 shrink-0 overflow-hidden rounded-full border-2 transition-smooth',
                          assigned ? 'border-primary/40 opacity-40' : isSelected ? 'border-primary' : 'border-transparent opacity-70 hover:opacity-100',
                        )}
                      >
                        <img src={face.thumbDataUrl} alt={`Detected face ${index + 1}`} className="h-full w-full object-cover" />
                        {assigned && <Check className="absolute inset-0 m-auto h-4 w-4 text-primary" />}
                      </button>
                    )
                  })}
                  <span className="text-[10px] text-muted-foreground">
                    Pick a face first — the choices below apply to the selected face only.
                  </span>
                </div>
              )}
              {recommendations !== null && recommendations.length === 0 && (
                <p className="text-xs text-muted-foreground">This face does not closely match an existing person; you can create a new one.</p>
              )}
              {recommendations?.map(rec => (
                <button
                  key={rec.clusterId}
                  disabled={assigning}
                  onClick={() => handleAssign(rec.clusterId)}
                  title={`Distance ${rec.distance} (smaller = closer)`}
                  className="flex items-center gap-2 rounded-full border border-border py-1 pl-1 pr-3 transition-smooth hover:border-primary disabled:pointer-events-none disabled:opacity-50"
                >
                  <img
                    src={rec.repFaceUrl}
                    alt={rec.name}
                    className="h-9 w-9 rounded-full border border-border object-cover"
                  />
                  <span className="text-xs text-foreground">{rec.name}</span>
                  <span className="text-[10px] text-muted-foreground">{rec.videoCount}</span>
                </button>
              ))}
              {recommendations !== null && (
                <button
                  disabled={assigning}
                  onClick={() => handleAssign(null)}
                  title="Create a new people album from the selected face"
                  className="flex items-center gap-1.5 rounded-full border border-dashed border-muted-foreground/40 py-1 pl-1 pr-3 text-xs text-muted-foreground transition-smooth hover:border-primary hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                >
                  <img
                    src={(detectedFaces[selectedFaceIndex] ?? detectedFaces[0]).thumbDataUrl}
                    alt="New person"
                    className="h-9 w-9 rounded-full border border-border object-cover"
                  />
                  <UserPlus className="h-3.5 w-3.5" />
                  New person
                </button>
              )}
              {recommendations !== null && faceClusters.length > 0 && (() => {
                const suggested = new Set(recommendations.map(rec => rec.clusterId))
                // Named people first (alphabetical), auto-generated "Person N"
                // placeholders last (numerical), so real names are easy to find.
                const isUnnamed = (name: string) => /^Person\s+\d+$/i.test(name)
                const others = faceClusters
                  .filter(cluster => !suggested.has(cluster.id))
                  .sort((a, b) => {
                    const ua = isUnnamed(a.name) ? 1 : 0
                    const ub = isUnnamed(b.name) ? 1 : 0
                    if (ua !== ub) return ua - ub
                    return a.name.localeCompare(b.name, undefined, { numeric: true })
                  })
                if (others.length === 0) return null
                return (
                  <select
                    aria-label="Assign the selected face to an existing person from the library"
                    title="Assign the selected face to any person already in the library"
                    disabled={assigning}
                    value=""
                    onChange={e => {
                      const clusterId = e.target.value
                      if (clusterId) void handleAssign(clusterId)
                    }}
                    className="h-9 max-w-52 rounded-full border border-dashed border-muted-foreground/40 bg-transparent px-3 text-xs text-muted-foreground transition-smooth hover:border-primary hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                  >
                    <option value="">Assign to existing person…</option>
                    {others.map(cluster => (
                      <option key={cluster.id} value={cluster.id}>
                        {cluster.name} ({cluster.videoIds.length})
                      </option>
                    ))}
                  </select>
                )
              })()}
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
        {selectedShot && selectedIndex !== null && (
          <div className="flex h-full flex-col" onClick={() => setSelectedIndex(null)}>
            <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-3" onClick={e => e.stopPropagation()}>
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
                onClick={e => { e.stopPropagation(); setSelectedIndex(index => index === null ? null : (index - 1 + shotCount) % shotCount) }}
                className="absolute left-1 z-10 rounded-full bg-white/10 p-2 transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-30 sm:left-4 sm:p-3"
              >
                <ChevronLeft className="h-6 w-6 sm:h-8 sm:w-8" />
              </button>
              <img
                src={`${selectedShot.url}?v=${version}`}
                alt={`Screenshot at ${formatDuration(selectedShot.time)}`}
                draggable={false}
                onClick={e => e.stopPropagation()}
                className="h-full w-full object-contain"
              />
              <button
                type="button"
                aria-label="Next shot"
                title="Next (→)"
                disabled={shotCount < 2}
                onClick={e => { e.stopPropagation(); setSelectedIndex(index => index === null ? null : (index + 1) % shotCount) }}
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
