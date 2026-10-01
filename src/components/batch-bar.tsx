import { useState } from 'react'
import { useApp } from '@/lib/store'
import { CheckSquare, Tag, Star, X, Loader2, FolderInput, Trash2, BookmarkPlus, Sparkles } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { MetaSuggestDialog } from './meta-suggest-dialog'
import type { VideoClassification } from '@/lib/types'

export function BatchActionBar() {
  const {
    selectionMode, selectedVideoIds, setSelectedVideoIds, setSelectionMode,
    batchUpdateMeta, batchUpdateTags, tags, countries, scenes, persons,
    scanPaths, deleteVideos, moveVideos, videos,
  } = useApp()
  const { confirm, dialog } = useConfirm()
  const [showTagDialog, setShowTagDialog] = useState(false)
  const [showMoveDialog, setShowMoveDialog] = useState(false)
  const [showCollectionDialog, setShowCollectionDialog] = useState(false)
  const [showSuggestDialog, setShowSuggestDialog] = useState(false)
  const [busy, setBusy] = useState(false)

  if (!selectionMode) return null

  const count = selectedVideoIds.length
  const guard = async (action: () => Promise<void>) => {
    if (busy || count === 0) return
    setBusy(true)
    try { await action() } finally { setBusy(false) }
  }

  const applyMeta = (field: keyof VideoClassification, value: unknown, label: string) => guard(async () => {
    const ok = await confirm(`将 ${count} 个视频的${label}修改为「${value || '清除'}」？\n这会覆盖每个视频已有的设置。`)
    if (!ok) return
    await batchUpdateMeta(Object.fromEntries(selectedVideoIds.map(id => [id, { [field]: value }])))
    setSelectedVideoIds([])
    setSelectionMode(false)
  })

  const applyDelete = () => guard(async () => {
    const ok = await confirm(`将 ${count} 个视频移入系统回收站？\n文件会从磁盘删除（可在回收站还原），它们的评分、标签、观看记录和截图缓存也会一并清除。`)
    if (!ok) return
    const deleted = await deleteVideos(selectedVideoIds)
    const skipped = count - deleted.length
    if (skipped > 0) toast(`${skipped} 个视频未能删除（文件被占用或操作被取消）`, 'error')
    else toast(`已将 ${deleted.length} 个视频移入回收站`, 'success')
    setSelectedVideoIds([])
    setSelectionMode(false)
  })

  const exit = () => {
    setSelectedVideoIds([])
    setSelectionMode(false)
  }

  return (
    <>
      <div className="fixed bottom-6 left-1/2 z-40 -translate-x-1/2 animate-fade-in">
        <div className="flex max-w-[calc(100vw-2rem)] flex-wrap items-center justify-center gap-2 rounded-xl border border-border bg-card/95 px-4 py-2.5 shadow-card-hover backdrop-blur-sm">
          <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <CheckSquare className="h-4 w-4 text-primary" />
            已选 {count} 个
          </span>
          <span className="mx-1 h-5 w-px bg-border" />
          <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={() => setShowTagDialog(true)}>
            <Tag className="h-3.5 w-3.5 mr-1" />
            标签…
          </Button>
          <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={() => setShowCollectionDialog(true)}>
            <BookmarkPlus className="h-3.5 w-3.5 mr-1" />
            片单…
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || count === 0}
            title="从文件名离线解析标题和年份，可预览、编辑后批量写入"
            onClick={() => setShowSuggestDialog(true)}
          >
            <Sparkles className="h-3.5 w-3.5 mr-1" />
            智能识别
          </Button>
          <div className="flex items-center gap-0.5" title="批量设置评分">
            <Star className="mr-1 h-3.5 w-3.5 text-muted-foreground" />
            {[1, 2, 3, 4, 5].map(i => (
              <button
                key={i}
                disabled={busy || count === 0}
                onClick={() => applyMeta('rating', i, '评分')}
                className="p-0.5 transition-smooth hover:scale-110 disabled:opacity-40"
              >
                <Star className="h-4 w-4 text-muted-foreground/60 hover:fill-yellow-400 hover:text-yellow-400" />
              </button>
            ))}
            <button
              disabled={busy || count === 0}
              onClick={() => applyMeta('rating', 0, '评分')}
              title="清除评分"
              className="ml-0.5 rounded px-1 text-[10px] text-muted-foreground hover:bg-surface-hover hover:text-foreground disabled:opacity-40"
            >
              清除
            </button>
          </div>
          <MetaSelect label="国家" options={countries} disabled={busy || count === 0} onPick={v => applyMeta('country', v, '国家')} />
          <MetaSelect label="场景" options={scenes} disabled={busy || count === 0} onPick={v => applyMeta('scene', v, '场景')} />
          <MetaSelect label="人物" options={persons} disabled={busy || count === 0} onPick={v => applyMeta('person', v, '人物')} />
          <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={() => setShowMoveDialog(true)}>
            <FolderInput className="h-3.5 w-3.5 mr-1" />
            移动…
          </Button>
          <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={applyDelete} className="text-destructive hover:text-destructive">
            <Trash2 className="h-3.5 w-3.5 mr-1" />
            删除
          </Button>
          {busy && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
          <span className="mx-1 h-5 w-px bg-border" />
          <button onClick={exit} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground">
            <X className="h-3.5 w-3.5" />
            退出多选
          </button>
        </div>
      </div>

      {showTagDialog && (
        <BatchTagsDialog
          count={count}
          tags={tags}
          busy={busy}
          onClose={() => setShowTagDialog(false)}
          onSubmit={async (mode, tagIds) => guard(async () => {
            await batchUpdateTags(selectedVideoIds, mode, tagIds)
            setShowTagDialog(false)
            setSelectedVideoIds([])
            setSelectionMode(false)
          })}
        />
      )}
      {showMoveDialog && (
        <BatchMoveDialog
          count={count}
          scanPaths={scanPaths}
          busy={busy}
          onClose={() => setShowMoveDialog(false)}
          onSubmit={async targetPath => guard(async () => {
            let moved: Array<{ oldId: string; newId: string; name: string }>
            try {
              moved = await moveVideos(selectedVideoIds, targetPath)
            } catch (err) {
              toast(err instanceof Error ? err.message : '移动失败', 'error')
              return
            }
            const failed = count - moved.length
            if (failed > 0) toast(`${failed} 个视频未能移动（已在目标文件夹或存在同名文件）`, 'error')
            toast(`已移动 ${moved.length} 个视频到「${targetPath.split(/[/\\]/).filter(Boolean).pop() || targetPath}」`, 'success')
            setShowMoveDialog(false)
            setSelectedVideoIds([])
            setSelectionMode(false)
          })}
        />
      )}
      {showSuggestDialog && (
        <MetaSuggestDialog
          videos={videos.filter(v => selectedVideoIds.includes(v.id))}
          onClose={() => setShowSuggestDialog(false)}
        />
      )}
      {showCollectionDialog && (
        <BatchCollectionDialog
          count={count}
          videoIds={selectedVideoIds}
          onClose={() => setShowCollectionDialog(false)}
          onDone={() => {
            setShowCollectionDialog(false)
            setSelectedVideoIds([])
            setSelectionMode(false)
          }}
        />
      )}
      {dialog}
    </>
  )
}

