import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SecurityBanner } from './security-banner'

// The banner reads the client's security posture from the api module and
// opens the settings through the store; both are replaced here. The mocks are
// hoisted, so the shared objects live in a hoisted block.
const { clientSecurity, trustLan, setShowSettings } = vi.hoisted(() => ({
  clientSecurity: { hasPassword: false, dlnaEnabled: false, bindLoopback: true, lanTrusted: false },
  trustLan: vi.fn(),
  setShowSettings: vi.fn(),
}))

vi.mock('@/lib/api', () => ({ clientSecurity, trustLan }))
vi.mock('@/lib/store', () => ({ useApp: () => ({ setShowSettings }) }))

const toast = vi.fn()
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

beforeEach(() => {
  vi.clearAllMocks()
  clientSecurity.hasPassword = false
  clientSecurity.lanTrusted = false
  trustLan.mockResolvedValue({ message: 'LAN access enabled' })
  localStorage.clear()
})

describe('SecurityBanner', () => {
  it('warns that the server listens on loopback only', async () => {
    render(<SecurityBanner />)
    expect(await screen.findByText(/listening on/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Trust this network' })).toBeInTheDocument()
  })

  it('opens the settings when the reader picks the password route', async () => {
    render(<SecurityBanner />)
    await userEvent.click(await screen.findByRole('button', { name: 'Set a password' }))
    expect(setShowSettings).toHaveBeenCalledWith(true)
  })

  it('trusts the network on request and says so', async () => {
    render(<SecurityBanner />)
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(trustLan).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('LAN access enabled', 'success')
    // The banner disappears once the LAN is open.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Trust this network' })).not.toBeInTheDocument())
  })

  it('reports a failed trust request', async () => {
    trustLan.mockRejectedValueOnce(new Error('server refused'))
    render(<SecurityBanner />)
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not enable LAN access: server refused', 'error'))
  })

  it('stays away when a password is already set', () => {
    clientSecurity.hasPassword = true
    const { container } = render(<SecurityBanner />)
    expect(container).toBeEmptyDOMElement()
  })

  it('stays away when the LAN was already trusted', () => {
    clientSecurity.lanTrusted = true
    const { container } = render(<SecurityBanner />)
    expect(container).toBeEmptyDOMElement()
  })

  it('can be dismissed for good', async () => {
    render(<SecurityBanner />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
  })
})
