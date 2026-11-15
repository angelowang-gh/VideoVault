import { useRef, useState } from 'react'
import { useApp } from '@/lib/store'
import { api, isLocalClient } from '@/lib/api'
import { DatabaseBackup, Download, Upload, Loader2 } from 'lucide-react'
import { Button } from '../ui/button'
import { useConfirm } from '../ui/confirm'
import { formatFileSize } from '@/lib/utils'
import { toast } from '../ui/toast'

export function BackupSection() {
  const { refreshVideos, refreshTags, refreshCountries, refreshScenes, refreshPersons, refreshFaces } = useApp()
  const { confirm, dialog } = useConfirm()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'export' | 'import' | null>(null)

  const handleExport = async () => {
    setBusy('export')
    try {
      const result = await api.exportAppData()
      toast(`Exported ${result.filename} (${formatFileSize(result.size)}) with tags, ratings, face clusters, watch history and scan paths`, 'success')
    } catch (err) {
      toast(`Export failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleImportFile = async (file: File) => {
    const ok = await confirm(`Replace all current data with "${file.name}"?\nThe import replaces tags, ratings, face clusters, watch history and scan paths; the current data is backed up into data/ first.`)
    if (!ok) return
    setBusy('import')
    try {
      const result = await api.importAppData(file)
      await Promise.all([refreshVideos(), refreshTags(), refreshCountries(), refreshScenes(), refreshPersons(), refreshFaces()])
      const counts = result.counts
      const restored = `${counts.tags} tags · ${counts.videos} video metadata entries · ${counts.faces} faces · ${counts.watchRecords} watch records${result.backup ? ` (previous data backed up as ${result.backup})` : ''}`
      if (result.dropped.total > 0) {
        // The server accepted what it could and rejected the rest; reporting a
        // plain success here is exactly the silent loss this import must avoid.
        const sections = Object.entries(result.dropped.bySection)
          .sort((a, b) => b[1] - a[1])
          .map(([section, n]) => `${n} ${section}`)
          .join(', ')
        const sample = result.dropped.details[0]
        toast(`Imported with ${result.dropped.total} row(s) dropped (${sections})${sample ? ` — e.g. ${sample.section} "${sample.key}": ${sample.reason}` : ''}. Check the backup file before relying on it.`, 'error')
        if (result.warning) toast(result.warning, 'error')
        return
      }
      toast(`Imported ${restored}`, 'success')
      if (result.warning) toast(result.warning, 'error')
    } catch (err) {
      toast(`Import failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-2">
        <DatabaseBackup className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Backup & Restore</h3>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground mb-3">
        Exports a JSON file with all data (tags, ratings, face clusters, watch history, scan paths). Importing replaces the current data with the chosen file; a full database backup is written into data/ first. Daily backups keep the most recent 3 copies plus one weekly (7+ days old) snapshot. Thumbnail, screenshot and face image caches are unaffected.
      </p>
      <div className="flex flex-wrap gap-2">
        {isLocalClient ? (
          <>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={handleExport}>
              {busy === 'export' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1 h-3.5 w-3.5" />}
              Export app-data.json
            </Button>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => fileInputRef.current?.click()}>
              {busy === 'import' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Upload className="mr-1 h-3.5 w-3.5" />}
              Import backup
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={e => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void handleImportFile(file)
              }}
            />
          </>
        ) : (
          // Both endpoints replace or dump the whole database, so the server
          // only accepts them from the host; do not offer a button that cannot work.
          <p className="text-xs text-muted-foreground">Export and import run on the host machine.</p>
        )}
      </div>
      {dialog}
    </section>
  )
}
