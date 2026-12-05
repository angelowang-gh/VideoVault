import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, ChevronsUpDown, Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'

// Navigation for the settings panel, split into two tiers.
//
// Common: what a new user needs in the first minute (where the videos are,
// what it looks like, who can open it, what version this is). Advanced:
// everything that is either maintenance (backups, caches, orphans) or a
// feature with its own page (faces, classification lists, transcoding). The
// default view shows Common only, so the rail is short and the page below it
// is short too — the modal renders just the visible tier. "Advanced settings"
// expands the rest in place; the choice is remembered for the session.
//
// Each section carries keywords (English and Chinese) beyond its label, so
// search finds "password" under Access Password and "缓存" under Derived
// Caches without the label having to say everything.
export type SettingsTier = 'common' | 'advanced'

export interface SettingsSection {
  id: string
  labelKey: string
  tier: SettingsTier
  keywords: string[]
}

const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: 'folders', labelKey: 'settings.nav.folders', tier: 'common', keywords: ['scan', 'path', 'library', 'folder', 'directory', '文件夹', '扫描', '路径'] },
  { id: 'appearance', labelKey: 'settings.nav.appearance', tier: 'common', keywords: ['theme', 'language', 'dark', 'light', '外观', '语言', '主题'] },
  { id: 'access', labelKey: 'settings.nav.access', tier: 'common', keywords: ['password', 'security', 'lan', 'trust', 'login', '密码', '访问', '安全', '局域网'] },
  { id: 'about', labelKey: 'settings.nav.about', tier: 'common', keywords: ['version', 'update', 'build', 'diagnostics', '关于', '版本', '更新'] },

  { id: 'stats', labelKey: 'settings.nav.stats', tier: 'advanced', keywords: ['count', 'size', 'duration', '统计', '容量'] },
  { id: 'backup', labelKey: 'settings.nav.backup', tier: 'advanced', keywords: ['export', 'import', 'restore', 'json', '备份', '恢复', '导出', '导入'] },
  { id: 'caches', labelKey: 'settings.nav.caches', tier: 'advanced', keywords: ['thumbnail', 'hls', 'transcode', 'clear', 'cache', '缓存', '缩略图', '清理'] },
  { id: 'dlna', labelKey: 'settings.nav.dlna', tier: 'advanced', keywords: ['tv', 'cast', 'chromecast', 'share', 'upnp', '投屏', '共享', '电视'] },
  { id: 'offline', labelKey: 'settings.nav.offline', tier: 'advanced', keywords: ['download', 'copy', '离线', '下载'] },
  { id: 'transcoding', labelKey: 'settings.nav.transcoding', tier: 'advanced', keywords: ['encoder', 'h264', 'hevc', 'hardware', 'gpu', '转码', '编码', '硬件'] },
  { id: 'orphans', labelKey: 'settings.nav.orphans', tier: 'advanced', keywords: ['clean', 'unused', 'orphan', '孤立', '清理'] },
  { id: 'faces', labelKey: 'settings.nav.faces', tier: 'advanced', keywords: ['face', 'people', 'cluster', 'merge', '人脸', '人物', '合并'] },
  { id: 'countries', labelKey: 'settings.nav.countries', tier: 'advanced', keywords: ['country', 'region', 'list', '国家', '地区'] },
  { id: 'scenes', labelKey: 'settings.nav.scenes', tier: 'advanced', keywords: ['scene', 'category', 'list', '场景', '分类'] },
  { id: 'persons', labelKey: 'settings.nav.persons', tier: 'advanced', keywords: ['person', 'character', 'list', '人物', '角色'] },
]

export const SETTINGS_SECTION_IDS = SETTINGS_SECTIONS.map(section => `settings-${section.id}`)
export const COMMON_SECTION_IDS = SETTINGS_SECTIONS.filter(s => s.tier === 'common').map(s => s.id)

export function sectionById(id: string): SettingsSection | undefined {
  return SETTINGS_SECTIONS.find(section => section.id === id)
}

// Lower-cased, whitespace-tolerant match against the label and the keywords.
export function sectionMatches(section: SettingsSection, label: string, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  if (label.toLowerCase().includes(needle)) return true
  return section.keywords.some(keyword => keyword.toLowerCase().includes(needle))
}

// The Advanced disclosure is remembered across sessions. The modal owns the
// tier (it decides what to mount), so it reads and writes this; the key lives
// here next to the registry.
export const ADVANCED_OPEN_KEY = 'videovault:settings-advanced-open'

export function readAdvancedOpen(): boolean {
  try { return localStorage.getItem(ADVANCED_OPEN_KEY) === '1' } catch { return false }
}

export function writeAdvancedOpen(open: boolean): void {
  try { localStorage.setItem(ADVANCED_OPEN_KEY, open ? '1' : '0') } catch { /* storage refused — session only */ }
}

