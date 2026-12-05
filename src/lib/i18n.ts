import { useSyncExternalStore } from 'react'

// A deliberately small dictionary instead of a full i18n framework: the UI is
// already English-only, so this adds a second language and a persisted choice
// without pulling in i18next or a message compiler. Keys that are not in the
// table fall back to the key itself, which keeps an untranslated string visible
// instead of blank.
export type LanguagePreference = 'system' | 'en' | 'zh'
export type ResolvedLanguage = 'en' | 'zh'

const STORAGE_KEY = 'videovault.language'

interface Entry { en: string; zh: string }

const STRINGS: Record<string, Entry> = {
  'nav.videos': { en: 'Videos', zh: '视频' },
  'nav.people': { en: 'People', zh: '人物' },
  'nav.tags': { en: 'Tags', zh: '标签' },
  'nav.collections': { en: 'Collections', zh: '片单' },
  'nav.history': { en: 'History', zh: '历史' },
  'nav.duplicates': { en: 'Duplicates', zh: '重复项' },
  'nav.cleanup': { en: 'Cleanup', zh: '清理' },
  'nav.trash': { en: 'Trash', zh: '回收站' },
  'nav.settings': { en: 'Settings', zh: '设置' },

  'settings.group.overview': { en: 'Overview', zh: '概览' },
  'settings.group.data': { en: 'Data & Storage', zh: '数据与存储' },
  'settings.group.library': { en: 'Library', zh: '媒体库' },
  'settings.nav.stats': { en: 'Library Stats', zh: '媒体库统计' },
  'settings.nav.appearance': { en: 'Appearance & Language', zh: '外观与语言' },
  'settings.nav.about': { en: 'About', zh: '关于' },
  'settings.nav.backup': { en: 'Backup & Restore', zh: '备份与恢复' },
  'settings.nav.caches': { en: 'Derived Caches', zh: '派生缓存' },
  'settings.nav.dlna': { en: 'LAN Sharing (DLNA)', zh: '局域网共享 (DLNA)' },
  'settings.nav.offline': { en: 'Offline Content', zh: '离线内容' },
  'settings.nav.access': { en: 'Access Password', zh: '访问密码' },
  'settings.nav.transcoding': { en: 'Transcoding', zh: '转码' },
  'settings.nav.orphans': { en: 'Orphaned Data', zh: '孤立数据' },
  'settings.nav.folders': { en: 'Video Folders', zh: '视频文件夹' },
  'settings.nav.faces': { en: 'Face People', zh: '人脸人物' },
  'settings.nav.countries': { en: 'Countries', zh: '国家' },
  'settings.nav.scenes': { en: 'Scenes', zh: '场景' },
  'settings.nav.persons': { en: 'Persons', zh: '人物' },

  'appearance.title': { en: 'Appearance & Language', zh: '外观与语言' },
  'appearance.description': {
    en: 'Theme and language are stored in this browser. The theme applies to the whole app; the language covers only the range listed under it.',
    zh: '主题与语言保存在当前浏览器中。主题对整个应用生效；语言只覆盖下方列出的范围。',
  },
  'appearance.theme': { en: 'Theme', zh: '主题' },
  // The entry says what the choice really covers. The dictionary below is the
  // whole truth of it — tabs, the Settings panel, these two sections and the
  // Undo notice — so the label names that range instead of "Language", which
  // promised the entire interface.
  'appearance.language': { en: 'Navigation & settings language (Beta)', zh: '导航与设置语言（测试版）' },
  'appearance.languageNote': {
    en: 'For now this covers the main tabs, the Settings panel (its section names and search box), the Appearance and About sections, and the Undo notice. The library, the player, the lists and every other message stay in English.',
    zh: '目前覆盖范围：主标签页、设置面板（分区名称与搜索框）、「外观与语言」与「关于」两个分区，以及「撤销」提示。媒体库、播放器、各类列表及其余提示仍为英文。',
  },
  'appearance.system': { en: 'Follow system', zh: '跟随系统' },
  'appearance.dark': { en: 'Dark', zh: '暗色' },
  'appearance.light': { en: 'Light', zh: '亮色' },
  'appearance.english': { en: 'English', zh: 'English' },
  'appearance.chinese': { en: '中文', zh: '中文' },

  'about.title': { en: 'About', zh: '关于' },
  'about.description': {
    en: 'Version and runtime of this install. The same numbers appear in the startup log; nothing is sent anywhere.',
    zh: '当前安装的版本与运行环境。相同信息也会出现在启动日志里，不会上传到任何地方。',
  },
  'about.version': { en: 'Version', zh: '版本' },
  'about.build': { en: 'Build', zh: '构建' },
  'about.runtime': { en: 'Runtime', zh: '运行环境' },
  'about.uptime': { en: 'Uptime', zh: '已运行' },
  'about.sourceCheckout': { en: 'source checkout (no build manifest)', zh: '源码检出（无构建清单）' },
  'about.loading': { en: 'Loading…', zh: '加载中…' },
  'about.failed': { en: 'Could not read the build information.', zh: '无法读取构建信息。' },
  'about.checkForUpdates': { en: 'Check for updates', zh: '检查更新' },
  'about.checking': { en: 'Checking…', zh: '检查中…' },
  'about.upToDate': { en: 'You are on the latest release.', zh: '当前已是最新版本。' },
  'about.updateAvailable': { en: 'New release available:', zh: '有新版本可用：' },
  'about.openRelease': { en: 'Open release page', zh: '打开发布页' },
  'about.diagnostics': { en: 'Download diagnostics', zh: '导出诊断包' },
  'about.diagnosticsBusy': { en: 'Preparing…', zh: '正在打包…' },
  'about.diagnosticsSaved': { en: 'Diagnostics file saved.', zh: '诊断包已保存。' },
  'about.diagnosticsFailed': { en: 'Could not export diagnostics.', zh: '诊断包导出失败。' },
  'about.updateUnavailable': {
    en: 'Could not reach the release server. Try again later.',
    zh: '无法连接发布服务器，请稍后再试。',
  },
  'settings.group.common': { en: 'Common', zh: '常用' },
  'settings.group.advanced': { en: 'Advanced', zh: '高级' },
  'settings.search.placeholder': { en: 'Search settings', zh: '搜索设置' },
  'settings.search.clear': { en: 'Clear search', zh: '清除搜索' },
  'settings.search.noResults': { en: 'No matching settings', zh: '没有匹配的设置项' },
  'settings.search.results': { en: '{count} match(es)', zh: '{count} 个匹配' },
  // The phone sheet that stands in for the settings rail.
  'settings.section.title': { en: 'Settings sections', zh: '设置分区' },
  'settings.section.current': { en: 'Section: {label}', zh: '分区：{label}' },
  'settings.section.close': { en: 'Close the section list', zh: '关闭分区列表' },
  'toast.undo': { en: 'Undo', zh: '撤销' },
  'toast.undoDone': { en: 'Undone.', zh: '已撤销。' },
  'toast.slowRecycle': {
    en: 'Still working — a large recycle bin can take a while to answer',
    zh: '仍在处理：回收站条目很多时，响应会比较慢',
  },
}

