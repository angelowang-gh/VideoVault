import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DuplicateControls } from './duplicate-controls'

// The bar is a pure projection of the duplicate slice in the store, so the
// store is replaced by a per-test return value and the api module only supplies
// the two capability flags the bar gates on.
const mocks = vi.hoisted(() => ({
  useApp: vi.fn(),
  setPaused: vi.fn(),
  setPrefix: vi.fn(),
  checkAll: vi.fn(),
  host: { value: true },
  manage: { value: true },
}))

vi.mock('@/lib/store', () => ({ useApp: mocks.useApp }))
vi.mock('@/lib/api', () => ({
  get isLocalClient() { return mocks.host.value },
  canManage: () => mocks.manage.value,
}))

interface ScanOverrides {
  generation?: number | undefined
  paused?: boolean
  running?: boolean
  scope?: 'scope' | 'all'
  processed?: number
  total?: number
  prefixMb?: number
  failed?: number
  libraryTotal?: number
}

function scan(overrides: ScanOverrides = {}) {
  return {
    generation: 1,
    paused: false,
    running: true,
    scope: 'scope',
    processed: 10,
    total: 100,
    prefixMb: 0,
    failed: 0,
    libraryTotal: 900,
    ...overrides,
  }
}

function appState(overrides: Record<string, unknown> = {}) {
  return {
    scanPaths: ['C:\\Media'],
    duplicateScan: scan(),
    duplicateError: null,
    duplicateControlBusy: false,
    duplicatePrefixBusy: false,
    duplicateScopeBusy: false,
    duplicateControlError: null,
    setDuplicateScanPaused: mocks.setPaused,
    setDuplicatePrefixMb: mocks.setPrefix,
    duplicateQueueError: null,
    duplicateCheckAllBusy: false,
    duplicateCheckAllError: null,
    checkAllDuplicates: mocks.checkAll,
    duplicateScopeCount: 25,
    ...overrides,
  }
}

function renderBar(overrides: Record<string, unknown> = {}) {
  mocks.useApp.mockReturnValue(appState(overrides))
  return render(<DuplicateControls />)
}

function statusLabel(): string {
  return screen.getByRole('status').getAttribute('aria-label') ?? ''
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.host.value = true
  mocks.manage.value = true
})

describe('DuplicateControls visibility', () => {
  it('renders nothing before any folder is configured', () => {
    const { container } = renderBar({ scanPaths: [] })
    expect(container.firstChild).toBeNull()
    expect(screen.queryByRole('group', { name: 'Duplicate check' })).not.toBeInTheDocument()
  })

  it('hides the bar for a LAN client and for a viewer', () => {
    mocks.host.value = false
    const lan = render(<DuplicateControls />)
    expect(lan.container.firstChild).toBeNull()

    mocks.host.value = true
    mocks.manage.value = false
    const viewer = render(<DuplicateControls />)
    expect(viewer.container.firstChild).toBeNull()
  })
})

describe('DuplicateControls status', () => {
  it('names every scan state', () => {
    const { rerender } = renderBar({ duplicateScan: scan({ generation: undefined }) })
    // No snapshot generation yet.
    expect(statusLabel()).toContain('Waiting for library snapshot')

    mocks.useApp.mockReturnValue(appState({ duplicateScan: scan({ paused: true }) }))
    rerender(<DuplicateControls />)
    expect(statusLabel()).toContain('Paused')

    mocks.useApp.mockReturnValue(appState())
    rerender(<DuplicateControls />)
    expect(statusLabel()).toContain('Scanning')

    mocks.useApp.mockReturnValue(appState({ duplicateScan: scan({ running: false, scope: 'all' }) }))
    rerender(<DuplicateControls />)
    expect(statusLabel()).toContain('Queue finished')

    mocks.useApp.mockReturnValue(appState({ duplicateScan: scan({ running: false }) }))
    rerender(<DuplicateControls />)
    expect(statusLabel()).toContain('Idle (full library not checked)')
  })

  it('spells out whether the check covers the current scope or the whole library', () => {
    renderBar({ duplicateScan: scan({ scope: 'all', libraryTotal: 900 }) })
    expect(statusLabel()).toContain('Full-library duplicate check: Scanning · 10/100')
    expect(statusLabel()).toContain('Manual full-library check over 900 video(s).')

    expect(screen.getByRole('status')).toHaveTextContent('10/100')
  })

  it('explains the on-demand scope and the depth of the comparison', () => {
    renderBar({ duplicateScan: scan({ prefixMb: 16 }) })
    expect(statusLabel()).toContain('On-demand (current scope) duplicate check')
    expect(statusLabel()).toContain('Same-size candidates within the current scope only (25 video(s))')
    expect(statusLabel()).toContain('Comparison depth: hashes first 16 MB of each same-size candidate.')
    expect(screen.getByRole('combobox', { name: 'Duplicate comparison depth' }))
      .toHaveAttribute('title', expect.stringContaining('Fast, but identical prefixes are not proof'))
  })

  it('says the whole file is hashed when no prefix is set', () => {
    renderBar()
    expect(statusLabel()).toContain('Comparison depth: hashes the whole file of each same-size candidate.')
    expect(screen.getByRole('combobox', { name: 'Duplicate comparison depth' }))
      .toHaveAttribute('title', expect.stringContaining('Slowest and exact.'))
  })

  it('reports files that could not be checked and a retrying status fetch', () => {
    renderBar({ duplicateScan: scan({ failed: 3 }), duplicateError: 'offline' })
    expect(statusLabel()).toContain('3 file(s) could not be checked')
    expect(statusLabel()).toContain('Duplicate status fetch failed, retrying: offline')
    expect(screen.getByText('3')).toBeInTheDocument()
  })

  it('collects every outstanding error into the live region', () => {
    renderBar({
      duplicateControlError: 'pause failed',
      duplicateCheckAllError: 'check-all failed',
      duplicateQueueError: 'queue failed',
    })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'pause failed check-all failed queue failed',
    )
  })

  it('falls back to manual checking when the browser cannot observe scrolling', () => {
    const { rerender } = renderBar()
    // jsdom has no IntersectionObserver in this run.
    delete (window as unknown as Record<string, unknown>).IntersectionObserver
    rerender(<DuplicateControls />)
    expect(statusLabel()).toContain('This browser only supports manual check-all')
  })
})

