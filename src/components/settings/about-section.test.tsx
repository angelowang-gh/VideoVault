import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AboutSection } from './about-section'

// The section reads the build info and the update state through the api
// helper; everything else (i18n, buttons) is real.
const getAbout = vi.fn()
const checkForUpdate = vi.fn()
const exportDiagnostics = vi.fn()

vi.mock('@/lib/api', () => ({
  api: {
    getAbout: (...args: unknown[]) => getAbout(...args),
    checkForUpdate: (...args: unknown[]) => checkForUpdate(...args),
    exportDiagnostics: (...args: unknown[]) => exportDiagnostics(...args),
  },
  isLocalClient: true,
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

const about = {
  name: 'VideoVault',
  version: '0.3.0',
  build: { version: '0.3.0', commit: 'abc1234', builtAt: '2026-11-24' },
  runtime: { node: 'v22.0.0', platform: 'win32', arch: 'x64' },
  uptimeSeconds: 3661,
  updateCheck: true,
}

beforeEach(() => {
  vi.clearAllMocks()
  getAbout.mockResolvedValue(about)
  checkForUpdate.mockResolvedValue({
    enabled: true, current: '0.3.0', latest: '0.3.1', updateAvailable: true,
    url: 'https://example.invalid/release', checkedAt: Date.now(), error: undefined,
  })
  exportDiagnostics.mockResolvedValue({})
})

describe('AboutSection', () => {
  it('shows the version, build and runtime of the install', async () => {
    render(<AboutSection />)

    expect(await screen.findByText('0.3.0')).toBeInTheDocument()
    expect(screen.getByText('abc1234 · 2026-11-24')).toBeInTheDocument()
    expect(screen.getByText('v22.0.0 · win32/x64')).toBeInTheDocument()
    expect(screen.getByText('1h 1min')).toBeInTheDocument()
  })

  it('marks a source checkout instead of a build', async () => {
    getAbout.mockResolvedValue({ ...about, build: null })
    render(<AboutSection />)
    expect(await screen.findByText('source checkout (no build manifest)')).toBeInTheDocument()
  })

  it('reports a failed build query', async () => {
    getAbout.mockRejectedValue(new Error('server down'))
    render(<AboutSection />)
    expect(await screen.findByText('Could not read the build information.')).toBeInTheDocument()
  })

  it('reports a newer release after a manual check', async () => {
    render(<AboutSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))

    expect(await screen.findByText(/New release available:/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open release page' })).toHaveAttribute('href', 'https://example.invalid/release')
  })

  it('says so when the install is up to date', async () => {
    checkForUpdate.mockResolvedValue({
      enabled: true, current: '0.3.0', latest: '0.3.0', updateAvailable: false,
      url: null, checkedAt: Date.now(), error: undefined,
    })
    render(<AboutSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
    expect(await screen.findByText('You are on the latest release.')).toBeInTheDocument()
  })

  it('keeps quiet when the release server cannot be reached', async () => {
    checkForUpdate.mockRejectedValue(new Error('offline'))
    render(<AboutSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
    expect(await screen.findByText('Could not reach the release server. Try again later.')).toBeInTheDocument()
  })

  it('exports the diagnostics bundle', async () => {
    render(<AboutSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Download diagnostics' }))
    await waitFor(() => expect(exportDiagnostics).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('Diagnostics file saved.', 'success')
  })

  it('reports a failed diagnostics export', async () => {
    exportDiagnostics.mockRejectedValueOnce(new Error('no permission'))
    render(<AboutSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Download diagnostics' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not export diagnostics.', 'error'))
  })
})
