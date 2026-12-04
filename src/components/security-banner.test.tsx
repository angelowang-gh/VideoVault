import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { SecurityBanner } from './security-banner'

// The banner reads the client's security posture from the api module, which is
// replaced here. "Set a password" leads somewhere through the `?settings=`
// link it writes, so the banner is rendered under a real memory router and
// the assertion reads the location.
const { clientSecurity, trustLan } = vi.hoisted(() => ({
  clientSecurity: { hasPassword: false, dlnaEnabled: false, bindLoopback: true, lanTrusted: false },
  trustLan: vi.fn(),
}))

vi.mock('@/lib/api', () => ({ clientSecurity, trustLan }))

const toast = vi.fn()
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location">{location.search}</span>
}

// `probe` adds a location readout for the cases that assert on the link; the
// "renders nothing at all" cases leave it out so the container is only the
// banner's.
function renderBanner({ initialEntry = '/', probe = true } = {}) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <SecurityBanner />
      {probe && <LocationProbe />}
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  clientSecurity.hasPassword = false
  clientSecurity.lanTrusted = false
  trustLan.mockResolvedValue({ message: 'LAN access enabled' })
  localStorage.clear()
})

describe('SecurityBanner', () => {
  it('warns that the server listens on loopback only', async () => {
    renderBanner()
    expect(await screen.findByText(/listening on/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Trust this network' })).toBeInTheDocument()
  })

  it('links the password route to the Access Password section', async () => {
    renderBanner({ initialEntry: '/?sortField=name' })
    await userEvent.click(await screen.findByRole('button', { name: 'Set a password' }))

    // The panel opens on its default section unless the entry point names one;
    // the rest of the query string stays as it was.
    expect(screen.getByTestId('location')).toHaveTextContent('?sortField=name&settings=access')
  })

  it('trusts the network on request and says so', async () => {
    renderBanner()
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(trustLan).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith('LAN access enabled', 'success')
    // The banner disappears once the LAN is open.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Trust this network' })).not.toBeInTheDocument())
  })

  it('reports a failed trust request', async () => {
    trustLan.mockRejectedValueOnce(new Error('server refused'))
    renderBanner()
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not enable LAN access: server refused', 'error'))
  })

  it('stays away when a password is already set', () => {
    clientSecurity.hasPassword = true
    const { container } = renderBanner({ probe: false })
    expect(container).toBeEmptyDOMElement()
  })

  it('stays away when the LAN was already trusted', () => {
    clientSecurity.lanTrusted = true
    const { container } = renderBanner({ probe: false })
    expect(container).toBeEmptyDOMElement()
  })

  it('can be dismissed for good', async () => {
    renderBanner()
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
  })

  it('keeps the banner when a loopback-pinned server only saved the trust', async () => {
    trustLan.mockResolvedValueOnce({
      lanTrusted: true,
      bindLoopback: true,
      message: 'LAN trust saved, but VIDEOVAULT_BIND=loopback keeps this server on the host machine',
    })
    renderBanner()
    await userEvent.click(await screen.findByRole('button', { name: 'Trust this network' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'LAN trust saved, but VIDEOVAULT_BIND=loopback keeps this server on the host machine', 'error'))
    // The listener never left the host machine, so the warning must stay.
    expect(screen.getByRole('button', { name: 'Trust this network' })).toBeInTheDocument()
  })

  it('stays hidden when the stored preference cannot be read', () => {
    const spy = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    const { container } = renderBanner({ probe: false })

    expect(container).toBeEmptyDOMElement()
    spy.mockRestore()
  })

  it('still dismisses in a browser that refuses to store the flag', async () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('read only') })
    renderBanner()

    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
  })

  it('steps aside when the settings panel reports a security change', async () => {
    renderBanner()
    await screen.findByRole('button', { name: 'Trust this network' })

    act(() => { window.dispatchEvent(new Event('vv:security-changed')) })

    expect(screen.queryByRole('button', { name: 'Trust this network' })).not.toBeInTheDocument()
  })

  it('returns when the settings panel revokes the trust', async () => {
    renderBanner()
    await screen.findByRole('button', { name: 'Trust this network' })
    act(() => { window.dispatchEvent(new Event('vv:security-changed')) })
    expect(screen.queryByRole('button', { name: 'Trust this network' })).not.toBeInTheDocument()

    // The settings section drops clientSecurity.lanTrusted before announcing.
    clientSecurity.lanTrusted = false
    act(() => { window.dispatchEvent(new Event('vv:security-closed')) })

    expect(screen.getByRole('button', { name: 'Trust this network' })).toBeInTheDocument()
  })

  it('returns after a revocation even when it never trusted anything itself', async () => {
    // Opened on an already-trusted instance: the banner has been hidden since
    // mount and its own "trusted" flag was never raised, so the announcement
    // has to repaint on its own.
    clientSecurity.lanTrusted = true
    const { container } = renderBanner({ probe: false })
    expect(container).toBeEmptyDOMElement()

    clientSecurity.lanTrusted = false
    act(() => { window.dispatchEvent(new Event('vv:security-closed')) })

    expect(screen.getByRole('button', { name: 'Trust this network' })).toBeInTheDocument()
  })

  it('locks the trust button while the request runs', async () => {
    let finish!: (value: { lanTrusted: boolean; bindLoopback: boolean; message: string }) => void
    trustLan.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    renderBanner()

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


