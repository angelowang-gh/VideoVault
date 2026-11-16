import { cn } from '@/lib/utils'

// Grouped navigation for the settings panel: the left rail (hidden on small
// screens) tracks the scrolled section and click-scrolls to one. Groups are
// purely presentational — ids stay flat for the observer.
const SETTINGS_NAV: Array<{ group: string; items: Array<{ id: string; label: string }> }> = [
  {
    group: 'Overview',
    items: [{ id: 'stats', label: 'Library Stats' }],
  },
  {
    group: 'Data & Storage',
    items: [
      { id: 'backup', label: 'Backup & Restore' },
      { id: 'caches', label: 'Derived Caches' },
      { id: 'dlna', label: 'LAN Sharing (DLNA)' },
      { id: 'offline', label: 'Offline Content' },
      { id: 'access', label: 'Access Password' },
      { id: 'transcoding', label: 'Transcoding' },
      { id: 'orphans', label: 'Orphaned Data' },
    ],
  },
  {
    group: 'Library',
    items: [
      { id: 'folders', label: 'Video Folders' },
      { id: 'faces', label: 'Face People' },
      { id: 'countries', label: 'Countries' },
      { id: 'scenes', label: 'Scenes' },
      { id: 'persons', label: 'Persons' },
    ],
  },
]

export const SETTINGS_SECTION_IDS = SETTINGS_NAV.flatMap(group => group.items.map(item => `settings-${item.id}`))

export function SettingsNav({ active, onJump }: { active: string; onJump: (id: string) => void }) {
  return (
    <nav className="hidden w-48 shrink-0 overflow-y-auto scrollbar-thin border-r border-border p-3 md:block">
      {SETTINGS_NAV.map(group => (
        <div key={group.group} className="mb-3">
          <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/70">{group.group}</p>
          {group.items.map(item => (
            <button
              key={item.id}
              onClick={() => onJump(item.id)}
              className={cn(
                'block w-full truncate rounded-md px-2 py-1.5 text-left text-xs transition-smooth',
                active === item.id ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground',
              )}
            >
              {item.label}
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
