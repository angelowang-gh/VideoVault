import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError } from '../api'
import type { VideoFile, VideoDuplicatesResult } from '../types'

export interface DuplicatesEngineInput {
  /** The filtered view: the scan scope the visible checks are computed from. */
  filtered: VideoFile[]
  videos: VideoFile[]
  scanPaths: string[]
  /** Shared with the library slice: an in-flight refresh blocks duplicate requests. */
  refreshingLibrary: { current: boolean }
  libraryRevision: { current: number }
}

// The on-demand duplicate detector: previews visible videos, tracks the
// server-side run and exposes pause/resume. Owns all duplicate state so the
// provider stays library-shaped; the provider only reaches for `queue`,
// `setDuplicateResult` and `setControlError` inside refreshVideos.
export function useDuplicatesEngine({ filtered, videos, scanPaths, refreshingLibrary, libraryRevision }: DuplicatesEngineInput) {
  const duplicateSelection = useMemo(() => {
    const ids = filtered.map(video => video.id).sort()
    return { ids, key: ids.join('|'), allowed: new Set(ids) }
  }, [filtered])
  const duplicateSelectionRef = useRef(duplicateSelection)
  duplicateSelectionRef.current = duplicateSelection

  const duplicateRequestRevision = useRef(0)
  const duplicateControlPending = useRef(false)
  const duplicateControlController = useRef<AbortController | null>(null)
  const visibleDuplicateIds = useRef(new Map<string, number>())
  const previewedDuplicateIds = useRef({ key: duplicateSelection.key, ids: new Set<string>() })
  const duplicateQueue = useRef<{
    visibilityChanged: () => void
    refresh: () => void
    reset: () => void
    filterChanged: () => void
    checkAll: () => void
  } | null>(null)
  const [duplicateControlBusy, setDuplicateControlBusy] = useState(false)
  const [duplicatePrefixBusy, setDuplicatePrefixBusy] = useState(false)
  const [duplicateScopeBusy, setDuplicateScopeBusy] = useState(false)
  const [duplicateControlError, setDuplicateControlError] = useState<string | null>(null)
  const [duplicateQueueError, setDuplicateQueueError] = useState<string | null>(null)
  const [duplicateCheckAllBusy, setDuplicateCheckAllBusy] = useState(false)
  const [duplicateCheckAllError, setDuplicateCheckAllError] = useState<string | null>(null)
  // A check-all the user asked for that has not been sent yet. It lives
  // outside the queue effect on purpose: every library refresh resets the
  // queue and restarts the effect, and a request used to vanish with either —
  // the button was clicked, nothing ran, nothing said why. "Check all" covers
  // the whole library, so it is tied to no generation, filter or scope; it is
  // given up only with a reason (the check is paused, the library changed
  // under the request already sent) or when there is no folder left to check.
  const checkAllWanted = useRef(false)
  const [duplicateResult, setDuplicateResult] = useState<{
    paths: string[]
    data: VideoDuplicatesResult | null
    error: string | null
  } | null>(null)
  const duplicateScan = duplicateResult?.paths === scanPaths ? duplicateResult.data : null
  const duplicateError = duplicateResult?.paths === scanPaths ? duplicateResult.error : null
  const duplicatesByVideoId = useMemo(() => {
    const result: Record<string, VideoFile[]> = {}
    const byId = new Map(videos.map(video => [video.id, video]))
    for (const group of duplicateScan?.groups ?? []) {
      const members = group.map(id => byId.get(id)).filter((video): video is VideoFile => !!video)
      if (members.length > 1) for (const video of members) result[video.id] = members
    }
    return result
  }, [duplicateScan, videos])

  const getPreviewedDuplicateIds = useCallback(() => {
    const selection = duplicateSelectionRef.current
    if (previewedDuplicateIds.current.key !== selection.key) {
      previewedDuplicateIds.current = {
        key: selection.key,
        ids: new Set(Array.from(visibleDuplicateIds.current.keys()).filter(id => selection.allowed.has(id))),
      }
    }
    return previewedDuplicateIds.current.ids
  }, [])

  // Stable across store renders: multiple thumbnails may represent the same video.
  const registerVisibleDuplicateVideo = useCallback((videoId: string) => {
    const visible = visibleDuplicateIds.current
    visible.set(videoId, (visible.get(videoId) ?? 0) + 1)
    if (duplicateSelectionRef.current.allowed.has(videoId)) getPreviewedDuplicateIds().add(videoId)
    duplicateQueue.current?.visibilityChanged()
    let registered = true
    return () => {
      if (!registered) return
      registered = false
      const count = visible.get(videoId) ?? 0
      if (count > 1) visible.set(videoId, count - 1)
      else visible.delete(videoId)
      duplicateQueue.current?.visibilityChanged()
    }
  }, [getPreviewedDuplicateIds])

  const checkAllDuplicates = useCallback(() => duplicateQueue.current?.checkAll(), [])

  useEffect(() => () => duplicateControlController.current?.abort(), [])

  useEffect(() => {
    // No folder, nothing to check. This is the one place a waiting check-all
    // is given up without a message; the page's button says why it is disabled.
    if (!scanPaths.length) checkAllWanted.current = false
    setDuplicateCheckAllBusy(checkAllWanted.current)
    setDuplicateCheckAllError(null)
    setDuplicateQueueError(null)
    setDuplicateScopeBusy(!!scanPaths.length)
    if (!scanPaths.length) return
    const paths = scanPaths
    const submitted = new Set<string>()
    let snapshot: VideoDuplicatesResult | null = null
    let needsSnapshot = true
    let needsScope = true
    let disposed = false
    let failures = 0
    let retryAt = 0
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let submitTimer: ReturnType<typeof setTimeout> | undefined
    let getController: AbortController | null = null
    // Keep the lock until an aborted request settles as well.
    let post: { controller: AbortController; ids: string[] | null } | null = null

    // Retain preview intent while metadata polling, retries, or pauses delay submission.
    const pendingIds = () => Array.from(getPreviewedDuplicateIds())
      .filter(id => duplicateSelectionRef.current.allowed.has(id) && !submitted.has(id)).slice(0, 100)
    const blocked = () => disposed || refreshingLibrary.current || duplicateControlPending.current

    function scheduleSubmit() {
      if (blocked() || post || submitTimer !== undefined || needsSnapshot || !snapshot?.generation) return
      if (!needsScope && !checkAllWanted.current && (snapshot.scope === 'all' || !pendingIds().length)) return
      // Do not restart this timer on renders, polling, or additional registrations.
      submitTimer = setTimeout(() => {
        submitTimer = undefined
        void submit()
      }, Math.max(200, retryAt - Date.now()))
    }

    function refresh() {
      if (disposed) return
      needsSnapshot = true
      clearTimeout(pollTimer)
      getController?.abort()
      getController = null
      void poll()
    }

    async function poll() {
      if (disposed) return
      // The scan itself runs server-side; this only observes it. A hidden tab
      // re-arms instead of requesting, and catches up on the next tick after
      // it comes back to the foreground.
      if (typeof document !== 'undefined' && document.hidden) {
        pollTimer = setTimeout(() => void poll(), 5000)
        return
      }
      if (blocked()) {
        pollTimer = setTimeout(() => void poll(), 1000)
        return
      }
      const controller = new AbortController()
      getController = controller
      const revision = libraryRevision.current
      const requestRevision = duplicateRequestRevision.current
      const stale = () => disposed || controller.signal.aborted || revision !== libraryRevision.current || requestRevision !== duplicateRequestRevision.current
      let delay = 3000
      try {
        // Indexing and per-file re-validation are explicit POSTs (never GET
        // side effects), and every client that can use this page drives them:
        // with the refresh restricted to the host, a LAN client's submits all
        // 403'd and the page sat there doing nothing at all.
        const data = await api.refreshVideoDuplicates(controller.signal)
        if (stale()) return
        if (snapshot?.generation !== data.generation) {
          needsScope = true
          setDuplicateScopeBusy(true)
          submitted.clear()
          post?.controller.abort()
          // Only a request already sent is tied to the generation it named. One
          // still waiting goes out against the new library when its turn comes.
          if (post?.ids === null) {
            setDuplicateCheckAllBusy(false)
            setDuplicateCheckAllError('Library updated — click "Check all" again')
          }
        }
        snapshot = data
        needsSnapshot = false
        if (data.scope === 'visible') needsScope = true
        setDuplicateResult({ paths, data, error: null })
        delay = !data.generation || data.running ? 3000 : 30000
        scheduleSubmit()
      } catch (error) {
        if (stale()) return
        setDuplicateResult(previous => ({
          paths,
          data: previous?.paths === paths ? previous.data : null,
          error: (error as Error).message,
        }))
        delay = 30000
      } finally {
        if (!disposed && getController === controller) {
          getController = null
          pollTimer = setTimeout(() => void poll(), delay)
        }
      }
    }

    async function submit() {
      if (blocked() || post || needsSnapshot || !snapshot?.generation) return
      if (checkAllWanted.current && snapshot.paused) {
        checkAllWanted.current = false
        setDuplicateCheckAllBusy(false)
        setDuplicateCheckAllError('Check is paused — resume it before checking all')
      }
      const kind = needsScope ? 'scope' : checkAllWanted.current ? 'all' : 'visible'
      const checkingAll = kind === 'all'
      const selection = duplicateSelectionRef.current
      const ids = kind === 'scope' ? selection.ids : checkingAll ? null : pendingIds()
      if (kind === 'visible' && (snapshot.scope === 'all' || !ids?.length)) return
      if (checkingAll) checkAllWanted.current = false
      const generation = snapshot.generation
      const revision = libraryRevision.current
      const controller = new AbortController()
      const request = { controller, ids }
      post = request
      const requestRevision = ++duplicateRequestRevision.current
      getController?.abort()
      getController = null
      clearTimeout(pollTimer)
      const stale = () => disposed || controller.signal.aborted || revision !== libraryRevision.current
        || requestRevision !== duplicateRequestRevision.current || snapshot?.generation !== generation
        || selection.key !== duplicateSelectionRef.current.key
      try {
        const result = kind === 'scope'
          ? await api.setVideoDuplicatesScope({ generation, videoIds: selection.ids }, controller.signal)
          : await api.checkVideoDuplicates(ids === null ? { generation, all: true } : { generation, videoIds: ids }, controller.signal)
        if (stale()) return
        if (kind === 'visible' && result.generation !== generation) throw new ApiError('Library snapshot went stale', 409)
        if (kind === 'scope') {
          needsScope = false
          setDuplicateScopeBusy(false)
          const changedScope = result.generation !== generation
          if (changedScope) submitted.clear()
          snapshot = {
            ...snapshot, generation: result.generation, scope: 'filtered',
            ...(changedScope ? { groups: [], processed: 0, total: 0, failed: 0, deferred: 0, running: false } : {}),
          }
          setDuplicateResult({ paths, data: snapshot, error: null })
        } else if (checkingAll) {
          snapshot = { ...snapshot, generation: result.generation, scope: 'all' }
          setDuplicateCheckAllError(null)
        } else {
          ids!.forEach(id => submitted.add(id))
        }
        failures = 0
        retryAt = 0
        setDuplicateQueueError(null)
      } catch (error) {
        if (stale()) return
        failures += 1
        retryAt = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5))
        const conflict = error instanceof ApiError && error.status === 409
        if (conflict) {
          needsSnapshot = true
          submitted.clear()
        }
        if (checkingAll) {
          // Sent and refused by the network or the server: still what the user
          // asked for, so it goes again once the backoff runs out — the message
          // said "retrying" before anything did. A stale generation is the
          // exception it names: the library changed under the request, and the
          // user says again whether they still want it.
          if (!conflict) checkAllWanted.current = true
          setDuplicateCheckAllError(conflict
            ? 'Library updated — click "Check all" again'
            : `Check-all submit failed, retrying: ${(error as Error).message}`)
        } else {
          setDuplicateQueueError(conflict
            ? 'Library snapshot went stale — refreshing and retrying the current scope'
            : `${kind === 'scope' ? 'Scope update' : 'On-demand submit'} failed, retrying: ${(error as Error).message}`)
        }
      } finally {
        if (post === request) post = null
        if (!disposed && revision === libraryRevision.current) {
          if (checkingAll) setDuplicateCheckAllBusy(checkAllWanted.current)
          // Reconcile accepted-but-aborted POSTs without allowing older GETs to overwrite results.
          ++duplicateRequestRevision.current
          refresh()
        } else {
          // A failed library refresh can keep this effect alive with a new revision.
          scheduleSubmit()
        }
      }
    }

    const actions = {
      visibilityChanged() {
        if (!needsScope && !checkAllWanted.current && !pendingIds().length) {
          clearTimeout(submitTimer)
          submitTimer = undefined
        }
        scheduleSubmit()
      },
      refresh,
      filterChanged() {
        getPreviewedDuplicateIds()
        needsScope = true
        setDuplicateScopeBusy(true)
        submitted.clear()
        post?.controller.abort()
        clearTimeout(submitTimer)
        submitTimer = undefined
        // The scope starts over; a check-all waiting behind it does not —
        // it never depended on the filter that changed.
        setDuplicateCheckAllBusy(checkAllWanted.current)
        setDuplicateCheckAllError(null)
        ++duplicateRequestRevision.current
        refresh()
      },
      reset() {
        needsSnapshot = true
        needsScope = true
        setDuplicateScopeBusy(true)
        snapshot = null
        submitted.clear()
        failures = 0
        retryAt = 0
        post?.controller.abort()
        getController?.abort()
        getController = null
        clearTimeout(pollTimer)
        clearTimeout(submitTimer)
        submitTimer = undefined
        // Called by every library refresh, and by resume and a comparison-depth
        // change: none of them revokes a check the user asked for and that has
        // not run yet. It starts over with everything else.
        setDuplicateCheckAllBusy(checkAllWanted.current)
        setDuplicateCheckAllError(null)
        setDuplicateQueueError(null)
      },
      checkAll() {
        if (checkAllWanted.current || post?.ids === null) return
        // The library state may not be known yet and a refresh may be in
        // flight: neither is a reason to drop the click. The request waits for
        // the next snapshot and goes out against whatever the library is then.
        if (!needsSnapshot && snapshot?.paused) {
          setDuplicateCheckAllError('Check is paused — resume it before checking all')
          return
        }
        checkAllWanted.current = true
        setDuplicateCheckAllBusy(true)
        setDuplicateCheckAllError(null)
        scheduleSubmit()
      },
    }
    duplicateQueue.current = actions
    void poll()
    return () => {
      disposed = true
      getController?.abort()
      post?.controller.abort()
      clearTimeout(pollTimer)
      clearTimeout(submitTimer)
      if (duplicateQueue.current === actions) duplicateQueue.current = null
    }
  }, [scanPaths, getPreviewedDuplicateIds, refreshingLibrary, libraryRevision])

  useEffect(() => {
    duplicateQueue.current?.filterChanged()
  }, [duplicateSelection.key])

  const setDuplicateScanPaused = useCallback(async (paused: boolean) => {
    if (refreshingLibrary.current || duplicateControlPending.current || !duplicateScan?.generation) return
    const selection = duplicateSelectionRef.current
    if (!paused && (duplicateScopeBusy || !selection.ids.length)) return
    const revision = libraryRevision.current
    const paths = scanPaths
    const controller = new AbortController()
    duplicateControlController.current = controller
    // Invalidate older GETs and hold the POST lock even if the library refreshes.
    ++duplicateRequestRevision.current
    duplicateControlPending.current = true
    setDuplicateControlBusy(true)
    setDuplicateControlError(null)
    if (!paused) duplicateQueue.current?.reset()
    try {
      const result: { paused: boolean; generation?: string } = paused
        ? await api.setVideoDuplicatesPaused(true, controller.signal)
        : await api.setVideoDuplicatesScope({ generation: duplicateScan.generation, videoIds: selection.ids, resume: true }, controller.signal)
      if (controller.signal.aborted || revision !== libraryRevision.current) return
      setDuplicateResult(previous => {
        if (previous?.paths !== paths || !previous.data) return previous
        const generation = result.generation ?? previous.data.generation
        const changedScope = generation !== previous.data.generation
        const data = changedScope
          ? { ...previous.data, generation, groups: [], processed: 0, total: 0, failed: 0, deferred: 0 }
          : previous.data
        return {
          paths,
          data: {
            ...data,
            scope: paused ? data.scope : 'filtered',
            paused: result.paused,
            running: !result.paused && data.processed < data.total,
          },
          error: null,
        }
      })
    } catch (error) {
      if (!controller.signal.aborted && revision === libraryRevision.current) {
        setDuplicateControlError(`${paused ? 'Pause' : 'Resume'} failed, retrying: ${(error as Error).message}`)
      }
    } finally {
      duplicateControlPending.current = false
      duplicateControlController.current = null
      if (!controller.signal.aborted) {
        setDuplicateControlBusy(false)
        // Reconcile immediately, including when a refresh invalidated the POST result.
        duplicateQueue.current?.refresh()
      }
    }
  }, [duplicateScan, duplicateScopeBusy, scanPaths, refreshingLibrary, libraryRevision])

  // Comparison depth is a server-side setting; changing it rebuilds the run, so
  // local state is dropped first and the next poll re-syncs a fresh generation.
  const setDuplicatePrefixMb = useCallback(async (prefixMb: number) => {
    if (refreshingLibrary.current || duplicateControlPending.current) return
    const revision = libraryRevision.current
    const controller = new AbortController()
    duplicateControlController.current = controller
    ++duplicateRequestRevision.current
    duplicateControlPending.current = true
    setDuplicatePrefixBusy(true)
    setDuplicateControlError(null)
    duplicateQueue.current?.reset()
    try {
      const result = await api.setVideoDuplicatesPrefix(prefixMb, controller.signal)
      if (controller.signal.aborted || revision !== libraryRevision.current) return
      setDuplicateResult(previous => previous?.data
        ? { ...previous, data: { ...previous.data, prefixMb: result.prefixMb } }
        : previous)
    } catch (error) {
      if (!controller.signal.aborted && revision === libraryRevision.current) {
        setDuplicateControlError(`Comparison depth update failed: ${(error as Error).message}`)
      }
    } finally {
      duplicateControlPending.current = false
      duplicateControlController.current = null
      if (!controller.signal.aborted) {
        setDuplicatePrefixBusy(false)
        duplicateQueue.current?.refresh()
      }
    }
  }, [refreshingLibrary, libraryRevision])

  return {
    duplicatesByVideoId, duplicateScan, duplicateError,
    duplicateControlBusy, duplicatePrefixBusy, duplicateScopeBusy, duplicateControlError, setDuplicateScanPaused,
    setDuplicatePrefixMb,
    duplicateQueueError, duplicateCheckAllBusy, duplicateCheckAllError,
    registerVisibleDuplicateVideo, checkAllDuplicates,
    /** Library refreshes reach the engine through these three handles. */
    queue: duplicateQueue,
    setDuplicateResult,
    setControlError: setDuplicateControlError,
  }
}