const listeners = new Set<() => void>()
let preference: LanguagePreference = readPreference()

function readPreference(): LanguagePreference {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'en' || stored === 'zh' || stored === 'system') return stored
  } catch { /* private mode */ }
  return 'system'
}

function systemLanguage(): ResolvedLanguage {
  try {
    return (navigator.language || 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en'
  } catch { return 'en' }
}

export function resolveLanguage(): ResolvedLanguage {
  return preference === 'system' ? systemLanguage() : preference
}

function applyDocumentLanguage(): void {
  try { document.documentElement.lang = resolveLanguage() } catch { /* non-browser */ }
}

export function getLanguagePreference(): LanguagePreference {
  return preference
}

export function setLanguagePreference(next: LanguagePreference): void {
  preference = next
  try { localStorage.setItem(STORAGE_KEY, next) } catch { /* private mode */ }
  applyDocumentLanguage()
  for (const listener of listeners) listener()
}

export function t(key: string, vars?: Record<string, string | number>): string {
  const entry = STRINGS[key]
  let text = entry ? entry[resolveLanguage()] : key
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replace(new RegExp(`\\{${name}\\}`, 'g'), String(value))
    }
  }
  return text
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// The hook re-renders every consumer when the language changes; components do
// not need a provider, which keeps the i18n layer out of the app shell wiring.
export function useI18n() {
  const language = useSyncExternalStore(subscribe, resolveLanguage, () => 'en' as const)
  const pref = useSyncExternalStore(subscribe, getLanguagePreference, () => 'system' as const)
  return {
    language,
    preference: pref,
    setPreference: setLanguagePreference,
    t,
  }
}

// Before the first render (and before React hydrates anything), line the
// document language up with the stored preference.
applyDocumentLanguage()
