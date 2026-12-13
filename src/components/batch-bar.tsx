import { useMemo, useState } from 'react'
import { useApp, useCatalog, useSelection, useStoreActions } from '@/lib/store'
import { ApiError } from '@/lib/api'
import { api, isLocalClient } from '@/lib/api'
import { CheckSquare, Tag, Star, X, Loader2, FolderInput, Trash2, BookmarkPlus, Sparkles, MonitorPlay } from 'lucide-react'
import { Button } from './ui/button'
import { useConfirm } from './ui/confirm'
import { toast } from './ui/toast'
import { MetaSuggestDialog } from './meta-suggest-dialog'
import { useNativeModal } from '@/lib/use-modal-a11y'
import { useI18n, formatCount } from '@/lib/i18n'
import { isLegacyCodec } from '@/lib/types'
import type { VideoFile, VideoClassification, VideoMeta } from '@/lib/types'

export function BatchActionBar() {
  const { t } = useI18n()
  // The selection workspace reads its own domain plus the reference lists and
  // stable actions. Only `videos` still comes from the merged context (the
  // convert action filters it by codec).
  const selection = useSelection()
  const catalog = useCatalog()
  const {
    setSelectionMode, setSelectedVideoIds, batchUpdateMeta, batchUpdateTags,
    deleteVideos, moveVideos,
  } = useStoreActions()
  const { videos } = useApp()
  const { selectionMode, selectedVideoIds } = selection
  const { tags, countries, scenes, persons, scanPaths } = catalog
  const { confirm, dialog } = useConfirm()
  const [showTagDialog, setShowTagDialog] = useState(false)
  const [showMoveDialog, setShowMoveDialog] = useState(false)
  const [showCollectionDialog, setShowCollectionDialog] = useState(false)
  const [showSuggestDialog, setShowSuggestDialog] = useState(false)
  const [busy, setBusy] = useState(false)

  if (!selectionMode) return null

  const count = selectedVideoIds.length
  // Legacy-codec selection members that the batch converter can actually use.
  const selectedVideos = videos.filter(v => selectedVideoIds.includes(v.id))
  const legacySelected = selectedVideos.filter(v => isLegacyCodec(v.meta.codec))

  const batchConvertLegacy = () => guard(async () => {
    if (legacySelected.length === 0) return
    const ok = await confirm(`Convert ${legacySelected.length} legacy-codec video(s) into browser-playable copies?\nEach source folder receives a "<name> (web).mp4" file (H.264, constant quality). The queue converts one video at a time in the background — large libraries can take hours, and the server must stay running.`)
    if (!ok) return
    const { queued, skipped } = await api.batchConvert(legacySelected.map(v => v.id))
    if (skipped.length > 0) toast(`${queued} queued, ${skipped.length} skipped (${skipped[0].reason}${skipped.length > 1 ? ' …' : ''})`, 'info')
    else toast(`${queued} video(s) queued for conversion`, 'success')
  })
  const guard = async (action: () => Promise<void>) => {
    if (busy || count === 0) return
    setBusy(true)
    try {
      await action()
    } catch (err) {
      // The old try/finally stopped the spinner and said nothing, so a rejected
      // batch write looked exactly like a successful one.
      toast(err instanceof Error ? err.message : t('batch.failed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const applyMeta = (field: keyof VideoClassification, value: unknown, label: string) => guard(async () => {
    const target = value === 0 || value === null ? '' : String(value ?? '')
    // Impact preview: "this overwrites each video's existing value" is true but
    // useless — what the user needs is how many of the selected videos actually
    // carry something else that this will destroy.
    let overwritten = 0
    const lost = new Map<string, number>()
    for (const video of selectedVideos) {
      const current = video.meta[field as keyof VideoMeta]
      if (current === undefined || current === null || current === '' || current === 0) continue
      if (String(current) === target) continue
      overwritten++
      lost.set(String(current), (lost.get(String(current)) ?? 0) + 1)
    }
    const samples = [...lost.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([entry, n]) => `${entry}${field === 'rating' ? '★' : ''} (${n})`)
      .join(', ')
    const impact = overwritten === 0
      // "Carry a different" covers both an empty field and a matching value:
      // telling the user nobody has a country when every video already says
      // China is simply wrong.
      ? `None of the selected videos carry a different ${label}, so nothing is lost.`
      : `${overwritten} of them already carry a different ${label} that this replaces${samples ? `: ${samples}` : ''}.`
    const ok = await confirm(`Set ${label} of ${count} video(s) to "${value || '(clear)'}"?\nThis overwrites each video's existing value.\n${impact}`)
    if (!ok) return
    await batchUpdateMeta(Object.fromEntries(selectedVideoIds.map(id => [id, { [field]: value }])))
    setSelectedVideoIds([])
    setSelectionMode(false)
  })

  const applyDelete = () => guard(async () => {
    const ok = await confirm(`Move ${count} video(s) to the recycle bin?\nThe files leave the disk (restorable from the recycle bin); their ratings, tags, watch history and screenshot caches are cleaned up too.\nFace detections on these videos are removed as well — restoring from the recycle bin brings the file back but not its faces.`)
    if (!ok) return
    let result
    let confirmedPermanent = false
    try {
      result = await deleteVideos(selectedVideoIds)
    } catch (err) {
      // The server refuses a deletion that would overflow the recycle bin —
      // letting Windows pop its own "permanently delete?" dialog mid-request
      // would hang the server and destroy files that were promised restorable.
      // An explicit confirmation keeps the destructive step the user's choice.
      if (!(err instanceof ApiError && err.code === 'recycle-bin-full')) throw err
      const again = await confirm(`The recycle bin cannot hold ${count} video(s).\nDelete them permanently instead, bypassing the recycle bin?\nThe files are destroyed immediately and cannot be restored.`)
      if (!again) return
      result = await deleteVideos(selectedVideoIds, { permanent: true })
      confirmedPermanent = true
    }
    const { deleted, kept, permanentDeleted } = result
    if (deleted.length > 0) {
      toast(confirmedPermanent
        ? `Permanently deleted ${deleted.length} video(s)`
        : `Moved ${deleted.length} video(s) to the recycle bin`, 'success')
    }
    if (!confirmedPermanent && permanentDeleted.length > 0) {
      const names = permanentDeleted.slice(0, 2).map(entry => entry.name).join(', ')
      toast(`${permanentDeleted.length} video(s) were permanently deleted (recycle bin full or auto-evicted): ${names}${permanentDeleted.length > 2 ? ' …' : ''}`, 'error')
    }
    if (kept.length > 0) {
      const reasons = kept.slice(0, 2).map(entry => entry.error).join('; ')
      toast(`${kept.length} video(s) could not be deleted: ${reasons}${kept.length > 2 ? ' …' : ''}`, 'error')
    }
    // Keep the survivors selected so a second attempt is one click away.
    const remaining = kept.map(entry => entry.id)
    setSelectedVideoIds(remaining)
    if (remaining.length === 0) setSelectionMode(false)
  })

  const exit = () => {
    setSelectedVideoIds([])
    setSelectionMode(false)
  }

  return (
    <>
      <div className="fixed bottom-6 left-1/2 z-40 -translate-x-1/2 animate-fade-in">
        {/* One scrollable line on a phone. Wrapped, the dozen actions stacked
            into a column taller than half the screen and covered the very
            cards the user was there to tick. Wide screens still wrap centred. */}
        <div data-testid="batch-bar" className="flex max-w-[calc(100vw-2rem)] flex-nowrap items-center gap-2 overflow-x-auto rounded-xl border border-border bg-card/95 px-4 py-2.5 shadow-card-hover backdrop-blur-sm scrollbar-thin md:flex-wrap md:justify-center md:overflow-visible">
          <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm font-medium text-foreground">
            <CheckSquare className="h-4 w-4 text-primary" />
            {t('batch.selected', { count: formatCount(count) })}
          </span>
          <span className="mx-1 h-5 w-px bg-border" />
          <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={() => setShowTagDialog(true)}>
            <Tag className="h-3.5 w-3.5 mr-1" />
            {t('batch.tags')}
          </Button>
          <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={() => setShowCollectionDialog(true)}>
            <BookmarkPlus className="h-3.5 w-3.5 mr-1" />
            {t('batch.collections')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || count === 0}
            title={t('batch.autoDetectHint')}
            onClick={() => setShowSuggestDialog(true)}
          >
            <Sparkles className="h-3.5 w-3.5 mr-1" />
            {t('batch.autoDetect')}
          </Button>
          {isLocalClient && legacySelected.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy || count === 0}
              title={t('batch.convertHint', { count: formatCount(legacySelected.length) })}
              onClick={() => void batchConvertLegacy()}
            >
              <MonitorPlay className="h-3.5 w-3.5 mr-1" />
              {t('batch.convert')}
            </Button>
          )}
          <div className="flex items-center gap-0.5" title={t('batch.ratingHint')}>
            <Star className="mr-1 h-3.5 w-3.5 text-muted-foreground" />
            {[1, 2, 3, 4, 5].map(i => (
              <button
                key={i}
                disabled={busy || count === 0}
                onClick={() => applyMeta('rating', i, 'rating')}
                className="p-0.5 transition-smooth hover:scale-110 disabled:opacity-40"
              >
                <Star className="h-4 w-4 text-muted-foreground/60 hover:fill-yellow-400 hover:text-yellow-400" />
              </button>
            ))}
            <button
              disabled={busy || count === 0}
              onClick={() => applyMeta('rating', 0, 'rating')}
              title={t('batch.clear')}
              className="ml-0.5 rounded px-1 text-[10px] text-muted-foreground hover:bg-surface-hover hover:text-foreground disabled:opacity-40"
            >
              {t('batch.clear')}
            </button>
          </div>
          <MetaSelect label={t('batch.country')} options={countries} disabled={busy || count === 0} onPick={v => applyMeta('country', v, 'country')} />
          <MetaSelect label={t('batch.scene')} options={scenes} disabled={busy || count === 0} onPick={v => applyMeta('scene', v, 'scene')} />
          <MetaSelect label={t('batch.person')} options={persons} disabled={busy || count === 0} onPick={v => applyMeta('person', v, 'person')} />
          {isLocalClient && (
            <>
              <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={() => setShowMoveDialog(true)}>
                <FolderInput className="h-3.5 w-3.5 mr-1" />
                {t('batch.move')}
              </Button>
              <Button variant="outline" size="sm" disabled={busy || count === 0} onClick={applyDelete} className="text-destructive hover:text-destructive">
                <Trash2 className="h-3.5 w-3.5 mr-1" />
                {t('batch.delete')}
              </Button>
            </>
          )}
          {busy && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
          <span className="mx-1 h-5 w-px bg-border" />
          <button onClick={exit} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground">
            <X className="h-3.5 w-3.5" />
            {t('batch.exit')}
          </button>
        </div>
      </div>

      {showTagDialog && (
        <BatchTagsDialog
          count={count}
          tags={tags}
          selectedVideos={selectedVideos}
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
            const { moved, failed } = await moveVideos(selectedVideoIds, targetPath)
            if (moved.length > 0) {
              toast(`Moved ${moved.length} video(s) to "${targetPath.split(/[/\\]/).filter(Boolean).pop() || targetPath}"`, 'success')
            }
            if (failed.length > 0) {
              const reasons = failed.slice(0, 2).map(entry => entry.error).join('; ')
              toast(`${failed.length} video(s) could not be moved: ${reasons}${failed.length > 2 ? ' …' : ''}`, 'error')
            }
            if (failed.length === 0) setShowMoveDialog(false)
            // Survivors stay selected so a retry does not need re-selecting.
            const remaining = failed.map(entry => entry.id)
            setSelectedVideoIds(remaining)
            if (remaining.length === 0) setSelectionMode(false)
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
  const { collections } = useCatalog()
  const { addToCollection, createCollection } = useStoreActions()
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const dialogRef = useNativeModal()
  const [selectedId, setSelectedId] = useState('')
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    const name = newName.trim()
    if (busy || (!selectedId && !name)) return
    let target = collections.find(c => c.id === selectedId)
    if (name) {
      if (collections.some(c => c.name === name)) {
        toast(t('batch.collection.exists', { name }), 'error')
        return
      }
      const ok = await confirm(`Create collection "${name}" and add ${count} video(s)?`)
      if (!ok) return
      setBusy(true)
      try {
        target = await createCollection(name)
      } catch (err) {
        toast(`Failed to create collection: ${(err as Error).message}`, 'error')
        setBusy(false)
        return
      }
    } else if (target) {
      const ok = await confirm(`Add ${count} video(s) to collection "${target.name}"?\nVideos already in it are skipped; the rest are appended.`)
      if (!ok) return
      setBusy(true)
    }
    if (!target) { setBusy(false); return }
    try {
      await addToCollection(target.id, videoIds)
      toast(`Added ${count} video(s) to collection "${target.name}"`, 'success')
      onDone()
    } catch (err) {
      toast(`Failed to add to collection: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="batch-collection-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="batch-collection-title" className="text-base font-semibold">{t('batch.collection.title')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('batch.collection.description', { count: formatCount(count) })}</p>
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
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">{t('batch.collection.empty')}</p>
          )}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <input
            type="text"
            value={newName}
            onChange={e => { setNewName(e.target.value); if (e.target.value) setSelectedId('') }}
            onKeyDown={e => e.key === 'Enter' && submit()}
            placeholder={t('batch.collection.placeholder')}
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          />
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>{t('confirm.cancel')}</Button>
          <Button disabled={busy || (!selectedId && !newName.trim())} onClick={submit}>
            {busy ? t('batch.apply') : t('batch.collection.add')}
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
  const { t } = useI18n()
  const dialogRef = useNativeModal()
  const moveProgress = useSelection().moveProgress
  const [target, setTarget] = useState('')

  const submit = async () => {
    if (!target) return
    const label = target.split(/[/\\]/).filter(Boolean).pop() || target
    const ok = await confirm(`Move ${count} video(s) to "${label}"?\nName conflicts and videos already in the target folder are skipped.`)
    if (!ok) return
    await onSubmit(target)
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="batch-move-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="batch-move-title" className="text-base font-semibold">{t('batch.move.title')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('batch.move.description', { count: formatCount(count) })}</p>
        {moveProgress && (
          <p className="mt-2 text-xs text-muted-foreground" role="status">
            {moveProgress.current
              ? t('batch.move.progress', { moved: formatCount(moveProgress.movedCount), total: formatCount(moveProgress.total), current: moveProgress.current })
              : t('batch.move.progressNoCurrent', { moved: formatCount(moveProgress.movedCount), total: formatCount(moveProgress.total) })}
          </p>
        )}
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
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">{t('batch.move.empty')}</p>
          )}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>{t('confirm.cancel')}</Button>
          <Button disabled={busy || !target} onClick={submit}>{busy ? t('batch.move.moving') : t('batch.move.button')}</Button>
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
  const { t } = useI18n()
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
      className="h-8 max-w-28 rounded-lg border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none disabled:opacity-40"
    >
      <option value="">{label}…</option>
      <option value="__clear__">{t('batch.metaSelect.clear')}</option>
      {options.map(o => <option key={o} value={o}>{o}</option>)}
    </select>
  )
}

function BatchTagsDialog({ count, tags, selectedVideos, busy, onClose, onSubmit }: {
  count: number
  tags: Array<{ id: string; name: string; color: string }>
  selectedVideos: VideoFile[]
  busy: boolean
  onClose: () => void
  onSubmit: (mode: 'add' | 'replace', tagIds: string[]) => Promise<void>
}) {
  const { confirm, dialog } = useConfirm()
  const { t } = useI18n()
  const dialogRef = useNativeModal()
  const [selected, setSelected] = useState<string[]>([])
  const [mode, setMode] = useState<'add' | 'replace'>('add')

  // Replacing is the destructive mode: everything not ticked is dropped, and
  // the confirm box used to say only "existing tags not selected will be
  // removed". Count what that actually means before the user commits.
  const impact = useMemo(() => {
    if (mode !== 'replace') return null
    const keep = new Set(selected)
    const dropped = new Map<string, number>()
    let affected = 0
    for (const video of selectedVideos) {
      const losing = video.tagIds.filter(id => !keep.has(id))
      if (losing.length === 0) continue
      affected++
      for (const id of losing) dropped.set(id, (dropped.get(id) ?? 0) + 1)
    }
    const top = [...dropped.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([id, n]) => `${tags.find(t => t.id === id)?.name ?? id} (${n})`)
    return { affected, top }
  }, [mode, selected, selectedVideos, tags])

  const toggle = (tagId: string) => {
    setSelected(prev => prev.includes(tagId) ? prev.filter(id => id !== tagId) : [...prev, tagId])
  }

  const submit = async () => {
    const names = tags.filter(t => selected.includes(t.id)).map(t => t.name).join(', ') || '(none)'
    const impactLine = impact
      ? impact.affected === 0
        ? 'None of them carry other tags, so nothing is lost.'
        : `This drops existing tags from ${impact.affected} of them${impact.top.length ? `: ${impact.top.join(', ')}` : ''}.`
      : ''
    const message = mode === 'add'
      ? `Add tags to ${count} video(s): ${names}?`
      : `Replace tags of ${count} video(s) with: ${names}?\n${selected.length === 0 ? 'No tags selected = clear all tags on these videos.' : 'Existing tags not selected will be removed.'}${impactLine ? `\n${impactLine}` : ''}`
    const ok = await confirm(message)
    if (!ok) return
    await onSubmit(mode, selected)
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="batch-tags-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-card-hover backdrop:bg-black/70"
    >
      <div className="p-5" onClick={e => e.stopPropagation()}>
        <h3 id="batch-tags-title" className="text-base font-semibold">{t('batch.tags.title')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('batch.tags.description', { count: formatCount(count) })}</p>
        <fieldset disabled={busy} className="mt-4 flex gap-4">
          <legend className="mb-2 text-xs text-muted-foreground">{t('batch.tags.mode')}</legend>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input type="radio" checked={mode === 'add'} onChange={() => setMode('add')} className="accent-primary" />
            {t('batch.tags.add')}
          </label>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} className="accent-primary" />
            {t('batch.tags.replace')}
          </label>
        </fieldset>
        {impact && (
          <p className="mt-3 rounded-lg border border-border bg-surface-hover/50 p-2.5 text-xs leading-relaxed text-muted-foreground">
            {impact.affected === 0
              ? 'None of the selected videos carry tags that this would drop.'
              : <>Drops existing tags from <span className="font-medium text-foreground">{impact.affected}</span> of the {count} selected video(s){impact.top.length ? <> — most affected: {impact.top.join(', ')}</> : null}.</>}
          </p>
        )}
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
            <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">{t('batch.tags.empty')}</p>
          )}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>{t('confirm.cancel')}</Button>
          <Button disabled={busy} onClick={submit}>{busy ? t('batch.apply') : t('batch.tags.apply')}</Button>
        </div>
      </div>
      {dialog}
    </dialog>
  )
}
