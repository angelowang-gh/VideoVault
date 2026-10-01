import { useState } from 'react'
import { useApp } from '@/lib/store'
import { formatFileSize } from '@/lib/utils'
import { Loader2, RotateCcw, Trash2, Video } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'

// 应用内回收站: videos deleted to the Windows recycle bin, listed here with
// one-click restore (the file returns to its original path and its tags,
// rating, watch progress and collection membership come back with it).
export function TrashPage() {
  const { trashItems, restoreFromTrash, discardTrashRecord } = useApp()
  const { confirm, dialog } = useConfirm()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [restoringAll, setRestoringAll] = useState(false)

  const restore = async (videoId: string, name: string) => {
    if (busyId) return
    setBusyId(videoId)
    try {
      await restoreFromTrash(videoId)
      toast(`已还原「${name}」到原位置`, 'success')
    } catch (err) {
      toast(`还原失败：${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const discard = async (videoId: string, name: string) => {
    if (busyId) return
    const ok = await confirm(`移除「${name}」的还原记录？\n文件仍留在系统回收站中，但其标签、评分与观看进度将无法再通过本应用恢复。`)
    if (!ok) return
    setBusyId(videoId)
    try {
      await discardTrashRecord(videoId)
      toast('已移除还原记录', 'info')
    } catch (err) {
      toast(`操作失败：${(err as Error).message}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  const restoreAll = async () => {
    if (restoringAll || trashItems.length === 0) return
    const ok = await confirm(`还原全部 ${trashItems.length} 个视频到原位置？`)
    if (!ok) return
    setRestoringAll(true)
    let restored = 0
    let failed = 0
    for (const item of [...trashItems]) {
      try {
        await restoreFromTrash(item.videoId)
        restored++
      } catch {
        failed++
      }
    }
    setRestoringAll(false)
    if (failed > 0) toast(`已还原 ${restored} 个，${failed} 个失败（可稍后重试或从系统回收站手动还原）`, 'error')
    else toast(`已还原全部 ${restored} 个视频`, 'success')
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <Trash2 className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">回收站</h2>
          <span className="text-xs text-muted-foreground">{trashItems.length}</span>
        </div>
        {trashItems.length > 0 && (
          <Button variant="outline" size="sm" disabled={restoringAll} onClick={restoreAll}>
            {restoringAll ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1" />}
            全部还原
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {trashItems.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <Video className="h-8 w-8" />
            <p className="text-sm">回收站是空的</p>
            <p className="text-xs">删除视频会先进入系统回收站，并在这里保留一条可还原的记录（含标签、评分与观看进度）</p>
          </div>
        ) : (
          <div className="space-y-2">
            {trashItems.map(item => (
              <div key={item.videoId} className="flex items-center gap-3 rounded-lg border border-border bg-surface p-3 transition-smooth hover:border-primary/40">
                <Trash2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground" title={item.name}>{item.name}</p>
                  <p className="mt-0.5 truncate text-[11px] text-muted-foreground" title={item.path}>
                    {item.path}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {formatFileSize(item.size)}
                    <span className="mx-1">·</span>
                    删除于 {new Date(item.deletedAt).toLocaleString()}
                  </p>
                </div>
                <span className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busyId !== null || restoringAll}
                    onClick={() => restore(item.videoId, item.name)}
                  >
                    {busyId === item.videoId ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1" />}
                    还原
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    disabled={busyId !== null || restoringAll}
                    title="仅移除还原记录，文件仍在系统回收站"
                    onClick={() => discard(item.videoId, item.name)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
      {dialog}
    </div>
  )
}
