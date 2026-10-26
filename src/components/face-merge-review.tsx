import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '@/lib/api'
import type { FaceMergeImpact, FaceMergePreview, FaceMergeSnapshotPerson } from '@/lib/types'
import { Button } from './ui/button'

export const FACE_MERGE_UNDO_HELP = 'Merge history survives app restarts. Undo is available only while the affected people, face records and changed person labels remain unchanged, including changes from background analysis. Merge and undo do not delete videos or face images or trigger re-analysis.'

function PersonSnapshot({ person, label }: { person: FaceMergeSnapshotPerson; label: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border p-3">
      <p className="mb-2 text-xs text-muted-foreground">{label}</p>
      {person.faceUrl && <img src={person.faceUrl} alt={`${person.name} reference face`} className="h-16 w-16 rounded-full border border-border object-cover" />}
      <p className="mt-2 break-words text-sm font-medium">{person.name}</p>
      <p className="mt-1 text-xs">{person.faceCount} historical faces · {person.videoCount} historical videos</p>
      <p className="mt-1 text-xs text-muted-foreground">Loaded: {person.loadedFaceCount} faces · {person.loadedVideoCount} videos</p>
      <p className="mt-1 text-xs text-muted-foreground">Unloaded: {person.faceCount - person.loadedFaceCount} faces · {person.videoCount - person.loadedVideoCount} videos</p>
    </div>
  )
}

// Never aggregate repeated targets: every target snapshot predates the batch.
export function FaceMergeImpactList({ merges }: { merges: FaceMergeImpact[] }) {
  return (
    <div className="space-y-3">
      {merges.length > 1 && <p className="text-xs text-muted-foreground">Each target is shown before the entire batch. Pair counts are not final target totals; repeated targets must not be added together.</p>}
      {merges.map((merge, index) => (
        <div key={`${merge.source.id}:${merge.target.id}:${index}`} className="rounded-lg border border-border p-3">
          <p className="mb-2 break-words text-sm font-medium">{merge.source.name} → {merge.target.name}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <PersonSnapshot person={merge.source} label="Source — moves into target" />
            <PersonSnapshot person={merge.target} label="Target — album kept" />
          </div>
          <p className="mt-2 break-words text-sm">Surviving name: <strong>{merge.target.name}</strong></p>
          <p className="mt-1 text-xs text-muted-foreground">{merges.length > 1 ? 'This source + target before batch (not a final batch total)' : 'Combined album'}: {merge.combinedFaceCount} historical faces · {merge.combinedVideoCount} historical videos</p>
        </div>
      ))}
    </div>
  )
}

type ReviewRequest = {
  load: () => Promise<FaceMergePreview>
  apply: (token: string) => Promise<unknown>
  resolve: (value: unknown | null) => void
  reject: (error: unknown) => void
  phase: 'loading' | 'idle' | 'applying'
  opener: HTMLElement | null
}
type ReviewState = { request: ReviewRequest; preview: FaceMergePreview; busy: boolean; error: string }

