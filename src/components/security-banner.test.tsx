import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

  it('keeps the banner when a loopback-pinned server only saved the trust', async () => {
    trustLan.mockResolvedValueOnce({
      lanTrusted: true,
      bindLoopback: true,
      message: 'LAN trust saved, but VIDEOVAULT_BIND=loopback keeps this server on the host machine',
    })
    render(<SecurityBanner />)
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'LAN trust saved, but VIDEOVAULT_BIND=loopback keeps this server on the host machine', 'error'))
    // The listener never left the host machine, so the warning must stay.
    expect(screen.getByRole('button', { name: 'Trust this network' })).toBeInTheDocument()
  })

  it('stays hidden when the stored preference cannot be read', () => {
    const spy = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    const { container } = render(<SecurityBanner />)

    expect(container).toBeEmptyDOMElement()
    spy.mockRestore()
  })

  it('still dismisses in a browser that refuses to store the flag', async () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('read only') })
    render(<SecurityBanner />)

    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
  })

  it('steps aside when the settings panel reports a security change', async () => {
    render(<SecurityBanner />)
    await screen.findByRole('button', { name: 'Trust this network' })

    act(() => { window.dispatchEvent(new Event('vv:security-changed')) })

    expect(screen.queryByRole('button', { name: 'Trust this network' })).not.toBeInTheDocument()
  })

  it('locks the trust button while the request runs', async () => {
    let finish!: (value: { lanTrusted: boolean; bindLoopback: boolean; message: string }) => void
    trustLan.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render(<SecurityBanner />)

    const button = await screen.findByRole('button', { name: 'Trust this network' })
    await userEvent.click(button)
    expect(button).toBeDisabled()
    expect(button.querySelector('.animate-spin')).not.toBeNull()

    // A second click that slips past the disabled state must not re-send.
    fireEvent.click(button)
    expect(trustLan).toHaveBeenCalledTimes(1)

    finish({ lanTrusted: true, bindLoopback: false, message: 'LAN access enabled' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Trust this network' })).not.toBeInTheDocument())
  })
})


