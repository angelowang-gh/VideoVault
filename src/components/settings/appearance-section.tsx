import { Languages, Monitor, Moon, Sun } from 'lucide-react'
import { useI18n, type LanguagePreference } from '@/lib/i18n'
import { useTheme, type ThemePreference } from '@/lib/theme'
import { cn } from '@/lib/utils'

// Browser-local preferences: theme and interface language. Placed in Settings
// so the choice is discoverable, but nothing here touches the server.
export function AppearanceSection() {
  const { preference: theme, setPreference: setTheme } = useTheme()
  const { preference: language, setPreference: setLanguage, t } = useI18n()

  const themeOptions: Array<{ value: ThemePreference; label: string; icon: React.ElementType }> = [
    { value: 'system', label: t('appearance.system'), icon: Monitor },
    { value: 'dark', label: t('appearance.dark'), icon: Moon },
    { value: 'light', label: t('appearance.light'), icon: Sun },
  ]
  const languageOptions: Array<{ value: LanguagePreference; label: string }> = [
    { value: 'system', label: t('appearance.system') },
    { value: 'en', label: t('appearance.english') },
    { value: 'zh', label: t('appearance.chinese') },
  ]

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Sun className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">{t('appearance.title')}</h3>
      </div>
      <p className="mb-4 text-xs text-muted-foreground">{t('appearance.description')}</p>

      <div className="space-y-4">
        <div>
          <p className="mb-1.5 text-xs font-medium text-foreground">{t('appearance.theme')}</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label={t('appearance.theme')}>
            {themeOptions.map(option => (
              <button
                key={option.value}
                onClick={() => setTheme(option.value)}
                aria-pressed={theme === option.value}
                className={cn(
                  'flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs transition-smooth',
                  theme === option.value
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-surface text-muted-foreground hover:bg-surface-hover hover:text-foreground',
                )}
              >
                <option.icon className="h-3.5 w-3.5" />
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-foreground">
            <Languages className="h-3.5 w-3.5" />
            {t('appearance.language')}
          </p>
          {/* The range, stated where the choice is made: the label alone
              cannot hold it, and "Beta" invites the question. */}
          <p data-testid="language-coverage" className="mb-2 text-xs text-muted-foreground">{t('appearance.languageNote')}</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label={t('appearance.language')}>
            {languageOptions.map(option => (
              <button
                key={option.value}
                onClick={() => setLanguage(option.value)}
                aria-pressed={language === option.value}
                className={cn(
                  'rounded-lg border px-3 py-1.5 text-xs transition-smooth',
                  language === option.value
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-surface text-muted-foreground hover:bg-surface-hover hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}
