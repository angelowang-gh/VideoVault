import { afterEach, describe, expect, it } from 'vitest'
import { setLanguagePreference, t } from './i18n'

// The language choice is deliberately narrow — the tabs and the Settings
// panel, nothing else. The entry has to say so in both languages: a bare
// "Language" label promised the whole interface and left the user to find the
// English remainder one screen at a time.
describe('language entry', () => {
  afterEach(() => setLanguagePreference('system'))

  it('names the range it covers and marks it a beta, in both languages', () => {
    setLanguagePreference('en')
    expect(t('appearance.language')).toBe('Navigation & settings language (Beta)')
    expect(t('appearance.languageNote')).toContain('For now this covers')
    expect(t('appearance.languageNote')).toContain('stay in English')

    setLanguagePreference('zh')
    expect(t('appearance.language')).toBe('导航与设置语言（测试版）')
    expect(t('appearance.languageNote')).toContain('仍为英文')
  })
})