describe('DuplicateControls actions', () => {
  it('changes the comparison depth and ignores a no-op selection', async () => {
    renderBar()
    const select = screen.getByRole('combobox', { name: 'Duplicate comparison depth' })

    await userEvent.selectOptions(select, '64')
    expect(mocks.setPrefix).toHaveBeenCalledWith(64)

    mocks.setPrefix.mockClear()
    // Selecting the value already in force must not fire a write.
    await userEvent.selectOptions(select, '0')
    expect(mocks.setPrefix).not.toHaveBeenCalled()
  })

  it('disables the depth select while a write is in flight or without a snapshot', () => {
    const { rerender } = renderBar({ duplicatePrefixBusy: true })
    expect(screen.getByRole('combobox', { name: 'Duplicate comparison depth' })).toBeDisabled()

    mocks.useApp.mockReturnValue(appState({ duplicateScan: scan({ generation: undefined }) }))
    rerender(<DuplicateControls />)
    expect(screen.getByRole('combobox', { name: 'Duplicate comparison depth' })).toBeDisabled()
  })

  it('pauses and then resumes the check', async () => {
    const { rerender } = renderBar()
    const pause = screen.getByRole('button', { name: 'Pause check' })
    expect(pause).toBeEnabled()

    await userEvent.click(pause)
    expect(mocks.setPaused).toHaveBeenCalledWith(true)

    mocks.useApp.mockReturnValue(appState({ duplicateScan: scan({ paused: true }) }))
    rerender(<DuplicateControls />)
    const resume = screen.getByRole('button', { name: 'Resume check (current scope)' })
    expect(resume).not.toBeDisabled()
    await userEvent.click(resume)
    expect(mocks.setPaused).toHaveBeenLastCalledWith(false)
  })

  it('blocks the resume while the scope is syncing', () => {
    renderBar({ duplicateScan: scan({ paused: true }), duplicateScopeBusy: true })

    const button = screen.getByRole('button', { name: 'Resume check (current scope)' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveAttribute('title', 'Syncing current scope')
  })

  it('refuses to resume a scope that holds no videos', () => {
    renderBar({ duplicateScan: scan({ paused: true }), duplicateScopeCount: 0 })

    const button = screen.getByRole('button', { name: 'Resume check (current scope)' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', 'No videos in the current scope')
  })

  it('shows the busy label while the pause state updates', () => {
    renderBar({ duplicateControlBusy: true })

    const button = screen.getByRole('button', { name: 'Updating duplicate state' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
  })

  it('surfaces the pause error as the button tooltip', () => {
    renderBar({ duplicateControlError: 'pause failed' })
    expect(screen.getByRole('button', { name: 'Pause check' })).toHaveAttribute('title', 'pause failed')
  })

  it('checks the whole library only when the check is idle', async () => {
    renderBar()
    const checkAll = screen.getByRole('button', { name: 'Check all' })
    expect(checkAll).toBeEnabled()

    await userEvent.click(checkAll)
    expect(mocks.checkAll).toHaveBeenCalledTimes(1)
  })

  it('explains why check-all is blocked while paused', () => {
    renderBar({ duplicateScan: scan({ paused: true }) })

    const checkAll = screen.getByRole('button', { name: 'Check all' })
    expect(checkAll).toBeDisabled()
    expect(checkAll).toHaveAttribute('title', 'Check all: resume the check first; this does not unpause automatically')
  })

  it('names the busy state of check-all and keeps the error as its tooltip', () => {
    renderBar({ duplicateCheckAllBusy: true, duplicateCheckAllError: 'check-all failed' })

    const checkAll = screen.getByRole('button', { name: 'Submitting check-all' })
    expect(checkAll).toBeDisabled()
    expect(checkAll).toHaveAttribute('aria-busy', 'true')
    expect(checkAll).toHaveAttribute('title', 'check-all failed')
  })
})
