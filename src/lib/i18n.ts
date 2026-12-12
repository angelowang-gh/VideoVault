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

// Exported so scripts/check-i18n.mjs can prove every key an app calls exists
// in both languages. It is the only dictionary in the app.
export const MESSAGES: Record<string, Entry> = {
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
  'appearance.language': { en: 'Navigation, settings & actions language (Beta)', zh: '导航、设置与操作语言（测试版）' },
  'appearance.languageNote': {
    en: 'For now this covers the main tabs, the Settings panel, the Appearance and About sections, the Undo notice, the confirmation buttons, notification dismissals and the batch action bar. The library, the player, the lists and the longer descriptions stay in English.',
    zh: '目前覆盖范围：主标签页、设置面板、「外观与语言」与「关于」两个分区、「撤销」提示、确认框按钮、通知关闭按钮以及批量操作栏。媒体库、播放器、各类列表和较长的说明文字仍为英文。',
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
  'toast.dismiss': { en: 'Dismiss notification', zh: '关闭通知' },
  'toast.undoFailed': { en: "Couldn't undo", zh: '撤销失败' },
  'toast.undoFailedDetail': { en: "Couldn't undo: {detail}", zh: '撤销失败：{detail}' },

  // The shared confirmation box and the batch action bar: the two action
  // surfaces a user meets immediately after switching language.
  'confirm.action': { en: 'Confirm action', zh: '确认操作' },
  'confirm.cancel': { en: 'Cancel', zh: '取消' },
  'confirm.confirm': { en: 'Confirm', zh: '确认' },
  'batch.selected': { en: 'Selected {count}', zh: '已选择 {count} 个' },
  'batch.tags': { en: 'Tags…', zh: '标签…' },
  'batch.collections': { en: 'Collections…', zh: '片单…' },
  'batch.autoDetect': { en: 'Auto-detect', zh: '自动识别' },
  'batch.autoDetectHint': {
    en: 'Offline filename parsing for description and year; preview, edit, then batch-apply',
    zh: '离线解析文件名中的简介与年份；可先预览、编辑，再批量应用',
  },
  'batch.convert': { en: 'Convert to web copy', zh: '转为网页版' },
  'batch.convertHint': {
    en: 'Convert {count} legacy-codec video(s) into browser-playable (web).mp4 copies next to their files',
    zh: '将 {count} 个旧编码视频转换为文件旁的浏览器可播放 (web).mp4 副本',
  },
  'batch.clear': { en: 'Clear', zh: '清除' },
  'batch.ratingHint': { en: 'Batch-set rating', zh: '批量设置评分' },
  'batch.country': { en: 'Country', zh: '国家' },
  'batch.scene': { en: 'Scene', zh: '场景' },
  'batch.person': { en: 'Person', zh: '人物' },
  'batch.move': { en: 'Move…', zh: '移动…' },
  'batch.delete': { en: 'Delete', zh: '删除' },
  'batch.exit': { en: 'Exit selection', zh: '退出选择' },
  'batch.apply': { en: 'Applying…', zh: '正在应用…' },
  'batch.failed': { en: 'Batch action failed', zh: '批量操作失败' },
  'batch.collection.title': { en: 'Add to collection', zh: '添加到片单' },
  'batch.collection.description': {
    en: 'Applies to the {count} selected video(s); the collection order is the playback order.',
    zh: '适用于已选择的 {count} 个视频；片单顺序即播放顺序。',
  },
  'batch.collection.empty': { en: 'No collections yet — type a name below to create one.', zh: '还没有片单——在下方输入名称即可创建。' },
  'batch.collection.placeholder': { en: 'Or create a new collection', zh: '或创建新片单' },
  'batch.collection.add': { en: 'Add', zh: '添加' },
  'batch.collection.exists': {
    en: 'A collection named "{name}" already exists — pick it from the list',
    zh: '名为“{name}”的片单已存在——请从列表中选择',
  },
  'batch.move.title': { en: 'Move to folder', zh: '移动到文件夹' },
  'batch.move.description': {
    en: 'Applies to the {count} selected video(s); ratings, tags and watch history travel along.',
    zh: '适用于已选择的 {count} 个视频；评分、标签和观看记录会一并迁移。',
  },
  'batch.move.progress': { en: 'Moving {moved}/{total} — {current}…', zh: '正在移动 {moved}/{total} — {current}…' },
  'batch.move.progressNoCurrent': { en: 'Moving {moved}/{total}…', zh: '正在移动 {moved}/{total}…' },
  'batch.move.empty': { en: 'No folders loaded.', zh: '尚未加载文件夹。' },
  'batch.move.button': { en: 'Move', zh: '移动' },
  'batch.move.moving': { en: 'Moving…', zh: '正在移动…' },
  'batch.tags.title': { en: 'Batch-set tags', zh: '批量设置标签' },
  'batch.tags.description': { en: 'Applies to the {count} selected video(s).', zh: '适用于已选择的 {count} 个视频。' },
  'batch.tags.mode': { en: 'Mode', zh: '模式' },
  'batch.tags.add': { en: 'Add selected tags', zh: '添加所选标签' },
  'batch.tags.replace': { en: 'Replace all tags', zh: '替换全部标签' },
  'batch.tags.empty': { en: 'No tags yet — create them in Settings first.', zh: '还没有标签——请先在设置中创建。' },
  'batch.tags.apply': { en: 'Apply to selected', zh: '应用到所选' },
  'batch.metaSelect.clear': { en: '(clear)', zh: '（清除）' },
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
  const entry = MESSAGES[key]
  let text: string
  if (!entry) {
    // Visible, not silent: CI rejects the missing key before release, but a
    // stray key must never look like a translated message.
    console.error(`[i18n] no message for "${key}"`)
    text = key
  } else if (!entry.en.trim() || !entry.zh.trim()) {
    console.error(`[i18n] "${key}" is missing en or zh; using the other language`)
    text = entry.en || entry.zh
  } else {
    text = entry[resolveLanguage()]
  }
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replace(new RegExp(`\\{${name}\\}`, 'g'), String(value))
    }
  }
  return text
}

// Sentence-shaped text belongs in the dictionary; numbers, dates and durations
// are formatted here so no component has to stitch together half-English,
// half-Chinese fragments with string concatenation.
export function formatCount(value: number): string {
  return new Intl.NumberFormat(resolveLanguage() === 'zh' ? 'zh-CN' : 'en-US').format(value)
}

export function formatDate(value: number | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  return new Intl.DateTimeFormat(resolveLanguage() === 'zh' ? 'zh-CN' : 'en-US', {
    year: 'numeric', month: 'short', day: 'numeric',
  }).format(date)
}

export function formatDuration(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const seconds = safe % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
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
