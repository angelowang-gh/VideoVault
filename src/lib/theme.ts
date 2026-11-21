import { useSyncExternalStore } from 'react'

// Theme preference lives in this browser only (like the language): 'system'
// follows prefers-color-scheme and reacts to the OS switching, 'dark'/'light'
// pin the choice. The resolved value is written to <html data-theme> and the
// Tailwind `dark` class, so both the CSS variables and any dark: utilities
// agree.
export type ThemePreference = 'system' | 'dark' | 'light'
export type ResolvedTheme = 'dark' | 'light'

const STORAGE_KEY = 'videovault.theme'

const listeners = new Set<() => void>()
let preference: ThemePreference = readPreference()

function readPreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'dark' || stored === 'light' || stored === 'system') return stored
  } catch { /* private mode */ }
  return 'system'
}

function systemPrefersDark(): boolean {
  try { return window.matchMedia('(prefers-color-scheme: dark)').matches } catch { return true }
}

export function resolveTheme(): ResolvedTheme {
  if (preference === 'system') return systemPrefersDark() ? 'dark' : 'light'
  return preference
}

function applyTheme(): void {
  const resolved = resolveTheme()
  try {
    const root = document.documentElement
    root.dataset.theme = resolved
    root.classList.toggle('dark', resolved === 'dark')
    root.style.colorScheme = resolved
  } catch { /* non-browser */ }
}

export function getThemePreference(): ThemePreference {
  return preference
}

export function setThemePreference(next: ThemePreference): void {
  preference = next
  try { localStorage.setItem(STORAGE_KEY, next) } catch { /* private mode */ }
  applyTheme()
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function watchSystemTheme(): void {
  try {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      if (preference !== 'system') return
      applyTheme()
      for (const listener of listeners) listener()
    }
    if (typeof media.addEventListener === 'function') media.addEventListener('change', onChange)
    else media.addListener(onChange)
  } catch { /* no matchMedia */ }
}

watchSystemTheme()
applyTheme()

export function useTheme() {
  const preferenceValue = useSyncExternalStore(subscribe, getThemePreference, () => 'system' as const)
  const resolved = useSyncExternalStore(subscribe, resolveTheme, () => 'dark' as const)
  return { preference: preferenceValue, resolved, setPreference: setThemePreference }
}