export function useFaceMergeReview() {
  const active = useRef<ReviewRequest | null>(null)
  const mounted = useRef(true)
  const [state, setState] = useState<ReviewState | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // A committed merge may unmount its source card before its promise settles.
      if (active.current && active.current.phase !== 'applying') {
        active.current.resolve(null)
        active.current = null
      }
    }
  }, [])

  const finish = useCallback((request: ReviewRequest, value: unknown | null) => {
    if (active.current !== request) return
    active.current = null
    if (mounted.current) setState(null)
    request.resolve(value)
  }, [])

  const applyPreview = useCallback(async (request: ReviewRequest, preview: FaceMergePreview) => {
    request.phase = 'applying'
    if (mounted.current) setState(previous => previous ? { ...previous, busy: true } : null)
    try {
      const value = await request.apply(preview.token)
      finish(request, value)
    } catch (error) {
      request.phase = 'idle'
      if (mounted.current) {
        setState({ request, preview, busy: false, error: `Apply failed: ${error instanceof Error ? error.message : String(error)}` })
      } else {
        active.current = null
        request.reject(error)
      }
    }
  }, [finish])

  const review = useCallback(<T,>(loadPreview: () => Promise<FaceMergePreview>, apply: (token: string) => Promise<T>): Promise<T | null> => {
    // Synchronous guard covers double-clicks before React disables buttons.
    if (!mounted.current || active.current) return Promise.resolve(null)
    return new Promise<T | null>((resolve, reject) => {
      const request: ReviewRequest = {
        load: loadPreview, apply, resolve: value => resolve(value as T | null), reject,
        phase: 'loading', opener: document.activeElement as HTMLElement | null,
      }
      active.current = request
      void (async () => {
        let preview: FaceMergePreview
        try {
          preview = await loadPreview()
        } catch (error) {
          if (active.current !== request) return
          active.current = null
          reject(error)
          return
        }
        if (active.current !== request) return
        if (preview.merges.length === 0) {
          // Rename-only: the original Apply click is sufficient consent.
          await applyPreview(request, preview)
        } else {
          request.phase = 'idle'
          setState({ request, preview, busy: false, error: '' })
        }
      })()
    })
  }, [applyPreview])

  const cancel = () => {
    if (state && state.request.phase === 'idle') finish(state.request, null)
  }
  const reload = async () => {
    if (!state || state.request.phase !== 'idle') return
    const { request } = state
    request.phase = 'loading'
    setState({ ...state, busy: true })
    try {
      const preview = await request.load()
      if (active.current !== request) return
      request.phase = 'idle'
      // Even a now-rename-only preview needs another explicit Apply click.
      setState({ request, preview, busy: false, error: '' })
    } catch (error) {
      if (active.current !== request) return
      request.phase = 'idle'
      setState({ ...state, busy: false, error: `Preview reload failed: ${error instanceof Error ? error.message : String(error)}` })
    }
  }
  const confirm = () => {
    if (!state || state.error || state.request.phase !== 'idle') return
    void applyPreview(state.request, state.preview)
  }

  return {
    review,
    dialog: state ? <FaceMergeReviewDialog state={state} onCancel={cancel} onReload={() => void reload()} onConfirm={confirm} /> : null,
  }
}

export function useReviewedFaceMerge(commit: (sourceId: string, targetId: string, token: string) => Promise<void>) {
  const { review, dialog } = useFaceMergeReview()
  const mergeFaceClusters = useCallback(async (sourceId: string, targetId: string) => {
    const result = await review(
      () => api.previewFaceMerge(sourceId, targetId),
      async token => { await commit(sourceId, targetId, token); return true },
    )
    return result === true
  }, [review, commit])
  return { review, dialog, mergeFaceClusters }
}

function FaceMergeReviewDialog({ state, onCancel, onReload, onConfirm }: {
  state: ReviewState
  onCancel: () => void
  onReload: () => void
  onConfirm: () => void
}) {
  const titleId = useId()
  const descriptionId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const opener = state.request.opener
  useEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      dialog.close()
      if (opener?.isConnected) {
        opener.focus()
        // The calling target selector may still be disabled until it rerenders.
        requestAnimationFrame(() => {
          if (opener.isConnected && (document.activeElement === document.body || document.activeElement?.tagName === 'DIALOG')) opener.focus()
        })
      }
    }
  }, [opener])

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-busy={state.busy}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); onCancel() }}
      onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onCancel() }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={event => event.stopPropagation()}>
        <h2 id={titleId} className="text-base font-semibold">Review merge</h2>
        <p id={descriptionId} className="mt-2 text-sm text-muted-foreground">Server preview of all historical records, including unloaded folders. Verify the faces and surviving names before applying.</p>
        <div className="mt-4"><FaceMergeImpactList merges={state.preview.merges} /></div>
        {state.preview.merges.length === 0 && <p className="mt-3 text-sm">No albums will merge. This is a name-only update.</p>}
        <p className="mt-3 text-sm">{state.preview.personUpdates} person-label update(s) on loaded videos. Unloaded video labels stay unchanged.</p>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{FACE_MERGE_UNDO_HELP}</p>
        {state.error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{state.error} Reload the preview and review it again before applying; nothing is retried automatically.</p>}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} variant="outline" disabled={state.busy} onClick={onCancel}>Cancel</Button>
          <Button variant="outline" disabled={state.busy} onClick={onReload}>Reload preview</Button>
          <Button disabled={state.busy || !!state.error} onClick={onConfirm}>{state.busy ? 'Please wait…' : state.preview.merges.length ? 'Confirm merge' : 'Apply name'}</Button>
        </div>
      </div>
    </dialog>,
    document.body,
  )
}
