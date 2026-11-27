import { Film, Users, Tag, ListVideo, Trash2, Equal, Recycle, History, Settings, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { isLocalClient, canManage } from '@/lib/api'
import { useI18n } from '@/lib/i18n'
import { DuplicateControls } from './duplicate-controls'

// --- Main area tabs ---
export type MainTab = 'videos' | 'people' | 'tags' | 'collections' | 'history' | 'duplicates' | 'cleanup' | 'trash' | 'settings'

export function MainTabs({ tab, onChange, showSettings, onCloseSettings, trashCount }: {
  tab: MainTab
  onChange: (t: MainTab) => void
  showSettings: boolean
  onCloseSettings: () => void
  trashCount: number
}) {
  const { t } = useI18n()
  return (
    <div className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-background px-3 [container-type:inline-size]">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {(['videos', 'people', 'tags', 'collections', 'history', ...(isLocalClient && canManage() ? ['duplicates', 'cleanup'] as const : []), ...(trashCount > 0 ? ['trash'] as const : [])] as const).map(tabId => (
          <button
            key={tabId}
            title={t(`nav.${tabId}`)}
            aria-label={t(`nav.${tabId}`)}
            onClick={() => onChange(tabId)}
            className={cn(
              "flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm capitalize transition-smooth",
              tab === tabId
                ? "bg-surface font-medium text-foreground"
                : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            {tabId === 'videos' ? <Film className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'people' ? <Users className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'tags' ? <Tag className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'collections' ? <ListVideo className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'trash' ? <Trash2 className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'duplicates' ? <Equal className="h-3.5 w-3.5 shrink-0" />
              : tabId === 'cleanup' ? <Recycle className="h-3.5 w-3.5 shrink-0" />
              : <History className="h-3.5 w-3.5 shrink-0" />}
            <span className="truncate [@container(max-width:480px)]:hidden">{t(`nav.${tabId}`)}</span>
          </button>
        ))}
        {showSettings && (
          <button
            aria-label={t('nav.settings')}
            title={t('nav.settings')}
            onClick={() => onChange('settings')}
            className={cn(
              "group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm capitalize transition-smooth",
              tab === 'settings'
                ? "bg-surface font-medium text-foreground"
                : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            <Settings className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate [@container(max-width:480px)]:hidden">{t('nav.settings')}</span>
            <span
              role="button"
              title="Close settings"
              onClick={e => { e.stopPropagation(); onCloseSettings() }}
              className="ml-0.5 shrink-0 rounded p-0.5 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </span>
          </button>
        )}
      </div>
      <DuplicateControls />
    </div>
  )
}