export function SettingsNav({ active, onJump, visibleIds, advancedOpen, onToggleAdvanced, onSearch }: {
  active: string
  onJump: (id: string) => void
  // Sections the modal actually rendered this pass (a tier, or the search
  // result). The rail lists exactly these, so it never points at a section
  // that is not on the page.
  visibleIds: string[]
  // Controlled by the modal: the Advanced disclosure and the page it sits on
  // must describe the same state, so the toggle is lifted rather than local.
  advancedOpen: boolean
  onToggleAdvanced: () => void
  // Reports the sections matching the current query; the modal re-renders
  // from this list, so the rail and the page stay in step while searching.
  onSearch?: (matchingIds: string[] | null) => void
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  // A phone has no room for the rail (it is not rendered under md), so the
  // sections are picked from a sheet there instead. It is the same list —
  // the same tiers, disclosure and search — and picking closes it.
  const [sheetOpen, setSheetOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)

  const searching = query.trim() !== ''
  const matches = SETTINGS_SECTIONS.filter(section => sectionMatches(section, t(section.labelKey), query))
  const listed = searching
    ? matches
    : SETTINGS_SECTIONS.filter(section => visibleIds.includes(section.id))
  const common = listed.filter(section => section.tier === 'common')
  const advanced = listed.filter(section => section.tier === 'advanced')

  const changeQuery = (next: string) => {
    setQuery(next)
    const needle = next.trim()
    onSearch?.(needle ? SETTINGS_SECTIONS.filter(s => sectionMatches(s, t(s.labelKey), needle)).map(s => s.id) : null)
  }

  const pick = (id: string) => {
    onJump(id)
    setSheetOpen(false)
  }

  const item = (section: SettingsSection, onPick: (id: string) => void) => (
    <button
      key={section.id}
      onClick={() => onPick(section.id)}
      aria-current={active === section.id ? 'true' : undefined}
      className={cn(
        'block w-full truncate rounded-md px-2 py-1.5 text-left text-xs transition-smooth',
        active === section.id ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground',
      )}
    >
      {t(section.labelKey)}
    </button>
  )

  const searchBox = () => (
    <div className="relative mb-3">
      <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
      <input
        type="search"
        value={query}
        onChange={event => changeQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Escape' && query) { event.stopPropagation(); changeQuery('') } }}
        placeholder={t('settings.search.placeholder')}
        aria-label={t('settings.search.placeholder')}
        className="w-full rounded-md border border-border bg-background py-1.5 pl-7 pr-7 text-xs text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-1 focus:ring-primary"
      />
      {query && (
        <button
          onClick={() => changeQuery('')}
          aria-label={t('settings.search.clear')}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  )

  const listing = (onPick: (id: string) => void) => searching ? (
    matches.length === 0 ? (
      <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('settings.search.noResults')}</p>
    ) : (
      <>
        <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/70">
          {t('settings.search.results', { count: matches.length })}
        </p>
        {common.map(section => item(section, onPick))}
        {advanced.map(section => item(section, onPick))}
      </>
    )
  ) : (
    <>
      <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/70">{t('settings.group.common')}</p>
      {common.map(section => item(section, onPick))}
      <button
        onClick={onToggleAdvanced}
        aria-expanded={advancedOpen}
        className="mb-1 mt-3 flex w-full items-center gap-1 rounded-md px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/70 hover:text-foreground"
      >
        {advancedOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
        {t('settings.group.advanced')}
      </button>
      {advancedOpen && advanced.map(section => item(section, onPick))}
    </>
  )

  // The sheet opens on the section the page is showing, and hands focus back
  // to the bar when it closes (the bar then names the section just picked).
  useEffect(() => {
    if (!sheetOpen) return
    sheetRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.focus()
    const bar = triggerRef.current
    return () => { bar?.focus() }
  }, [sheetOpen])

  return (
    <>
      <nav className="hidden w-48 shrink-0 overflow-y-auto scrollbar-thin border-r border-border p-3 md:block">
        {searchBox()}
        {listing(onJump)}
      </nav>

      {/* Phones: the bar names the section on the page and opens the sheet. */}
      <div className="shrink-0 border-b border-border bg-background px-4 py-2 md:hidden">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setSheetOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          aria-label={t('settings.section.current', { label: t(sectionById(active)?.labelKey ?? '') })}
          className="flex w-full items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-left text-sm transition-smooth hover:bg-surface-hover"
        >
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{t(sectionById(active)?.labelKey ?? '')}</span>
          <ChevronsUpDown className="h-4 w-4 shrink-0 text-muted-foreground" />
        </button>
      </div>
      {sheetOpen && (
        <div className="fixed inset-0 z-[60] md:hidden">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setSheetOpen(false)} aria-hidden="true" />
          <div
            ref={sheetRef}
            role="dialog"
            aria-modal="true"
            aria-label={t('settings.section.title')}
            // Escape closes the sheet, and stops there: the settings panel
            // behind it must not read it as its own dismissal.
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setSheetOpen(false) } }}
            className="absolute inset-x-0 bottom-0 max-h-[75vh] overflow-y-auto rounded-t-xl border-t border-border bg-background p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-card-hover"
          >
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-foreground">{t('settings.section.title')}</h2>
              <button
                type="button"
                onClick={() => setSheetOpen(false)}
                aria-label={t('settings.section.close')}
                title={t('settings.section.close')}
                className="rounded-md p-1.5 text-muted-foreground transition-smooth hover:bg-surface-hover hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {searchBox()}
            {listing(pick)}
          </div>
        </div>
      )}
    </>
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
