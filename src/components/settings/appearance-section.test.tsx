import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AppearanceSection } from './appearance-section'

// Both preferences are browser-local stores with external subscribers; they
// are replaced by settable stubs so the suite asserts which button reports
// which value.
const mocks = vi.hoisted(() => ({
  setTheme: vi.fn(),
  setLanguage: vi.fn(),
  state: { theme: 'system', language: 'system' },
}))

vi.mock('@/lib/theme', () => ({
  useTheme: () => ({ preference: mocks.state.theme, setPreference: mocks.setTheme }),
}))

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({
    preference: mocks.state.language,
    setPreference: mocks.setLanguage,
    // The real catalogue supplies these keys; only the shape matters here.
    t: (key: string) => key,
  }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.state.theme = 'system'
  mocks.state.language = 'system'
})

describe('AppearanceSection', () => {
  it('marks the stored theme as the pressed option', () => {
    mocks.state.theme = 'dark'
    render(<AppearanceSection />)

    expect(screen.getByRole('button', { name: 'appearance.dark' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'appearance.light' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('switches the theme and reports the choice', async () => {
    render(<AppearanceSection />)
    await userEvent.click(screen.getByRole('button', { name: 'appearance.light' }))

    expect(mocks.setTheme).toHaveBeenCalledWith('light')
    expect(mocks.setLanguage).not.toHaveBeenCalled()
  })

  it('switches the interface language independently of the theme', async () => {
    render(<AppearanceSection />)
    await userEvent.click(screen.getByRole('button', { name: 'appearance.chinese' }))

    expect(mocks.setLanguage).toHaveBeenCalledWith('zh')
    expect(mocks.setTheme).not.toHaveBeenCalled()
  })

  it('keeps both groups addressable by their label', () => {
    render(<AppearanceSection />)
    expect(screen.getByRole('group', { name: 'appearance.theme' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'appearance.language' })).toBeInTheDocument()
  })

  it('offers a follow-system option for both preferences', () => {
    render(<AppearanceSection />)
    expect(screen.getAllByRole('button', { name: 'appearance.system' })).toHaveLength(2)
  })
})