import { useMemo, useState } from 'react'
import { useApp } from '@/lib/store'
import { formatFileSize, formatDuration } from '@/lib/utils'
import type { VideoFile } from '@/lib/types'
import { History, Trash2, X, Loader2 } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { Thumbnail } from './video-card'
import { cn } from '@/lib/utils'

export function HistoryPage() {
  const { videos, clearWatchHistory, setVideoWatched } = useApp()
  const { confirm, dialog } = useConfirm()
  const [busy, setBusy] = useState(false)

  const entries = useMemo(
    () => videos
      .filter(v => v.watch !== null)
      .sort((a, b) => (b.watch?.lastPlayedAt ?? 0) - (a.watch?.lastPlayedAt ?? 0)),
    [videos],
  )

  const handleClear = async () => {
    if (busy || entries.length === 0) return
    const ok = await confirm(`清空全部 ${entries.length} 条播放记录？\n所有视频的播放进度与已看标记都会被移除，无法撤销。`)
    if (!ok) return
    setBusy(true)
    try {
      await clearWatchHistory()
    } finally {
      setBusy(false)
    }
  }

  const removeEntry = async (video: VideoFile) => {
    if (busy) return
    setBusy(true)
    try {
      await setVideoWatched(video.id, false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">播放历史</h2>
          <span className="text-xs text-muted-foreground">{entries.length} 条记录</span>
        </div>
        <Button
          variant={entries.length > 0 ? 'outline' : 'ghost'}
          size="sm"
          disabled={busy || entries.length === 0}
          onClick={handleClear}
        >
          {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
          清空历史
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {entries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <History className="h-8 w-8" />
            <p className="text-sm">还没有播放记录</p>
            <p className="text-xs text-muted-foreground">播放过的视频会按时间显示在这里</p>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-2">
            {entries.map(video => (
              <HistoryRow key={video.id} video={video} busy={busy} onRemove={() => removeEntry(video)} />
            ))}
          </div>
        )}
      </div>
      {dialog}
    </div>
  )
}

function HistoryRow({ video, busy, onRemove }: { video: VideoFile; busy: boolean; onRemove: () => void }) {
  const watch = video.watch!
  const playerUrl = `/video/${video.id}`
  const pct = watch.duration > 0 ? Math.min(100, Math.round((watch.position / watch.duration) * 100)) : 0
  return (
    <div className="group flex items-center gap-4 rounded-xl border border-border bg-card p-3 transition-smooth hover:bg-surface-hover">
      <a href={playerUrl} target="_blank" rel="noopener noreferrer" className="relative block h-16 w-28 shrink-0 overflow-hidden rounded-lg bg-surface">
        <Thumbnail key={`${video.id}:${video.meta.cover?.version ?? 0}`} videoId={video.id} coverVersion={video.meta.cover?.version} />
        {watch.watched && (
          <span className="absolute bottom-1 left-1 z-10 rounded bg-primary/90 px-1 py-0.5 text-[8px] font-bold text-primary-foreground">
            已看完
          </span>
        )}
      </a>
      <div className="min-w-0 flex-1">
        <a
          href={playerUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={video.name}
          className="block truncate text-sm font-medium text-foreground hover:text-primary transition-smooth"
        >
          {video.name}
        </a>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{new Date(watch.lastPlayedAt).toLocaleString()}</span>
          {watch.watched ? (
            <span className="text-primary">已看完</span>
          ) : (
            <span>
              看到 {formatDuration(watch.position)}
              {watch.duration > 0 ? ` / ${formatDuration(watch.duration)}（${pct}%）` : ''}
            </span>
          )}
          <span>{formatFileSize(video.size)}</span>
        </div>
        {!watch.watched && watch.duration > 0 && (
          <div className="mt-1.5 h-1 w-full max-w-64 overflow-hidden rounded-full bg-surface">
            <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <button
        onClick={onRemove}
        disabled={busy}
        title="从历史中移除（清除该视频的进度与已看标记）"
        className={cn('shrink-0 rounded-md p-2 text-muted-foreground transition-smooth hover:bg-surface hover:text-foreground disabled:opacity-40')}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
