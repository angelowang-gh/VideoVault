import { useState } from 'react'
import { useApp } from '@/lib/store'
import { CheckSquare, Tag, Star, X, Loader2 } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import type { VideoClassification } from '@/lib/types'

export function BatchActionBar() {
  const {
    selectionMode, selectedVideoIds, setSelectedVideoIds, setSelectionMode,
    batchUpdateMeta, batchUpdateTags, tags, countries, scenes, persons,
  } = useApp()
  const { confirm, dialog } = useConfirm()
  const [showTagDialog, setShowTagDialog] = useState(false)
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
      {dialog}
    </>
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
