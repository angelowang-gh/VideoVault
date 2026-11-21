import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'

// Grouped navigation for the settings panel: the left rail (hidden on small
// screens) tracks the scrolled section and click-scrolls to one. Groups are
// purely presentational — ids stay flat for the observer. Labels are dictionary
// keys so switching the language re-renders the whole rail.
const SETTINGS_NAV: Array<{ groupKey: string; items: Array<{ id: string; labelKey: string }> }> = [
  {
    groupKey: 'settings.group.overview',
    items: [
      { id: 'stats', labelKey: 'settings.nav.stats' },
      { id: 'appearance', labelKey: 'settings.nav.appearance' },
      { id: 'about', labelKey: 'settings.nav.about' },
    ],
  },
  {
    groupKey: 'settings.group.data',
    items: [
      { id: 'backup', labelKey: 'settings.nav.backup' },
      { id: 'caches', labelKey: 'settings.nav.caches' },
      { id: 'dlna', labelKey: 'settings.nav.dlna' },
      { id: 'offline', labelKey: 'settings.nav.offline' },
      { id: 'access', labelKey: 'settings.nav.access' },
      { id: 'transcoding', labelKey: 'settings.nav.transcoding' },
      { id: 'orphans', labelKey: 'settings.nav.orphans' },
    ],
  },
  {
    groupKey: 'settings.group.library',
    items: [
      { id: 'folders', labelKey: 'settings.nav.folders' },
      { id: 'faces', labelKey: 'settings.nav.faces' },
      { id: 'countries', labelKey: 'settings.nav.countries' },
      { id: 'scenes', labelKey: 'settings.nav.scenes' },
      { id: 'persons', labelKey: 'settings.nav.persons' },
    ],
  },
]

export const SETTINGS_SECTION_IDS = SETTINGS_NAV.flatMap(group => group.items.map(item => `settings-${item.id}`))

export function SettingsNav({ active, onJump }: { active: string; onJump: (id: string) => void }) {
  const { t } = useI18n()
  return (
    <nav className="hidden w-48 shrink-0 overflow-y-auto scrollbar-thin border-r border-border p-3 md:block">
      {SETTINGS_NAV.map(group => (
        <div key={group.groupKey} className="mb-3">
          <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/70">{t(group.groupKey)}</p>
          {group.items.map(item => (
            <button
              key={item.id}
              onClick={() => onJump(item.id)}
              className={cn(
                'block w-full truncate rounded-md px-2 py-1.5 text-left text-xs transition-smooth',
                active === item.id ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground',
              )}
            >
              {t(item.labelKey)}
            </button>
          ))}
        </div>
      ))}
    </nav>
  )
}

// Anchor wrapper for one settings section: carries the id the nav scrolls to.
export function NavSection({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <div id={`settings-${id}`} className="scroll-mt-4">
      {children}
    </div>
  )
}
