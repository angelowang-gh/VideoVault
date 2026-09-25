import { useEffect, useRef, useState } from 'react'
import { useApp } from '@/lib/store'
import { api } from '@/lib/api'
import { Pencil, Check, X, Users, Film, Merge, RefreshCw } from 'lucide-react'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'
import { RenameMergeConfirmDialog, findSameNameClusters } from './person-rename-merge'
import type { FaceClusterInfo, FaceMergePerson, FaceMergeSuggestion, FaceMergeSuggestionsResult } from '@/lib/types'

export function PeoplePage({ onSelectCluster }: { onSelectCluster: (id: string) => void }) {
  const { faceClusters } = useApp()
  const [editMode, setEditMode] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showSuggestions, setShowSuggestions] = useState(false)

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">People</h2>
          <span className="text-xs text-muted-foreground">{faceClusters.length}</span>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant={showSuggestions ? 'default' : 'outline'}
            size="sm"
            aria-expanded={showSuggestions}
            onClick={() => { setShowSuggestions(!showSuggestions); setEditMode(false); setEditingId(null) }}
          >
            <Merge className="mr-1 h-3.5 w-3.5" />
            合并建议
          </Button>
          {faceClusters.length > 0 && (
            <Button
              variant={editMode ? 'default' : 'outline'}
              size="sm"
              onClick={() => { setEditMode(!editMode); setEditingId(null) }}
            >
              <Pencil className="h-3.5 w-3.5 mr-1" />
              {editMode ? 'Done' : 'Edit'}
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-6">
        {showSuggestions && <MergeSuggestions />}
        {faceClusters.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <Users className="h-8 w-8" />
            <p className="text-sm">No faces detected yet</p>
          </div>
        ) : (
          <div
            className="grid gap-5"
            style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))' }}
          >
            {faceClusters.map(c => (
              <PersonCard
                key={c.id}
                cluster={c}
                editMode={editMode}
                editing={editingId === c.id}
                onStartEdit={() => setEditingId(c.id)}
                onStopEdit={() => setEditingId(null)}
                onOpen={() => onSelectCluster(c.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function MergeSuggestions() {
  const { faceClusters, scanPaths, mergeFaceClusters } = useApp()
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{
    clusters: FaceClusterInfo[]
    paths: string[]
    revision: number
    data?: FaceMergeSuggestionsResult
    error?: string
  } | null>(null)
  const [selected, setSelected] = useState<FaceMergeSuggestion | null>(null)
  const [message, setMessage] = useState<{ paths: string[]; text: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    setSelected(null)
    const scope = { clusters: faceClusters, paths: scanPaths, revision }
    api.getFaceMergeSuggestions()
      .then(data => { if (!cancelled) setResult({ ...scope, data }) })
      .catch(err => { if (!cancelled) setResult({ ...scope, error: (err as Error).message }) })
    return () => { cancelled = true }
  }, [faceClusters, scanPaths, revision])

  const current = result?.clusters === faceClusters && result.paths === scanPaths && result.revision === revision ? result : null
  const suggestions = current?.data?.suggestions ?? []
  const activeSelection = selected && suggestions.includes(selected) ? selected : null

  const confirmMerge = async (sourceId: string, targetId: string, name: string) => {
    await mergeFaceClusters(sourceId, targetId)
    setSelected(null)
    setMessage({ paths: scanPaths, text: `已合并，保留「${name}」` })
    setRevision(value => value + 1)
  }

  return (
    <section aria-label="人物合并建议" className="mb-6 rounded-xl border border-primary/30 bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">疑似同一人</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">仅比较已加载文件夹中的人脸；建议不代表身份确认，不会自动合并。</p>
        </div>
        <Button variant="ghost" size="sm" disabled={!current} onClick={() => { setMessage(null); setRevision(value => value + 1) }}>
          <RefreshCw className={cn('mr-1 h-3.5 w-3.5', !current && 'animate-spin')} />
          重新检查
        </Button>
      </div>
      {message?.paths === scanPaths && <p role="status" className="mt-3 text-sm text-primary">{message.text}</p>}
      {!current ? (
        <p role="status" className="py-5 text-sm text-muted-foreground">正在对比人物人脸…</p>
      ) : current.error ? (
        <p role="alert" className="py-5 text-sm text-destructive">无法获取合并建议：{current.error}，请重新检查。</p>
      ) : suggestions.length === 0 ? (
        <p className="py-5 text-sm text-muted-foreground">暂无合并建议；这不代表所有人物都已正确区分。</p>
      ) : (
        <>
          <p className="mt-3 text-xs text-muted-foreground">共 {current.data!.total} 组候选，显示最接近的 {suggestions.length} 组；特征距离越小越接近，并非置信概率。</p>
          <div className="mt-3 grid gap-3 xl:grid-cols-2">
            {suggestions.map(suggestion => (
              <div key={`${suggestion.left.id}:${suggestion.right.id}`} className="rounded-lg border border-border bg-background/50 p-3">
                <div className="grid grid-cols-2 gap-3">
                  <MergePersonPreview person={suggestion.left} />
                  <MergePersonPreview person={suggestion.right} />
                </div>
                <div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-3">
                  <span className="text-xs text-muted-foreground">特征距离 {suggestion.distance.toFixed(3)}</span>
                  <Button variant="outline" size="sm" onClick={() => setSelected(suggestion)}>查看并合并</Button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      {activeSelection && (
        <MergeConfirmation suggestion={activeSelection} onClose={() => setSelected(null)} onConfirm={confirmMerge} />
      )}
    </section>
  )
}

function MergePersonPreview({ person }: { person: FaceMergePerson }) {
  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap gap-2">
        {person.faceUrls.map((url, index) => (
          <img key={url} src={url} alt={`${person.name} 参考人脸 ${index + 1}`} className="h-16 w-16 shrink-0 rounded-lg border border-border bg-surface object-cover" />
        ))}
      </div>
      <p className="truncate text-sm font-medium text-foreground" title={person.name}>{person.name}</p>
      <p className="mt-1 text-xs text-muted-foreground">{person.videoCount} 个视频 · {person.faceCount} 张人脸</p>
    </div>
  )
}

function MergeConfirmation({ suggestion, onClose, onConfirm }: {
  suggestion: FaceMergeSuggestion
  onClose: () => void
  onConfirm: (sourceId: string, targetId: string, name: string) => Promise<void>
}) {
  const { left, right } = suggestion
  const isNamed = (person: FaceMergePerson) => !/^Person\s+\d+$/i.test(person.name) && person.name !== '新人物'
  const preferred = isNamed(left) !== isNamed(right) ? (isNamed(left) ? left : right) : (left.videoCount >= right.videoCount ? left : right)
  const [targetId, setTargetId] = useState(preferred.id)
  const [merging, setMerging] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  const target = targetId === left.id ? left : right
  const source = targetId === left.id ? right : left

  useEffect(() => {
    const dialog = dialogRef.current!
    const opener = document.activeElement as HTMLElement | null
    dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      dialog.close()
      opener?.focus()
    }
  }, [])

  const submit = async () => {
    if (submitting.current) return
    submitting.current = true
    setMerging(true)
    setError('')
    try {
      await onConfirm(source.id, target.id, target.name)
    } catch (err) {
      setError(`合并失败：${(err as Error).message}`)
    } finally {
      submitting.current = false
      setMerging(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="merge-confirm-title"
      aria-describedby="merge-confirm-description"
      onCancel={e => { e.preventDefault(); if (!submitting.current) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !submitting.current) onClose() }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="merge-confirm-title" className="text-base font-semibold">确认是同一个人？</h3>
        <p id="merge-confirm-description" className="mt-2 text-sm text-muted-foreground">请核对两组人脸，并选择要保留的姓名和人物专辑。</p>
        <fieldset disabled={merging} className="mt-4 grid grid-cols-2 gap-3">
          <legend className="mb-2 text-xs text-muted-foreground">保留以下人物</legend>
          {[left, right].map(person => (
            <label key={person.id} className={cn('min-w-0 cursor-pointer rounded-lg border p-3', targetId === person.id ? 'border-primary bg-primary/5' : 'border-border')}>
              <div className="mb-3 flex items-center gap-2 text-xs">
                <input type="radio" name="merge-target" value={person.id} checked={targetId === person.id} onChange={() => setTargetId(person.id)} className="accent-primary" />
                保留「{person.name}」
              </div>
              <MergePersonPreview person={person} />
            </label>
          ))}
        </fieldset>
        <p className="mt-4 break-words text-sm">将「{source.name}」合入「{target.name}」，保留后者的姓名和专辑。</p>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">两个专辑的全部历史人脸记录（含未加载文件夹）都会归入保留的人物；不会删除视频或头像。此操作无法一键撤销，请确认后再合并。</p>
        {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <Button ref={cancelRef} variant="outline" disabled={merging} onClick={onClose}>取消</Button>
          <Button disabled={merging} onClick={submit}>{merging ? '正在合并…' : '确认合并'}</Button>
        </div>
      </div>
    </dialog>
  )
}

function PersonCard({ cluster, editMode, editing, onStartEdit, onStopEdit, onOpen }: {
  cluster: FaceClusterInfo
  editMode: boolean
  editing: boolean
  onStartEdit: () => void
  onStopEdit: () => void
  onOpen: () => void
}) {
  const { faceClusters, renameFaceCluster, mergeFaceClusters } = useApp()
  const [draft, setDraft] = useState(cluster.name)
  const [conflict, setConflict] = useState<{ name: string; targets: FaceClusterInfo[] } | null>(null)

  const startEdit = () => {
    setDraft(cluster.name)
    onStartEdit()
  }

  const commit = async () => {
    const name = draft.trim()
    if (!name || name === cluster.name) {
      onStopEdit()
      return
    }
    const duplicates = findSameNameClusters(faceClusters, cluster.id, name)
    if (duplicates.length > 0) {
      setConflict({ name, targets: duplicates })
      onStopEdit()
      return
    }
    await renameFaceCluster(cluster.id, name)
    onStopEdit()
  }

  const avatar = (
    <img
      src={cluster.repFaceUrl}
      alt={cluster.name}
      className="h-32 w-32 shrink-0 rounded-full border-2 border-border bg-surface-hover object-cover transition-smooth group-hover:border-primary"
    />
  )

  const nameBlock = editing ? (
    <div className="flex w-full items-center justify-center gap-1">
      <input
        autoFocus
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') onStopEdit()
        }}
        onClick={e => e.stopPropagation()}
        className="h-7 w-28 rounded-md border border-primary bg-surface px-2 text-center text-sm text-foreground focus:outline-none"
      />
      <button
        onClick={e => { e.stopPropagation(); commit() }}
        className="rounded-md p-1 text-primary hover:bg-surface-hover transition-smooth"
        title="Save"
      >
        <Check className="h-3.5 w-3.5" />
      </button>
      <button
        onClick={e => { e.stopPropagation(); onStopEdit() }}
        className="rounded-md p-1 text-muted-foreground hover:bg-surface-hover transition-smooth"
        title="Cancel"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  ) : (
    <div className="flex w-full items-center justify-center gap-1.5">
      <span className="truncate text-sm font-medium text-foreground">{cluster.name}</span>
      {editMode && (
        <button
          onClick={e => { e.stopPropagation(); startEdit() }}
          className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground transition-smooth"
          title="Rename"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
    </div>
  )

  return (
    <div
      className={cn(
        "group flex flex-col items-center gap-3 rounded-xl border border-border bg-card p-5 transition-smooth",
        !editMode && "cursor-pointer hover:border-primary/50 hover:shadow-card-hover"
      )}
      onClick={!editMode ? onOpen : undefined}
    >
      {avatar}
      {nameBlock}
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Film className="h-3 w-3" />
        {cluster.videoIds.length} videos
        <span className="mx-1">·</span>
        {cluster.faceCount} faces
      </div>
      {conflict && (
        <RenameMergeConfirmDialog
          source={cluster}
          targets={conflict.targets}
          newName={conflict.name}
          onClose={() => setConflict(null)}
          onRenameOnly={async () => {
            await renameFaceCluster(cluster.id, conflict.name)
            setConflict(null)
          }}
          onMerge={async target => {
            await mergeFaceClusters(cluster.id, target.id)
            setConflict(null)
          }}
        />
      )}
    </div>
  )
}
