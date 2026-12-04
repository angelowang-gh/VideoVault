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
  untrustLan: vi.fn(),
  applyClientContext: vi.fn(),
  clientSecurity: { dlnaEnabled: false },
}))

vi.mock('@/lib/api', () => ({
  getAuthStatus: (...args: unknown[]) => mocks.getAuthStatus(...args),
  getAllowedHosts: (...args: unknown[]) => mocks.getAllowedHosts(...args),
  setAccessPassword: (...args: unknown[]) => mocks.setAccessPassword(...args),
  setManagerPassword: (...args: unknown[]) => mocks.setManagerPassword(...args),
  trustLan: (...args: unknown[]) => mocks.trustLan(...args),
  untrustLan: (...args: unknown[]) => mocks.untrustLan(...args),
  applyClientContext: (...args: unknown[]) => mocks.applyClientContext(...args),
  clientSecurity: mocks.clientSecurity,
  clientCapability: 'host',
  isLocalClient: true,
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.clientSecurity.dlnaEnabled = false
  mocks.getAuthStatus.mockResolvedValue({ enabled: false, managerPasswordEnabled: false, lanTrusted: false, lanTrustedByEnv: false, bindLoopback: true })
  mocks.getAllowedHosts.mockResolvedValue({ hosts: ['localhost'] })
  mocks.setAccessPassword.mockResolvedValue({ enabled: true, bindLoopback: true, message: 'Access password enabled' })
  mocks.setManagerPassword.mockResolvedValue({ managerPasswordEnabled: true, message: 'Manager password enabled' })
  mocks.trustLan.mockResolvedValue({ lanTrusted: true, bindLoopback: false, message: 'LAN access enabled' })
  mocks.untrustLan.mockResolvedValue({ lanTrusted: false, bindLoopback: true, message: 'LAN access revoked — the server is back to this machine only' })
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
    expect(mocks.applyClientContext).toHaveBeenCalledWith(true, 'host', { hasPassword: true, bindLoopback: true })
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
    expect(mocks.applyClientContext).toHaveBeenCalledWith(true, 'host', { hasPassword: false, bindLoopback: true })
  })

  it('trusts the network explicitly when no password is set', async () => {
    render(<AccessSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(mocks.trustLan).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('LAN access enabled', 'success')
    expect(await screen.findByText('No password — this network is trusted; every device can browse and edit')).toBeInTheDocument()
    // The settings panel is a tab of its own: the first-run banner is not
    // mounted while this runs, so it learns the answer from the shared client
    // posture when it mounts again.
    expect(mocks.applyClientContext).toHaveBeenCalledWith(true, 'host', { lanTrusted: true, bindLoopback: false })
  })

  it('reports a saved-but-pinned trust as a warning, like the banner does', async () => {
    mocks.trustLan.mockResolvedValue({ lanTrusted: true, bindLoopback: true, message: 'LAN trust saved, but VIDEOVAULT_BIND=loopback keeps this server on the host machine' })
    render(<AccessSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('LAN trust saved, but VIDEOVAULT_BIND=loopback keeps this server on the host machine', 'error'))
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

  it('shows the checking state while the posture is unknown', async () => {
    mocks.getAuthStatus.mockRejectedValueOnce(new Error('offline'))
    render(<AccessSection />)

    expect(await screen.findByText('Checking status…')).toBeInTheDocument()
    // The summary card says the same thing instead of guessing "off".
    expect(screen.getByText('checking…')).toBeInTheDocument()
  })

  it('lists the host names the server answers as', async () => {
    mocks.getAllowedHosts.mockResolvedValue({ hosts: ['localhost', 'media.local'] })
    render(<AccessSection />)

    expect(await screen.findByText('Addresses this server answers as')).toBeInTheDocument()
    expect(screen.getByText('media.local')).toBeInTheDocument()
  })

  it('hides the address block when the host list could not be read', async () => {
    mocks.getAllowedHosts.mockRejectedValueOnce(new Error('nope'))
    render(<AccessSection />)

    await screen.findByText('No password — this machine only; other devices cannot connect')
    expect(screen.queryByText('Addresses this server answers as')).not.toBeInTheDocument()
  })

  it('reports DLNA sharing as on when it is announced', async () => {
    mocks.clientSecurity.dlnaEnabled = true
    render(<AccessSection />)

    expect(await screen.findByText('on — announced to the whole network (no password possible)')).toBeInTheDocument()
  })

  it('reports a failed LAN trust', async () => {
    mocks.trustLan.mockRejectedValueOnce(new Error('nope'))
    render(<AccessSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not enable LAN access: nope', 'error'))
  })

  describe('revoking LAN trust', () => {
    const trusted = { enabled: false, managerPasswordEnabled: false, lanTrusted: true, lanTrustedByEnv: false, bindLoopback: false }

    it('revokes only after confirmation and tells the rest of the app', async () => {
      mocks.getAuthStatus.mockResolvedValue(trusted)
      const listener = vi.fn()
      window.addEventListener('vv:security-closed', listener)
      render(<AccessSection />)

      await userEvent.click(await screen.findByRole('button', { name: 'Stop trusting this network' }))
      // A loopback page keeps working, so nothing is reopened.
      expect(screen.getByText('Stop trusting this network? Other devices lose access immediately.')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))

      await waitFor(() => expect(mocks.untrustLan).toHaveBeenCalledTimes(1))
      expect(toast).toHaveBeenCalledWith('LAN access revoked — the server is back to this machine only', 'success')
      expect(await screen.findByText('No password — this machine only; other devices cannot connect')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Trust this network' })).toBeInTheDocument()
      expect(mocks.applyClientContext).toHaveBeenCalledWith(true, 'host', { lanTrusted: false, bindLoopback: true })
      expect(listener).toHaveBeenCalledTimes(1)
      window.removeEventListener('vv:security-closed', listener)
    })

    it('keeps the trust when the revocation is cancelled', async () => {
      mocks.getAuthStatus.mockResolvedValue(trusted)
      render(<AccessSection />)

      await userEvent.click(await screen.findByRole('button', { name: 'Stop trusting this network' }))
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

      expect(mocks.untrustLan).not.toHaveBeenCalled()
      expect(screen.getByText('No password — this network is trusted; every device can browse and edit')).toBeInTheDocument()
    })

    it('names the loopback address to reopen when the page itself came in over the LAN', async () => {
      mocks.getAuthStatus.mockResolvedValue(trusted)
      const original = Object.getOwnPropertyDescriptor(window, 'location')
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...window.location, hostname: '192.168.1.20', host: '192.168.1.20:3001', port: '3001' },
      })
      try {
        render(<AccessSection />)

        await userEvent.click(await screen.findByRole('button', { name: 'Stop trusting this network' }))
        expect(screen.getByText(/This page was opened through 192\.168\.1\.20:3001 and will stop responding — reopen it at http:\/\/localhost:3001\./)).toBeInTheDocument()
      } finally {
        Object.defineProperty(window, 'location', original!)
      }
    })

    it('says a password keeps the LAN signed in, and that removing it later stays closed', async () => {
      mocks.getAuthStatus.mockResolvedValue({ ...trusted, enabled: true, bindLoopback: true })
      render(<AccessSection />)

      await userEvent.click(await screen.findByRole('button', { name: 'Stop trusting this network' }))

      expect(screen.getByText(/Stop trusting this network\? LAN devices still sign in while a password is set/)).toBeInTheDocument()
    })

    it('explains an env-forced trust instead of offering the button', async () => {
      mocks.getAuthStatus.mockResolvedValue({ ...trusted, lanTrustedByEnv: true })
      render(<AccessSection />)

      await screen.findByText(/Forced on by/)
      expect(screen.queryByRole('button', { name: 'Stop trusting this network' })).not.toBeInTheDocument()
      expect(mocks.untrustLan).not.toHaveBeenCalled()
    })

    it('does not claim other devices can connect while VIDEOVAULT_BIND=loopback pins the server', async () => {
      mocks.getAuthStatus.mockResolvedValue({ ...trusted, bindLoopback: true })
      render(<AccessSection />)

      expect(await screen.findByText(/trusted, but the server is pinned to this machine/)).toBeInTheDocument()
      expect(screen.getByText('No password — this network is trusted, but the server stays on this machine')).toBeInTheDocument()
      expect(screen.queryByText(/Any device on this network can browse/)).not.toBeInTheDocument()
      expect(screen.queryByText(/every device can browse and edit/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Stop trusting this network' })).toBeInTheDocument()
    })

    it('reports a failed revocation', async () => {
      mocks.getAuthStatus.mockResolvedValue(trusted)
      mocks.untrustLan.mockRejectedValueOnce(new Error('nope'))
      render(<AccessSection />)

      await userEvent.click(await screen.findByRole('button', { name: 'Stop trusting this network' }))
      await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))

      await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not revoke LAN trust: nope', 'error'))
    })
  })

  it('tells the rest of the app that the security posture changed', async () => {
    const listener = vi.fn()
    window.addEventListener('vv:security-changed', listener)
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Password (min 4 characters)'), 'secret')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[0], 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Enable protection' }))

    await waitFor(() => expect(listener).toHaveBeenCalled())
    window.removeEventListener('vv:security-changed', listener)
  })

  it('keeps protection on when the removal is cancelled', async () => {
    mocks.getAuthStatus.mockResolvedValue({ enabled: true, managerPasswordEnabled: false, lanTrusted: false, bindLoopback: true })
    render(<AccessSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Remove password' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.setAccessPassword).not.toHaveBeenCalled()
    expect(screen.getByText('Protection is on — LAN devices must sign in')).toBeInTheDocument()
  })

  it('offers Change password once protection is on', async () => {
    mocks.getAuthStatus.mockResolvedValue({ enabled: true, managerPasswordEnabled: false, lanTrusted: false, bindLoopback: true })
    render(<AccessSection />)

    expect(await screen.findByRole('button', { name: 'Change password' })).toBeInTheDocument()
    expect(screen.getAllByPlaceholderText('Repeat password').length).toBe(2)
  })

  it('refuses a manager password shorter than 4 characters', async () => {
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Manager password (min 4 characters)'), 'abc')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[1], 'abc')
    await userEvent.click(screen.getByRole('button', { name: 'Enable manager password' }))

    expect(toast).toHaveBeenCalledWith('Manager password must be at least 4 characters', 'error')
    expect(mocks.setManagerPassword).not.toHaveBeenCalled()
  })

  it('refuses a mismatched manager password', async () => {
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Manager password (min 4 characters)'), 'mgrpass')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[1], 'other')
    await userEvent.click(screen.getByRole('button', { name: 'Enable manager password' }))

    expect(toast).toHaveBeenCalledWith('The two passwords do not match', 'error')
    expect(mocks.setManagerPassword).not.toHaveBeenCalled()
  })

  it('reports a failed manager password write', async () => {
    mocks.setManagerPassword.mockRejectedValueOnce(new Error('nope'))
    render(<AccessSection />)
    await userEvent.type(await screen.findByPlaceholderText('Manager password (min 4 characters)'), 'mgrpass')
    await userEvent.type(screen.getAllByPlaceholderText('Repeat password')[1], 'mgrpass')
    await userEvent.click(screen.getByRole('button', { name: 'Enable manager password' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Failed to update manager password: nope', 'error'))
  })

  it('removes the manager password through the same route with a null payload', async () => {
    mocks.getAuthStatus.mockResolvedValue({ enabled: true, managerPasswordEnabled: true, lanTrusted: false, bindLoopback: true })
    mocks.setManagerPassword.mockResolvedValue({ managerPasswordEnabled: false, message: 'Manager password removed' })
    render(<AccessSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Remove manager password' }))

    await waitFor(() => expect(mocks.setManagerPassword).toHaveBeenCalledWith(null))
    expect(toast).toHaveBeenCalledWith('Manager password removed', 'success')
    expect(await screen.findByText('No manager password — every sign-in can edit the library')).toBeInTheDocument()
  })
})
