import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { useApp } from '@/lib/store'
import { loadFaceModels, detectFacesInCanvas, dedupeFaces, type DetectedFace } from '@/lib/face-detect'
import { cn, formatDuration } from '@/lib/utils'
import type { VideoFile, VideoShot, FaceRecommendation } from '@/lib/types'
import { X, RefreshCw, Check, UserPlus } from 'lucide-react'

interface ShotsModalProps {
  video: VideoFile
  onClose: () => void
}

// Dialog showing 20 screenshots taken at random points of the video.
// The first open generates (and disk-caches) them server-side via ffmpeg;
// "Regenerate" discards the cache and samples fresh random timestamps.
// While the shots are visible the client runs face detection over them and
// offers recommended people albums; picking one assigns the video to it.
export function ShotsModal({ video, onClose }: ShotsModalProps) {
  const { refreshFaces } = useApp()
  const [shots, setShots] = useState<VideoShot[] | null>(null)
  const [version, setVersion] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [regenerating, setRegenerating] = useState(false)
  const [detectedFaces, setDetectedFaces] = useState<DetectedFace[] | null>(null)
  const [recommendations, setRecommendations] = useState<FaceRecommendation[] | null>(null)
  const [assigning, setAssigning] = useState(false)
  const [assignedName, setAssignedName] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setShots(null)
    setError(null)
    setDetectedFaces(null)
    setRecommendations(null)
    setAssignedName(null)
    api.getVideoShots(video.id)
      .then(data => { if (!cancelled) { setShots(data.shots); setVersion(data.version) } })
      .catch(err => { if (!cancelled) setError((err as Error).message) })
    return () => { cancelled = true }
  }, [video.id])

  // Detect actor faces across the shots once they are loaded, then ask the
  // server which known clusters they resemble.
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
      for (const shot of shots) {
        try {
          const img = new Image()
          img.src = `${shot.url}?v=${version}`
          await img.decode()
          if (cancelled) return
          const canvas = document.createElement('canvas')
          canvas.width = img.naturalWidth
          canvas.height = img.naturalHeight
          const ctx = canvas.getContext('2d')
          if (!ctx) continue
          ctx.drawImage(img, 0, 0)
          all.push(...await detectFacesInCanvas(canvas))
        } catch {
          // Skip undecodable frames
        }
      }
      const unique = dedupeFaces(all)
      if (cancelled) return
      setDetectedFaces(unique)
      if (unique.length > 0) {
        try {
          const result = await api.matchFaces(unique.map(f => f.descriptor))
          if (!cancelled) setRecommendations(result.recommendations)
        } catch {
          if (!cancelled) setRecommendations([])
        }
      }
    })()
    return () => { cancelled = true }
  }, [shots, version])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const handleRegenerate = async () => {
    if (regenerating) return
    setRegenerating(true)
    setDetectedFaces(null)
    setRecommendations(null)
    setAssignedName(null)
    try {
      const data = await api.regenerateVideoShots(video.id)
      setShots(data.shots)
      setVersion(data.version)
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setRegenerating(false)
    }
  }

  const handleAssign = async (clusterId: string | null) => {
    if (!detectedFaces || detectedFaces.length === 0 || assigning || assignedName) return
    setAssigning(true)
    try {
      const result = await api.assignFaces(video.id, clusterId, detectedFaces)
      await refreshFaces()
      setAssignedName(result.name ?? '新人物')
    } catch {
      // Keep the choices visible so the user can retry
    } finally {
      setAssigning(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm p-4 animate-fade-in" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-full max-w-5xl flex-col rounded-xl border border-border bg-card shadow-card-hover animate-scale-in"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">Random Screenshots</h3>
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={video.name}>{video.name}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              onClick={handleRegenerate}
              disabled={regenerating || (!shots && !error)}
              className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth disabled:pointer-events-none disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', regenerating && 'animate-spin')} />
              Regenerate
            </button>
            <button
              onClick={onClose}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto scrollbar-thin p-4">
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
              <p className="text-xs text-muted-foreground">Generating 20 screenshots…</p>
            </div>
          ) : (
            <div className="grid grid-cols-5 gap-2">
              {shots.map(shot => (
                <div key={shot.url} className="relative overflow-hidden rounded-lg border border-border bg-surface">
                  <img
                    src={`${shot.url}?v=${version}`}
                    alt={`Screenshot at ${formatDuration(shot.time)}`}
                    loading="lazy"
                    className="aspect-video w-full object-cover"
                  />
                  <span className="absolute bottom-1 right-1 rounded bg-background/80 px-1 py-0.5 text-[10px] font-medium text-muted-foreground backdrop-blur-sm">
                    {formatDuration(shot.time)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Actor recommendations from face detection on the shots */}
        <div className="shrink-0 border-t border-border px-4 py-3">
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">演员推荐</h4>
          {detectedFaces === null ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="h-3.5 w-3.5 rounded-full border-2 border-muted-foreground/30 border-t-primary animate-spin" />
              正在识别演员头像…
            </p>
          ) : detectedFaces.length === 0 ? (
            <p className="text-xs text-muted-foreground">未检测到人脸</p>
          ) : assignedName ? (
            <p className="flex items-center gap-1.5 text-xs font-medium text-primary">
              <Check className="h-3.5 w-3.5" />
              已加入「{assignedName}」专辑
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {recommendations?.map(rec => (
                <button
                  key={rec.clusterId}
                  disabled={assigning}
                  onClick={() => handleAssign(rec.clusterId)}
                  title={`相似度 ${rec.distance}`}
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
                  title="创建新人物专辑"
                  className="flex items-center gap-1.5 rounded-full border border-dashed border-muted-foreground/40 py-1 pl-1 pr-3 text-xs text-muted-foreground transition-smooth hover:border-primary hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                >
                  <img
                    src={detectedFaces[0].thumbDataUrl}
                    alt="新人物"
                    className="h-9 w-9 rounded-full border border-border object-cover"
                  />
                  <UserPlus className="h-3.5 w-3.5" />
                  新人物
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
