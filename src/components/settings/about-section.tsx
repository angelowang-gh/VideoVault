import { useEffect, useState } from 'react'
import { Info } from 'lucide-react'
import { api } from '@/lib/api'
import { useI18n } from '@/lib/i18n'
import type { AboutInfo } from '@/lib/types'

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

  useEffect(() => {
    api.getAbout().then(setAbout).catch(err => setError((err as Error).message))
  }, [])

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
    </section>
  )
}
