import { useEffect, useState } from 'react'
import { toast } from '../ui/toast'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { Loader2, Trash2 } from 'lucide-react'
import { listOfflineVideos, removeOfflineVideo, clearOfflineVideos, offlineStorageEstimate } from '@/lib/offline'

// Offline content management: the list of downloaded copies with sizes, the
// origin storage estimate and one-click removal. This section renders
// everywhere (it is per-browser state, not host state).
export function OfflineSection() {
  const [items, setItems] = useState<Awaited<ReturnType<typeof listOfflineVideos>> | null>(null)
  const [estimate, setEstimate] = useState<{ usageBytes: number; quotaBytes: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirm()

  const load = () => {
    listOfflineVideos().then(setItems).catch(() => setItems([]))
    offlineStorageEstimate().then(setEstimate)
  }

  useEffect(() => { load() }, [])

  const remove = async (videoId: string, name: string) => {
    const ok = await confirm(`移除「${name}」的离线副本?`)
    if (!ok) return
    setBusy(true)
    try {
      await removeOfflineVideo(videoId)
      toast('离线副本已移除', 'success')
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : '移除失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  const clearAll = async () => {
    const ok = await confirm('移除全部离线副本?')
    if (!ok) return
    setBusy(true)
    try {
      await clearOfflineVideos()
      toast('全部离线副本已移除', 'success')
      load()
    } catch (err) {
      toast(err instanceof Error ? err.message : '清空失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  const formatBytes = (value: number) => {
    if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
    return `${Math.round(value / 1024)} KB`
  }

  return (
    <section>
      {dialog}
      <h3 className="mb-2 text-sm font-semibold text-foreground">Offline Content</h3>
      <p className="mb-3 text-xs text-muted-foreground">
        每台设备自己保存的离线视频副本(整文件下载,可断网播放;离线字幕与章节时间一并缓存)。副本保存在**本机浏览器的 Cache API** 中,不占用服务器磁盘,且**本设备上的全体成员可见**(切换成员不会隔离开线列表)。
      </p>
      {items === null ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> 读取中…</div>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">暂无离线副本。在播放页点「保存离线」即可下载。</p>
      ) : (
        <>
          <ul className="divide-y divide-border rounded-md border border-border">
            {items.map(item => (
              <li key={item.videoId} className="flex items-center gap-3 px-3 py-2 text-xs">
                <span className="min-w-0 flex-1 truncate text-foreground" title={item.name}>{item.name}</span>
                <span className="shrink-0 text-muted-foreground">{formatBytes(item.size)}</span>
                {!item.present && <span className="shrink-0 text-destructive">缓存已失效</span>}
                <button
                  onClick={() => void remove(item.videoId, item.name)}
                  disabled={busy}
                  title="移除离线副本"
                  aria-label={`移除 ${item.name}`}
                  className="shrink-0 rounded p-1 text-muted-foreground hover:text-destructive disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex items-center justify-between">
            <span className="text-xs text-muted-foreground">
              {estimate ? `浏览器存储占用 ${formatBytes(estimate.usageBytes)} / 配额约 ${formatBytes(estimate.quotaBytes)}` : ''}
            </span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void clearAll()}>
              全部移除
            </Button>
          </div>
        </>
      )}
    </section>
  )
}

