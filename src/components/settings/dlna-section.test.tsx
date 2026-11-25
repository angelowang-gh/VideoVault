import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DlnaSection } from './dlna-section'

// The section talks to the server and to the shared client security state;
// both are replaced here.
const getDlnaSettings = vi.fn()
const setDlnaEnabled = vi.fn()
const getProfiles = vi.fn()

const { clientSecurity } = vi.hoisted(() => ({
  clientSecurity: { hasPassword: true },
}))

vi.mock('@/lib/api', () => ({
  api: {
    getDlnaSettings: (...args: unknown[]) => getDlnaSettings(...args),
    setDlnaEnabled: (...args: unknown[]) => setDlnaEnabled(...args),
    getProfiles: (...args: unknown[]) => getProfiles(...args),
  },
  clientSecurity,
  isLocalClient: true,
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

beforeEach(() => {
  vi.clearAllMocks()
  clientSecurity.hasPassword = true
  getDlnaSettings.mockResolvedValue({ enabled: false, profileId: 'p1' })
  getProfiles.mockResolvedValue({ profiles: [{ id: 'p1', name: 'House' }] })
  setDlnaEnabled.mockResolvedValue({ enabled: true, profileId: 'p1' })
})

describe('DlnaSection', () => {
  it('shows the switch in the state the server reported', async () => {
    render(<DlnaSection />)
    await waitFor(() => expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false'))
  })

  it('turns sharing on', async () => {
    render(<DlnaSection />)
    await userEvent.click(await screen.findByRole('switch'))

    await waitFor(() => expect(setDlnaEnabled).toHaveBeenCalledWith(true))
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('DLNA sharing on'), 'success')
  })

  it('warns before announcing an unprotected library', async () => {
    clientSecurity.hasPassword = false
    render(<DlnaSection />)

    await userEvent.click(await screen.findByRole('switch'))
    expect(await screen.findByText(/Enable sharing anyway\?/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(setDlnaEnabled).toHaveBeenCalledWith(true))
  })

  it('keeps sharing off when the warning is declined', async () => {
    clientSecurity.hasPassword = false
    render(<DlnaSection />)

    await userEvent.click(await screen.findByRole('switch'))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(setDlnaEnabled).not.toHaveBeenCalled()
  })

  it('reports a failed switch', async () => {
    setDlnaEnabled.mockRejectedValueOnce(new Error('server said no'))
    render(<DlnaSection />)
    await userEvent.click(await screen.findByRole('switch'))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Failed to update DLNA sharing: server said no', 'error'))
  })

  it('offers the profile the TV browses as', async () => {
    render(<DlnaSection />)
    const select = await screen.findByRole('combobox')
    expect(select).toHaveValue('p1')
  })
})
