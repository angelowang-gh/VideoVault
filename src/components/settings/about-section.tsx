import { useEffect, useState } from 'react'
import { Download, Info, Loader2 } from 'lucide-react'
import { api, isLocalClient } from '@/lib/api'
import { useI18n } from '@/lib/i18n'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toast'
import type { AboutInfo, UpdateCheckResult } from '@/lib/types'

// Read-only identity of the running build. Operators use it to answer "which
// version is this?" without opening a terminal; nothing here is editable and
// nothing leaves the machine.
function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}min`
  return `${minutes}min`
}

export function AboutSection() {
  const { t } = useI18n()
  const [about, setAbout] = useState<AboutInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null)
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false)

  useEffect(() => {
    api.getAbout().then(setAbout).catch(err => setError((err as Error).message))
  }, [])

  // Manual only: the About panel never polls, so a machine without outbound
  // access (or a user who prefers it) is not contacted unless the button is
  // pressed.
  const runUpdateCheck = async () => {
    setChecking(true)
    try {
      setUpdate(await api.checkForUpdate())
    } catch (err) {
      setUpdate({
        enabled: true, current: about?.version ?? '', latest: null,
        updateAvailable: false, url: null, checkedAt: null, error: (err as Error).message,
      })
    } finally {
      setChecking(false)
    }
  }

  // Host-only on the server; the button is hidden on a LAN session so it does
  // not turn into a guaranteed 403.
  const downloadDiagnostics = async () => {
    setDiagnosticsBusy(true)
    try {
      await api.exportDiagnostics()
      toast(t('about.diagnosticsSaved'), 'success')
    } catch {
      toast(t('about.diagnosticsFailed'), 'error')
    } finally {
      setDiagnosticsBusy(false)
    }
  }

  const rows: Array<{ label: string; value: string }> = []
  if (about) {
    rows.push({ label: t('about.version'), value: about.version })
    rows.push({
      label: t('about.build'),
      value: about.build
        ? `${about.build.commit} · ${about.build.builtAt}`
        : t('about.sourceCheckout'),
    })
    rows.push({
      label: t('about.runtime'),
      value: `${about.runtime.node} · ${about.runtime.platform}/${about.runtime.arch}`,
    })
    rows.push({ label: t('about.uptime'), value: formatUptime(about.uptimeSeconds) })
  }

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Info className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">{t('about.title')}</h3>
      </div>
      <p className="mb-4 text-xs text-muted-foreground">{t('about.description')}</p>

      {error ? (
        <p className="text-xs text-destructive">{t('about.failed')}</p>
      ) : !about ? (
        <p className="text-xs text-muted-foreground">{t('about.loading')}</p>
      ) : (
        <dl className="grid gap-x-6 gap-y-2 rounded-lg border border-border bg-surface/60 p-4 text-xs sm:grid-cols-2">
          {rows.map(row => (
            <div key={row.label} className="flex min-w-0 items-baseline justify-between gap-3">
              <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
              <dd className="truncate text-right font-medium text-foreground" title={row.value}>{row.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {about && (isLocalClient || about.updateCheck) && (
        <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
          {isLocalClient && (
            <Button variant="outline" size="sm" disabled={diagnosticsBusy} onClick={() => void downloadDiagnostics()}>
              {diagnosticsBusy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1 h-3.5 w-3.5" />}
              {diagnosticsBusy ? t('about.diagnosticsBusy') : t('about.diagnostics')}
            </Button>
          )}
          {about.updateCheck && (
            <>
              <Button variant="outline" size="sm" onClick={runUpdateCheck} disabled={checking}>
                {checking ? t('about.checking') : t('about.checkForUpdates')}
              </Button>
              {update && !update.error && (update.updateAvailable ? (
                <span className="text-foreground">
                  {t('about.updateAvailable')} v{update.latest}
                  {update.url && (
                    <a
                      className="ml-1 text-primary underline-offset-4 hover:underline"
                      href={update.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t('about.openRelease')}
                    </a>
                  )}
                </span>
              ) : (
                <span className="text-muted-foreground">{t('about.upToDate')}</span>
              ))}
              {update?.error && <span className="text-muted-foreground">{t('about.updateUnavailable')}</span>}
            </>
          )}
        </div>
      )}
    </section>
  )
}
