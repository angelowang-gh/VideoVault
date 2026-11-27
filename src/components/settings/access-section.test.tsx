import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccessSection } from './access-section'

// The section reads the auth posture and writes passwords / LAN trust through
// dedicated local-control routes; all of them are replaced here.
const mocks = vi.hoisted(() => ({
  getAuthStatus: vi.fn(),
  getAllowedHosts: vi.fn(),
  setAccessPassword: vi.fn(),
  setManagerPassword: vi.fn(),
  trustLan: vi.fn(),
  clientSecurity: { dlnaEnabled: false },
}))

vi.mock('@/lib/api', () => ({
  getAuthStatus: (...args: unknown[]) => mocks.getAuthStatus(...args),
  getAllowedHosts: (...args: unknown[]) => mocks.getAllowedHosts(...args),
  setAccessPassword: (...args: unknown[]) => mocks.setAccessPassword(...args),
  setManagerPassword: (...args: unknown[]) => mocks.setManagerPassword(...args),
  trustLan: (...args: unknown[]) => mocks.trustLan(...args),
  clientSecurity: mocks.clientSecurity,
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.clientSecurity.dlnaEnabled = false
  mocks.getAuthStatus.mockResolvedValue({ enabled: false, managerPasswordEnabled: false, lanTrusted: false, bindLoopback: true })
  mocks.getAllowedHosts.mockResolvedValue({ hosts: ['localhost'] })
  mocks.setAccessPassword.mockResolvedValue({ enabled: true, bindLoopback: true, message: 'Access password enabled' })
  mocks.setManagerPassword.mockResolvedValue({ managerPasswordEnabled: true, message: 'Manager password enabled' })
  mocks.trustLan.mockResolvedValue({ lanTrusted: true, bindLoopback: false, message: 'LAN access enabled' })
})

describe('AccessSection', () => {
  it('reports the protection state the server returned', async () => {
    mocks.getAuthStatus.mockResolvedValue({ enabled: true, managerPasswordEnabled: false, lanTrusted: false, bindLoopback: true })
    render(<AccessSection />)

    expect(await screen.findByText('Protection is on — LAN devices must sign in')).toBeInTheDocument()
    expect(screen.getByText('No manager password — every sign-in can edit the library')).toBeInTheDocument()
  })

  it('enables protection with a matching password', async () => {
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Password (min 4 characters)'), 'secret')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[0], 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Enable protection' }))

    await waitFor(() => expect(mocks.setAccessPassword).toHaveBeenCalledWith('secret'))
    expect(toast).toHaveBeenCalledWith('Access password enabled', 'success')
    expect(await screen.findByText('Protection is on — LAN devices must sign in')).toBeInTheDocument()
  })

  it('refuses mismatched passwords without calling the server', async () => {
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Password (min 4 characters)'), 'secret')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[0], 'different')
    await userEvent.click(screen.getByRole('button', { name: 'Enable protection' }))

    expect(toast).toHaveBeenCalledWith('The two passwords do not match', 'error')
    expect(mocks.setAccessPassword).not.toHaveBeenCalled()
  })

  it('refuses a password shorter than 4 characters', async () => {
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Password (min 4 characters)'), 'abc')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[0], 'abc')
    await userEvent.click(screen.getByRole('button', { name: 'Enable protection' }))

    expect(toast).toHaveBeenCalledWith('Password must be at least 4 characters', 'error')
    expect(mocks.setAccessPassword).not.toHaveBeenCalled()
  })

  it('reports a failed password write', async () => {
    mocks.setAccessPassword.mockRejectedValueOnce(new Error('nope'))
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Password (min 4 characters)'), 'secret')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[0], 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Enable protection' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Failed to update access password: nope', 'error'))
  })

  it('removes the password only after confirmation', async () => {
    mocks.getAuthStatus.mockResolvedValue({ enabled: true, managerPasswordEnabled: false, lanTrusted: false, bindLoopback: true })
    mocks.setAccessPassword.mockResolvedValue({ enabled: false, bindLoopback: true, message: 'Access password removed' })
    render(<AccessSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove password' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.setAccessPassword).toHaveBeenCalledWith(''))
    expect(toast).toHaveBeenCalledWith('Access password removed', 'success')
  })

  it('trusts the network explicitly when no password is set', async () => {
    render(<AccessSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(mocks.trustLan).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('LAN access enabled', 'success')
    expect(await screen.findByText('No password — this network is trusted; every device can browse and edit')).toBeInTheDocument()
  })

  it('enables the manager password', async () => {
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Manager password (min 4 characters)'), 'mgrpass')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[1], 'mgrpass')
    await userEvent.click(screen.getByRole('button', { name: 'Enable manager password' }))

    await waitFor(() => expect(mocks.setManagerPassword).toHaveBeenCalledWith('mgrpass'))
    expect(await screen.findByText('Manager password is on — access-password sign-ins are read-only')).toBeInTheDocument()
  })

  it('flags an open instance listening on every interface', async () => {
    mocks.getAuthStatus.mockResolvedValue({ enabled: false, managerPasswordEnabled: false, lanTrusted: true, bindLoopback: false })
    render(<AccessSection />)

    expect(await screen.findByText('open instance')).toBeInTheDocument()
    expect(screen.getByText(/every network interface — the LAN can connect/)).toBeInTheDocument()
  })
})