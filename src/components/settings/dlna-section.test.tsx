import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DlnaSection } from './dlna-section'

// The section talks to the server and to the shared client security state;
// both are replaced here.
const getDlnaSettings = vi.fn()
const setDlnaEnabled = vi.fn()
const getProfiles = vi.fn()
const getCastProgress = vi.fn()
const setCastProgress = vi.fn()

const { clientSecurity, state } = vi.hoisted(() => ({
  clientSecurity: { hasPassword: true },
  state: { local: true },
}))

vi.mock('@/lib/api', () => ({
  api: {
    getDlnaSettings: (...args: unknown[]) => getDlnaSettings(...args),
    setDlnaEnabled: (...args: unknown[]) => setDlnaEnabled(...args),
    getProfiles: (...args: unknown[]) => getProfiles(...args),
    getCastProgress: (...args: unknown[]) => getCastProgress(...args),
    setCastProgress: (...args: unknown[]) => setCastProgress(...args),
  },
  clientSecurity,
  get isLocalClient() { return state.local },
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

// Two switches live in this section; each is addressed by its accessible name.
const DLNA_NAME = 'Announce the library on the local network'
const CAST_NAME = 'Count Chromecast playback in the library'
const dlnaSwitch = () => screen.getByRole('switch', { name: DLNA_NAME })
const castSwitch = () => screen.getByRole('switch', { name: CAST_NAME })

beforeEach(() => {
  vi.clearAllMocks()
  clientSecurity.hasPassword = true
  state.local = true
  getDlnaSettings.mockResolvedValue({ enabled: false, profileId: 'p1' })
  getProfiles.mockResolvedValue({ profiles: [{ id: 'p1', name: 'House' }] })
  setDlnaEnabled.mockResolvedValue({ enabled: true, profileId: 'p1' })
  getCastProgress.mockResolvedValue({ enabled: true })
  setCastProgress.mockResolvedValue({ enabled: false })
})

describe('DlnaSection', () => {
  it('shows the switch in the state the server reported', async () => {
    render(<DlnaSection />)
    await waitFor(() => expect(dlnaSwitch()).toHaveAttribute('aria-checked', 'false'))
  })

  it('turns sharing on', async () => {
    render(<DlnaSection />)
    await userEvent.click(await screen.findByRole('switch', { name: DLNA_NAME }))

    await waitFor(() => expect(setDlnaEnabled).toHaveBeenCalledWith(true))
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('DLNA sharing on'), 'success')
  })

  it('warns before announcing an unprotected library', async () => {
    clientSecurity.hasPassword = false
    render(<DlnaSection />)

    await userEvent.click(await screen.findByRole('switch', { name: DLNA_NAME }))
    expect(await screen.findByText(/Enable sharing anyway\?/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(setDlnaEnabled).toHaveBeenCalledWith(true))
  })

  it('keeps sharing off when the warning is declined', async () => {
    clientSecurity.hasPassword = false
    render(<DlnaSection />)

    await userEvent.click(await screen.findByRole('switch', { name: DLNA_NAME }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(setDlnaEnabled).not.toHaveBeenCalled()
  })

  it('reports a failed switch', async () => {
    setDlnaEnabled.mockRejectedValueOnce(new Error('server said no'))
    render(<DlnaSection />)
    await userEvent.click(await screen.findByRole('switch', { name: DLNA_NAME }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Failed to update DLNA sharing: server said no', 'error'))
  })

  it('offers the profile the TV browses as', async () => {
    render(<DlnaSection />)
    const select = await screen.findByRole('combobox')
    expect(select).toHaveValue('p1')
  })

  it('saves the profile the TV browses as', async () => {
    getProfiles.mockResolvedValue({ profiles: [{ id: 'p1', name: 'House' }, { id: 'p2', name: 'Guest' }] })
    setDlnaEnabled.mockResolvedValue({ enabled: false, profileId: 'p2' })
    render(<DlnaSection />)
    const select = await screen.findByRole('combobox')

    await userEvent.selectOptions(select, 'p2')
    // Turning sharing on or off is untouched: only the profile travels.
    expect(setDlnaEnabled).toHaveBeenCalledWith(false, 'p2')
    await waitFor(() => expect(select).toHaveValue('p2'))
    expect(toast).toHaveBeenCalledWith('DLNA now browses that household profile', 'success')
  })

  it('does not save the profile that is already selected', async () => {
    render(<DlnaSection />)
    const select = await screen.findByRole('combobox')

    // A same-value change still fires in the DOM; the handler must early-return.
    fireEvent.change(select, { target: { value: 'p1' } })
    await waitFor(() => expect(setDlnaEnabled).not.toHaveBeenCalled())
  })

  it('keeps the previous profile when the change is rejected', async () => {
    getProfiles.mockResolvedValue({ profiles: [{ id: 'p1', name: 'House' }, { id: 'p2', name: 'Guest' }] })
    setDlnaEnabled.mockRejectedValueOnce(new Error('profile busy'))
    render(<DlnaSection />)
    const select = await screen.findByRole('combobox')

    await userEvent.selectOptions(select, 'p2')
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Failed to change the DLNA profile: profile busy', 'error'))
    // The select is controlled by the saved value, so it snaps back.
    expect(select).toHaveValue('p1')
  })

  it('renders the state read-only on a LAN client', async () => {
    state.local = false
    getDlnaSettings.mockResolvedValue({ enabled: true, profileId: 'p1' })
    render(<DlnaSection />)

    // Two read-only rows share that text; address the DLNA one by its marker.
    expect(await screen.findByText('On · change on the host', { selector: '[data-setting=dlna]' })).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(screen.getByText('On · change on the host', { selector: '[data-setting=castProgress]' })).toBeInTheDocument()
    expect(screen.getByRole('combobox')).toBeDisabled()
  })

  it('shows the unknown state on a LAN client before the server answers', () => {
    state.local = false
    getDlnaSettings.mockReturnValue(new Promise(() => {}))
    render(<DlnaSection />)

    expect(screen.getByText('… · change on the host', { selector: '[data-setting=dlna]' })).toBeInTheDocument()
    expect(screen.getByText('… · change on the host', { selector: '[data-setting=castProgress]' })).toBeInTheDocument()
  })

  it('hides the profile picker when the server has none', async () => {
    getProfiles.mockResolvedValue({ profiles: [] })
    render(<DlnaSection />)
    await waitFor(() => expect(dlnaSwitch()).toHaveAttribute('aria-checked', 'false'))

    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByText('TV browses as')).not.toBeInTheDocument()
  })

  it('turns sharing back off', async () => {
    getDlnaSettings.mockResolvedValue({ enabled: true, profileId: 'p1' })
    setDlnaEnabled.mockResolvedValue({ enabled: false, profileId: 'p1' })
    render(<DlnaSection />)
    const sw = await screen.findByRole('switch', { name: DLNA_NAME })
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))

    await userEvent.click(sw)
    // Turning off needs no password warning: nothing becomes discoverable.
    expect(setDlnaEnabled).toHaveBeenCalledWith(false)
    await waitFor(() => expect(toast).toHaveBeenCalledWith('DLNA sharing off — discovery stopped, DLNA endpoints answer 404', 'success'))
    expect(sw).toHaveAttribute('aria-checked', 'false')
  })

  it('spells out the off state on a LAN client', async () => {
    state.local = false
    getDlnaSettings.mockResolvedValue({ enabled: false, profileId: 'p1' })
    render(<DlnaSection />)

    expect(await screen.findByText('Off · change on the host', { selector: '[data-setting=dlna]' })).toBeInTheDocument()
  })
  it('shows the cast progress switch on by default', async () => {
    render(<DlnaSection />)
    await waitFor(() => expect(castSwitch()).toHaveAttribute('aria-checked', 'true'))
  })

  it('shows the cast progress switch in the state the server reported', async () => {
    getCastProgress.mockResolvedValue({ enabled: false })
    render(<DlnaSection />)
    await waitFor(() => expect(castSwitch()).toHaveAttribute('aria-checked', 'false'))
  })

  it('turns cast progress off without touching DLNA', async () => {
    render(<DlnaSection />)
    await waitFor(() => expect(castSwitch()).toHaveAttribute('aria-checked', 'true'))

    await userEvent.click(castSwitch())
    expect(setCastProgress).toHaveBeenCalledWith(false)
    expect(setDlnaEnabled).not.toHaveBeenCalled()
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Cast progress off — Chromecast playback is no longer recorded', 'success'))
    expect(castSwitch()).toHaveAttribute('aria-checked', 'false')
  })

  it('turns cast progress back on', async () => {
    getCastProgress.mockResolvedValue({ enabled: false })
    setCastProgress.mockResolvedValue({ enabled: true })
    render(<DlnaSection />)
    await waitFor(() => expect(castSwitch()).toHaveAttribute('aria-checked', 'false'))

    await userEvent.click(castSwitch())
    expect(setCastProgress).toHaveBeenCalledWith(true)
    await waitFor(() => expect(castSwitch()).toHaveAttribute('aria-checked', 'true'))
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('Cast progress on'), 'success')
  })

  it('keeps the cast switch as it was when the write is rejected', async () => {
    setCastProgress.mockRejectedValueOnce(new Error('read-only database'))
    render(<DlnaSection />)
    await waitFor(() => expect(castSwitch()).toHaveAttribute('aria-checked', 'true'))

    await userEvent.click(castSwitch())
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Failed to update cast progress: read-only database', 'error'))
    expect(castSwitch()).toHaveAttribute('aria-checked', 'true')
  })

  it('leaves the cast switch disabled until the server answers', async () => {
    getCastProgress.mockReturnValue(new Promise(() => {}))
    render(<DlnaSection />)
    expect(castSwitch()).toBeDisabled()
  })

  it('states the DLNA / Chromecast watch-state boundary', async () => {
    render(<DlnaSection />)
    expect(await screen.findByText(/DLNA playback from a TV is never recorded/)).toBeInTheDocument()
    expect(screen.getByText(/Chromecast does; see the switch below/)).toBeInTheDocument()
  })
})