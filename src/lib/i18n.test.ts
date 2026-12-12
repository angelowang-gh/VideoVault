import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatCount, formatDate, formatDuration, MESSAGES, setLanguagePreference, t } from './i18n'

// The language choice is deliberately narrow — the tabs and the Settings
// panel, nothing else. The entry has to say so in both languages: a bare
// "Language" label promised the whole interface and left the user to find the
// English remainder one screen at a time.
describe('language entry', () => {
  afterEach(() => {
    setLanguagePreference('system')
    vi.restoreAllMocks()
  })

  it('names the range it covers and marks it a beta, in both languages', () => {
    setLanguagePreference('en')
    expect(t('appearance.language')).toBe('Navigation, settings & actions language (Beta)')
    expect(t('appearance.languageNote')).toContain('For now this covers')
    expect(t('appearance.languageNote')).toContain('stay in English')

    setLanguagePreference('zh')
    expect(t('appearance.language')).toBe('导航、设置与操作语言（测试版）')
    expect(t('appearance.languageNote')).toContain('仍为英文')
  })
})

// The dictionary is hand-written, so nothing but a gate stops a key from
// shipping with one language missing — which used to fall back silently and
// read as English to a Chinese user. scripts/check-i18n.mjs enforces it in CI;
// these tests hold the same line inside the component suite.
describe('dictionary completeness', () => {
  it('gives every entry both languages, with no blanks', () => {
    const problems = Object.entries(MESSAGES)
      .filter(([, entry]) => !entry.en?.trim() || !entry.zh?.trim())
      .map(([key]) => key)
    expect(problems, `entries missing en or zh: ${problems.join(', ')}`).toEqual([])
  })

  it('uses the same placeholders in both languages', () => {
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort().join(',')
    const problems = Object.entries(MESSAGES)
      .filter(([key, entry]) => placeholders(key + entry.en) !== placeholders(key + entry.zh))
      .map(([key]) => key)
    expect(problems, `placeholder mismatch: ${problems.join(', ')}`).toEqual([])
  })

  it('never answers a missing key with a silent fallback', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(t('batch.does-not-exist')).toBe('batch.does-not-exist')
    expect(errors).toHaveBeenCalledWith('[i18n] no message for "batch.does-not-exist"')
  })
})

// Sentence-shaped text lives in the dictionary; these helpers exist so no
// component ever concatenates an English sentence around a Chinese number.
describe('locale formatting', () => {
  afterEach(() => setLanguagePreference('system'))

  it('formats counts and dates per language', () => {
    setLanguagePreference('en')
    expect(formatCount(12345)).toBe('12,345')
    expect(formatDate(new Date('2026-03-05T12:00:00Z'))).toMatch(/Mar/)

    setLanguagePreference('zh')
    expect(formatCount(12345)).toBe('12,345')
    expect(formatDate(new Date('2026-03-05T12:00:00Z'))).toMatch(/3月/)
  })

  it('formats durations as clocks, which need no translation', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(65)).toBe('1:05')
    expect(formatDuration(3723)).toBe('1:02:03')
    expect(formatDuration(Number.NaN)).toBe('0:00')
  })
})
