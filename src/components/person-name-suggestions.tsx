import { useEffect, useId, useRef, useState } from 'react'
import { api } from '@/lib/api'
import { useApp } from '@/lib/store'
import type { PersonNameEvidence, PersonNameSuggestions, VideoFile } from '@/lib/types'
import { Button } from './ui/button'

const sourceLabels: Record<PersonNameEvidence['kind'], string> = {
  filename: '文件名',
  subtitle: '字幕',
  providedText: '补充文字',
  manualLabel: '人工标签',
}

export function PersonNameSuggestionsDialog({ video, onClose }: { video: VideoFile; onClose: () => void }) {
  const { videos, scanPaths, faceClusters, confirmPersonName } = useApp()
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  const openedPaths = useRef(scanPaths)
  const expectedPerson = useRef(video.meta.person || '')
  const [text, setText] = useState('')
  const [request, setRequest] = useState({ text: '', revision: 0 })
  const [result, setResult] = useState<{
    request: typeof request
    paths: string[]
    data?: PersonNameSuggestions
    error?: string
  } | null>(null)
  const [name, setName] = useState('')
  const [target, setNameTarget] = useState<{ id: string; name: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saved, setSaved] = useState('')
  const scopeValid = scanPaths === openedPaths.current && videos.some(v => v.id === video.id)
  const current = result?.request === request && result.paths === scanPaths ? result : null
  const textChanged = text !== request.text
  const targetValid = !target || faceClusters.some(c => c.id === target.id && c.name === target.name)

  useEffect(() => {
    const dialog = dialogRef.current!
    const opener = document.activeElement as HTMLElement | null
    dialog.showModal()
    closeRef.current?.focus()
    return () => {
      dialog.close()
      opener?.focus()
    }
  }, [])

  useEffect(() => {
    if (!scopeValid) return
    let cancelled = false
    api.getPersonNameSuggestions(video.id, request.text)
      .then(data => { if (!cancelled) setResult({ request, paths: scanPaths, data }) })
      .catch(err => { if (!cancelled) setResult({ request, paths: scanPaths, error: (err as Error).message }) })
    return () => { cancelled = true }
  }, [video.id, scanPaths, request, scopeValid])

  const analyze = () => {
    setName('')
    setSaveError('')
    setRequest(previous => ({ text, revision: previous.revision + 1 }))
  }

  const confirm = async () => {
    if (submitting.current || saved || !scopeValid || !current?.data || textChanged || !name.trim() || !targetValid) return
    submitting.current = true
    setSaving(true)
    setSaveError('')
    try {
      const result = await confirmPersonName(video.id, {
        name: name.trim(),
        expectedPerson: expectedPerson.current,
        ...(target ? { clusterId: target.id, expectedClusterName: target.name } : {}),
      })
      setSaved(result.cluster ? `已保存「${result.person}」，并重命名你选择的人物专辑。` : `已保存视频人物标签「${result.person}」。`)
    } catch (err) {
      setSaveError(`保存失败：${(err as Error).message}。若资料已变化，请关闭后重新打开。`)
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={e => { e.preventDefault(); e.stopPropagation(); if (!submitting.current) onClose() }}
      onKeyDown={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget && !submitting.current) onClose() }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 id={titleId} className="text-base font-semibold">候选姓名 · 仅文字线索</h3>
            <p className="mt-1 break-words text-xs text-muted-foreground">{video.name}</p>
          </div>
          <Button ref={closeRef} variant="ghost" size="sm" disabled={saving} onClick={onClose}>关闭</Button>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">候选来自文件名、同名 SRT/VTT 字幕、人工标签或补充文字，不识别人脸，也不证明截图人物的身份。只有点击确认才会保存。</p>
        {!scopeValid ? (
          <p role="alert" className="mt-4 text-sm text-destructive">资料库范围已变化，请关闭后从当前视频重新打开。</p>
        ) : saved ? (
          <p role="status" className="mt-4 text-sm text-primary">{saved}</p>
        ) : (
          <>
            <fieldset disabled={saving} className="mt-4 space-y-3">
              <label className="block text-xs">
                补充字幕或片尾演员表文字（可选）
                <textarea
                  value={text}
                  maxLength={20000}
                  onChange={e => { setText(e.target.value); setName(''); setSaveError('') }}
                  placeholder={'例如：主演：张三、李四\nCast: Alice Smith, Bob Jones'}
                  className="mt-2 min-h-24 w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm focus:border-primary focus:outline-none"
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">仅本地处理，不上传文字或截图。{text.length} / 20000</p>
                <Button variant="outline" size="sm" disabled={!current} onClick={analyze}>重新提取候选</Button>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">匹配已有姓名词条；新名字只从“主演：”“演员：”“Cast:”等明确标注提取。普通对白不会被直接猜成人名。</p>
            </fieldset>

            {!current ? (
              <p role="status" className="my-4 text-sm text-muted-foreground">正在读取文字线索…</p>
            ) : current.error ? (
              <p role="alert" className="my-4 text-sm text-destructive">无法获取候选：{current.error}，请重新提取。</p>
            ) : textChanged ? (
              <p role="status" className="my-4 text-sm text-muted-foreground">文字已更改，请重新提取候选。</p>
            ) : current.data && (
              <>
                <p className="mb-2 mt-4 text-xs text-muted-foreground">已读取 {current.data.scannedSources} 个文字来源 · {current.data.candidates.length} 个候选</p>
                {current.data.warnings.map((warning, index) => <p key={index} className="mb-2 break-words text-xs text-muted-foreground">{warning}</p>)}
                {current.data.candidates.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">暂无明确姓名线索。可补充演员表文字，或在下方手动填写；不会自动套用其他视频的人名。</p>
                ) : (
                  <fieldset disabled={saving} className="max-h-64 space-y-2 overflow-y-auto scrollbar-thin">
                    <legend className="mb-2 text-xs">选择候选并核对原文</legend>
                    {current.data.candidates.map(candidate => (
                      <label key={candidate.name} className="block cursor-pointer rounded-lg border border-border p-3 hover:border-primary">
                        <span className="flex items-center gap-2 text-sm font-medium">
                          <input type="radio" name={titleId} checked={name === candidate.name} onChange={() => { setName(candidate.name); setSaveError('') }} className="accent-primary" />
                          <span className="break-words">{candidate.name}</span>
                        </span>
                        {candidate.evidence.map((evidence, index) => (
                          <span key={index} className="mt-2 block break-words text-xs leading-relaxed text-muted-foreground">
                            {sourceLabels[evidence.kind]} · {evidence.source}
                            <span className="mt-1 block whitespace-pre-wrap">{evidence.excerpt}</span>
                          </span>
                        ))}
                      </label>
                    ))}
                  </fieldset>
                )}
                <fieldset disabled={saving} className="mt-4 space-y-3 border-t border-border pt-4">
                  <label className="block text-xs">
                    确认姓名（可手动修改）
                    <input value={name} maxLength={80} onChange={e => { setName(e.target.value); setSaveError('') }} className="mt-2 h-9 w-full rounded-md border border-border bg-background px-3 text-sm focus:border-primary focus:outline-none" />
                  </label>
                  <label className="block text-xs">
                    同时重命名人物专辑（可选，必须由你选择）
                    <select
                      value={target?.id ?? ''}
                      onChange={e => {
                        const cluster = faceClusters.find(c => c.id === e.target.value)
                        setNameTarget(cluster ? { id: cluster.id, name: cluster.name } : null)
                        setSaveError('')
                      }}
                      className="mt-2 h-9 w-full rounded-md border border-border bg-background px-2 text-sm"
                    >
                      <option value="">不重命名专辑，仅保存视频人物标签</option>
                      {faceClusters.map(c => <option key={c.id} value={c.id}>{c.name} · {c.videoIds.length} 个视频 · {c.id.slice(0, 8)}</option>)}
                    </select>
                  </label>
                  {!targetValid && <p role="alert" className="text-xs text-destructive">所选专辑已变化，请重新选择。</p>}
                  <p className="break-words text-xs leading-relaxed text-muted-foreground">
                    确认后将此视频的人物标签{expectedPerson.current ? `从「${expectedPerson.current}」改为` : '设为'}「{name.trim() || '未选择'}」。
                    {target ? `同时将「${target.name}」专辑重命名；其全部历史记录（含未加载文件夹）共用此名称，不会合并专辑或重新分配人脸。` : '不会修改任何人物专辑。'}
                  </p>
                </fieldset>
              </>
            )}
            {saveError && <p role="alert" className="mt-3 break-words text-sm text-destructive">{saveError}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="outline" disabled={saving} onClick={onClose}>取消</Button>
              <Button disabled={saving || !current?.data || textChanged || !name.trim() || !targetValid} onClick={confirm}>{saving ? '正在保存…' : '确认并保存'}</Button>
            </div>
          </>
        )}
      </div>
    </dialog>
  )
}
