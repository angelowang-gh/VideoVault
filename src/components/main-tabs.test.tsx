import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MainTabs, type MainTab } from './layout/main-tabs'

// The tab bar decides which tabs exist (host-only manage tabs, the conditional
// trash tab, the settings chip) and how they are labelled. Its children are
// stubbed: duplicate-controls has its own suite.
const mocks = vi.hoisted(() => ({
  local: { value: true },
  manage: { value: true },
}))

vi.mock('@/lib/api', () => ({
  get isLocalClient() { return mocks.local.value },
  canManage: () => mocks.manage.value,
}))
vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key.replace('nav.', '').replace(/^./, c => c.toUpperCase()),
    language: 'en',
    setLanguage: vi.fn(),
  }),
}))
vi.mock('./layout/duplicate-controls', () => ({ DuplicateControls: () => <div data-testid="duplicate-controls" /> }))

function renderTabs(overrides: {
  tab?: MainTab
  showSettings?: boolean
  trashCount?: number
} = {}) {
  const onChange = vi.fn()
  const onCloseSettings = vi.fn()
  render(
    <MainTabs
      tab={overrides.tab ?? 'videos'}
      onChange={onChange}
      showSettings={overrides.showSettings ?? false}
      onCloseSettings={onCloseSettings}
      trashCount={overrides.trashCount ?? 0}
    />,
  )
  return { onChange, onCloseSettings }
}

function tabNames(): string[] {
  // The settings chip's close control is a span with role=button, so only real
  // <button> elements carry the tab labels.
  return screen.getAllByRole('button')
    .filter(button => button.tagName === 'BUTTON')
    .map(button => button.getAttribute('aria-label') ?? '')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.local.value = true
  mocks.manage.value = true
})

describe('MainTabs', () => {
  it('shows the base tabs plus the host-only manage tabs for a local manager', () => {
    renderTabs()
    expect(tabNames()).toEqual([
      'Videos', 'People', 'Tags', 'Collections', 'History', 'Duplicates', 'Cleanup',
    ])
    expect(screen.getByTestId('duplicate-controls')).toBeInTheDocument()
    // No settings chip while the panel is closed, no trash without records.
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Trash' })).not.toBeInTheDocument()
  })

  it('keeps the five base tabs for a client that cannot manage the library', () => {
    mocks.local.value = false
    renderTabs()
    expect(tabNames()).toEqual(['Videos', 'People', 'Tags', 'Collections', 'History'])

    mocks.local.value = true
    mocks.manage.value = false
    renderTabs()
    expect(tabNames()).not.toContain('Duplicates')
    expect(tabNames()).not.toContain('Cleanup')
  })

  it('shows the trash tab only while records exist', () => {
    renderTabs({ trashCount: 3 })
    expect(tabNames()).toContain('Trash')
    expect(screen.getByRole('button', { name: 'Trash' })).toBeInTheDocument()
  })

  it('reports the clicked tab and marks the active one', async () => {
    const { onChange } = renderTabs({ tab: 'tags' })

    expect(screen.getByRole('button', { name: 'Tags' })).toHaveClass('bg-surface')
    expect(screen.getByRole('button', { name: 'Videos' })).not.toHaveClass('bg-surface')

    await userEvent.click(screen.getByRole('button', { name: 'People' }))
    expect(onChange).toHaveBeenCalledWith('people')
  })

  it('turns the settings chip into the current tab without closing it on click', async () => {
    const { onChange, onCloseSettings } = renderTabs({ showSettings: true, tab: 'settings' })

    const settings = screen.getByRole('button', { name: 'Settings' })
    expect(settings).toHaveClass('bg-surface')

    await userEvent.click(settings)
    expect(onChange).toHaveBeenCalledWith('settings')
    expect(onCloseSettings).not.toHaveBeenCalled()
  })

  it('closes settings from the chip control without switching tabs again', async () => {
    const { onChange, onCloseSettings } = renderTabs({ showSettings: true })
    const settings = screen.getByRole('button', { name: 'Settings' })
    const close = within(settings).getByTitle('Close settings')

    await userEvent.click(close)
    expect(onCloseSettings).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()
  })
})