// Add the selected videos to one collection, appending the missing ones in
// selection order (existing members keep their position, so re-adding is safe).
function BatchCollectionDialog({ count, videoIds, onClose, onDone }: {
  count: number
  videoIds: string[]
  onClose: () => void
  onDone: () => void
}) {
  const { collections, addToCollection, createCollection } = useApp()
  const { confirm, dialog } = useConfirm()
  const [selectedId, setSelectedId] = useState('')
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    const name = newName.trim()
    if (busy || (!selectedId && !name)) return
    let target = collections.find(c => c.id === selectedId)
    if (name) {
      if (collections.some(c => c.name === name)) {
        toast(`已存在同名片单「${name}」，请直接选择它`, 'error')
        return
      }
      const ok = await confirm(`创建片单「${name}」并将 ${count} 个视频加入？`)
      if (!ok) return
      setBusy(true)
      try {
        target = await createCollection(name)
      } catch (err) {
        toast(`创建片单失败：${(err as Error).message}`, 'error')
        setBusy(false)
        return
      }
    } else if (target) {
      const ok = await confirm(`将 ${count} 个视频加入片单「${target.name}」？\n已在片单中的视频会自动跳过，其余追加到末尾。`)
      if (!ok) return
      setBusy(true)
    }
    if (!target) { setBusy(false); return }
    try {
      await addToCollection(target.id, videoIds)
      toast(`已将 ${count} 个视频加入片单「${target.name}」`, 'success')
      onDone()
    } catch (err) {
      toast(`加入片单失败：${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      open
      aria-labelledby="batch-collection-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="batch-collection-title" className="text-base font-semibold">加入片单</h3>
        <p className="mt-1 text-xs text-muted-foreground">对已选的 {count} 个视频生效；片单内的顺序即播放顺序。</p>
        <div className="mt-4 max-h-64 space-y-1.5 overflow-y-auto scrollbar-thin">
          {collections.map(collection => (
            <label key={collection.id} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border p-2.5 text-sm hover:border-primary">
              <input
                type="radio"
                name="collection-target"
                checked={selectedId === collection.id}
                onChange={() => { setSelectedId(collection.id); setNewName('') }}
                className="accent-primary"
              />
              <span className="min-w-0 flex-1 truncate" title={collection.name}>{collection.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{collection.items.length}</span>
            </label>
          ))}
          {collections.length === 0 && (
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">还没有片单，在下方输入名称即可创建。</p>
          )}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <input
            type="text"
            value={newName}
            onChange={e => { setNewName(e.target.value); if (e.target.value) setSelectedId('') }}
            onKeyDown={e => e.key === 'Enter' && submit()}
            placeholder="或新建片单：输入名称"
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
          />
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button disabled={busy || (!selectedId && !newName.trim())} onClick={submit}>
            {busy ? '正在应用…' : '加入'}
          </Button>
        </div>
      </div>
      {dialog}
    </dialog>
  )
}

function BatchMoveDialog({ count, scanPaths, busy, onClose, onSubmit }: {
  count: number
  scanPaths: string[]
  busy: boolean
  onClose: () => void
  onSubmit: (targetPath: string) => Promise<void>
}) {
  const { confirm, dialog } = useConfirm()
  const [target, setTarget] = useState('')

  const submit = async () => {
    if (!target) return
    const label = target.split(/[/\\]/).filter(Boolean).pop() || target
    const ok = await confirm(`将 ${count} 个视频移动到「${label}」？\n同名文件冲突或已在目标文件夹的视频会被跳过。`)
    if (!ok) return
    await onSubmit(target)
  }

  return (
    <dialog
      open
      aria-labelledby="batch-move-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="batch-move-title" className="text-base font-semibold">移动到文件夹</h3>
        <p className="mt-1 text-xs text-muted-foreground">对已选的 {count} 个视频生效；评分、标签和观看记录会跟着走。</p>
        <div className="mt-4 max-h-64 space-y-1.5 overflow-y-auto scrollbar-thin">
          {scanPaths.map(sp => {
            const label = sp.split(/[/\\]/).filter(Boolean).pop() || sp
            return (
              <label key={sp} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border p-2.5 text-sm hover:border-primary">
                <input
                  type="radio"
                  name="move-target"
                  checked={target === sp}
                  onChange={() => setTarget(sp)}
                  className="accent-primary"
                />
                <span className="min-w-0 truncate" title={sp}>{label}</span>
              </label>
            )
          })}
          {scanPaths.length === 0 && (
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">还没有加载任何文件夹。</p>
          )}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button disabled={busy || !target} onClick={submit}>{busy ? '正在移动…' : '移动'}</Button>
        </div>
      </div>
      {dialog}
    </dialog>
  )
}

function MetaSelect({ label, options, disabled, onPick }: {
  label: string
  options: string[]
  disabled: boolean
  onPick: (value: string) => void
}) {
  const [value, setValue] = useState('')
  return (
    <select
      value={value}
      disabled={disabled}
      onChange={e => {
        const next = e.target.value
        setValue('')
        if (next === '') return
        onPick(next === '__clear__' ? '' : next)
      }}
      className="h-8 max-w-28 rounded-lg border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none disabled:opacity-40"
    >
      <option value="">{label}…</option>
      <option value="__clear__">（清除）</option>
      {options.map(o => <option key={o} value={o}>{o}</option>)}
    </select>
  )
}

function BatchTagsDialog({ count, tags, busy, onClose, onSubmit }: {
  count: number
  tags: Array<{ id: string; name: string; color: string }>
  busy: boolean
  onClose: () => void
  onSubmit: (mode: 'add' | 'replace', tagIds: string[]) => Promise<void>
}) {
  const { confirm, dialog } = useConfirm()
  const [selected, setSelected] = useState<string[]>([])
  const [mode, setMode] = useState<'add' | 'replace'>('add')

  const toggle = (tagId: string) => {
    setSelected(prev => prev.includes(tagId) ? prev.filter(id => id !== tagId) : [...prev, tagId])
  }

  const submit = async () => {
    const names = tags.filter(t => selected.includes(t.id)).map(t => t.name).join('、') || '（无）'
    const message = mode === 'add'
      ? `为 ${count} 个视频添加标签：${names}？`
      : `将 ${count} 个视频的标签替换为：${names}？\n${selected.length === 0 ? '未选择任何标签 = 清空这批视频的全部标签。' : '未选中的现有标签会被移除。'}`
    const ok = await confirm(message)
    if (!ok) return
    await onSubmit(mode, selected)
  }

  return (
    <dialog
      open
      aria-labelledby="batch-tags-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="batch-tags-title" className="text-base font-semibold">批量设置标签</h3>
        <p className="mt-1 text-xs text-muted-foreground">对已选的 {count} 个视频生效。</p>
        <fieldset disabled={busy} className="mt-4 flex gap-4">
          <legend className="mb-2 text-xs text-muted-foreground">方式</legend>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input type="radio" checked={mode === 'add'} onChange={() => setMode('add')} className="accent-primary" />
            添加所选标签
          </label>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} className="accent-primary" />
            替换全部标签
          </label>
        </fieldset>
        <div className="mt-4 max-h-64 space-y-1.5 overflow-y-auto scrollbar-thin">
          {tags.map(tag => (
            <label key={tag.id} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border p-2.5 text-sm hover:border-primary">
              <input
                type="checkbox"
                checked={selected.includes(tag.id)}
                onChange={() => toggle(tag.id)}
                className="accent-primary"
              />
              <span className="min-w-0 truncate">{tag.name}</span>
            </label>
          ))}
          {tags.length === 0 && (
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">还没有任何标签，请先在设置中创建。</p>
          )}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button disabled={busy} onClick={submit}>{busy ? '正在应用…' : '应用到所选视频'}</Button>
        </div>
      </div>
      {dialog}
    </dialog>
  )
}
