import { useEffect, useId, useRef, useState } from 'react'
import { api } from '@/lib/api'
import { useApp } from '@/lib/store'
import type { PersonNameEvidence, PersonNameSuggestions, VideoFile } from '@/lib/types'
import { Button } from './ui/button'

const sourceLabels: Record<PersonNameEvidence['kind'], string> = {
  filename: 'filename',
  subtitle: 'subtitle',
  providedText: 'provided text',
  manualLabel: 'manual label',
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
      setSaved(result.cluster ? `Saved "${result.person}" and renamed the album you selected.` : `Saved the video's person label as "${result.person}".`)
    } catch (err) {
      setSaveError(`Save failed: ${(err as Error).message}. If the library changed, close and reopen this dialog.`)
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
            <h3 id={titleId} className="text-base font-semibold">Name Candidates · text clues only</h3>
            <p className="mt-1 break-words text-xs text-muted-foreground">{video.name}</p>
          </div>
          <Button ref={closeRef} variant="ghost" size="sm" disabled={saving} onClick={onClose}>Close</Button>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">Candidates come from the filename, same-name SRT/VTT subtitles, manual labels or supplied text. No face recognition — this never proves who is in the screenshots. Nothing is saved until you confirm.</p>
        {!scopeValid ? (
          <p role="alert" className="mt-4 text-sm text-destructive">The library scope changed. Close this dialog and reopen it from the video.</p>
        ) : saved ? (
          <p role="status" className="mt-4 text-sm text-primary">{saved}</p>
        ) : (
          <>
            <fieldset disabled={saving} className="mt-4 space-y-3">
              <label className="block text-xs">
                Supplied subtitle or credits text (optional)
                <textarea
                  value={text}
                  maxLength={20000}
                  onChange={e => { setText(e.target.value); setName(''); setSaveError('') }}
                  placeholder={'e.g. Cast: Alice Smith, Bob Jones\n主演: 张三, 李四'}
                  className="mt-2 min-h-24 w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:border-primary focus-visible:outline-none"
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">Local only — no text or screenshots are uploaded. {text.length} / 20000</p>
                <Button variant="outline" size="sm" disabled={!current} onClick={analyze}>Re-extract candidates</Button>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">Matches known name entries; new names are only taken from explicit credits like "Cast:" or "主演:". Regular dialogue is never guessed as a name.</p>
            </fieldset>

            {!current ? (
              <p role="status" className="my-4 text-sm text-muted-foreground">Reading text clues…</p>
            ) : current.error ? (
              <p role="alert" className="my-4 text-sm text-destructive">Could not load candidates: {current.error}. Re-extract to retry.</p>
            ) : textChanged ? (
              <p role="status" className="my-4 text-sm text-muted-foreground">Text changed — re-extract the candidates.</p>
            ) : current.data && (
              <>
                <p className="mb-2 mt-4 text-xs text-muted-foreground">Read {current.data.scannedSources} source(s) · {current.data.candidates.length} candidate(s)</p>
                {current.data.warnings.map((warning, index) => <p key={index} className="mb-2 break-words text-xs text-muted-foreground">{warning}</p>)}
                {current.data.candidates.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">No explicit name clues. Supply credits text or fill the name manually below; names from other videos are never applied automatically.</p>
                ) : (
                  <fieldset disabled={saving} className="max-h-64 space-y-2 overflow-y-auto scrollbar-thin">
                    <legend className="mb-2 text-xs">Pick a candidate and verify the source text</legend>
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
                    Confirm the name (editable)
                    <input value={name} maxLength={80} onChange={e => { setName(e.target.value); setSaveError('') }} className="mt-2 h-9 w-full rounded-md border border-border bg-background px-3 text-sm focus-visible:border-primary focus-visible:outline-none" />
                  </label>
                  <label className="block text-xs">
                    Also rename a people album (optional, your choice)
                    <select
                      value={target?.id ?? ''}
                      onChange={e => {
                        const cluster = faceClusters.find(c => c.id === e.target.value)
                        setNameTarget(cluster ? { id: cluster.id, name: cluster.name } : null)
                        setSaveError('')
                      }}
                      className="mt-2 h-9 w-full rounded-md border border-border bg-background px-2 text-sm"
                    >
                      <option value="">Do not rename an album — save the video label only</option>
                      {faceClusters.map(c => <option key={c.id} value={c.id}>{c.name} · {c.videoIds.length} video(s) · {c.id.slice(0, 8)}</option>)}
                    </select>
                  </label>
                  {!targetValid && <p role="alert" className="text-xs text-destructive">The selected album changed — pick again.</p>}
                  <p className="break-words text-xs leading-relaxed text-muted-foreground">
                    After confirming, this video&apos;s person label {expectedPerson.current ? `changes from "${expectedPerson.current}" to` : 'becomes'} "{name.trim() || '(none)'}".
                    {target ? `Album "${target.name}" is also renamed; all its history (including unloaded folders) shares the name. Albums are not merged and faces are not reassigned.` : 'No people album is modified.'}
                  </p>
                </fieldset>
              </>
            )}
            {saveError && <p role="alert" className="mt-3 break-words text-sm text-destructive">{saveError}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
              <Button disabled={saving || !current?.data || textChanged || !name.trim() || !targetValid} onClick={confirm}>{saving ? 'Saving…' : 'Confirm & save'}</Button>
            </div>
          </>
        )}
      </div>
    </dialog>
  )
}
