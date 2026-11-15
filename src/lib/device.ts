import { useEffect, useState } from 'react'
import { api, isLocalClient } from './api'
import type { VideoFile } from './types'

// Capture device (EXIF make/model) is probed server-side with ffmpeg and
// persisted in app-data.json, so each video needs at most one probe ever.
// This module lazily queues those probes as cards appear and shares the
// result with every subscriber, mirroring the thumbnail/face-detection flow.

const cache = new Map<string, string | null>()
const listeners = new Map<string, Set<(device: string | null) => void>>()
const queue: Array<() => void> = []
const queued = new Set<string>()
let active = 0
const MAX_CONCURRENT = 2

function notify(videoId: string) {
  const device = cache.get(videoId) ?? null
  listeners.get(videoId)?.forEach(cb => cb(device))
}

function pump() {
  while (active < MAX_CONCURRENT && queue.length > 0) {
    active++
    queue.shift()!()
  }
}

function requestDevice(videoId: string) {
  if (cache.has(videoId) || queued.has(videoId)) return
  queued.add(videoId)
  queue.push(() => {
    // Only the host machine may start a probe (ffmpeg + meta write); everyone
    // else reads what an earlier probe already stored.
    const pending = isLocalClient ? api.getVideoDevice(videoId) : api.getCachedVideoDevice(videoId)
    pending
      .then(({ device }) => { cache.set(videoId, device) })
      .catch(() => { cache.set(videoId, null) })
      .finally(() => {
        queued.delete(videoId)
        active--
        notify(videoId)
        pump()
      })
  })
  pump()
}

// Returns the capture device string, or null while it is unknown/absent.
// Videos whose meta already carries a persisted device ('' = probed, none)
// skip the queue entirely — but if the codec is still unknown they nudge the
// server once: /device records it opportunistically and the legacy-codec
// badge appears on the next library refresh.
const codecQueued = new Set<string>()

function requestCodecProbe(videoId: string) {
  if (!isLocalClient || codecQueued.has(videoId)) return
  codecQueued.add(videoId)
  api.getVideoDevice(videoId)
    // Opportunistic: the probe also records the codec, and a failure here is
    // harmless. Log it once per video instead of swallowing it, so a missing
    // or broken ffmpeg is visible rather than an unexplained empty badge.
    .catch(err => { console.warn(`[device] codec probe failed for ${videoId}:`, err) })
    .finally(() => codecQueued.delete(videoId))
}

export function useVideoDevice(video: VideoFile): string | null {
  const known = video.meta.device
  const needsCodec = video.meta.codec === undefined
  const [device, setDevice] = useState<string | null>(known || null)

  useEffect(() => {
    if (known !== undefined) {
      if (needsCodec) requestCodecProbe(video.id)
      return
    }
    let mounted = true
    const listener = (d: string | null) => { if (mounted) setDevice(d) }
    const cached = cache.get(video.id)
    if (cached !== undefined) {
      setDevice(cached)
    } else {
      if (!listeners.has(video.id)) listeners.set(video.id, new Set())
      listeners.get(video.id)!.add(listener)
      requestDevice(video.id)
    }
    return () => {
      mounted = false
      listeners.get(video.id)?.delete(listener)
    }
  }, [video.id, known, needsCodec])

  return device
}
