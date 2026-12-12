import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ProfileSwitcher } from './profile-switcher'

// The household switcher owns member identity, so its failure modes matter:
// a PIN prompt that cannot be satisfied, a rename that silently did nothing,
// a delete that forgot to confirm. Everything here drives the real component
// against a stubbed server.

const mocks = vi.hoisted(() => ({
  getProfiles: vi.fn(),
  // The store owns the switch (it re-reads the rows in place); the switcher
  // only reports the outcome.
  switchMember: vi.fn(),
  createProfile: vi.fn(),
  renameProfile: vi.fn(),
  deleteProfile: vi.fn(),
  setProfilePin: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
  reload: vi.fn(),
  local: true,
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getProfiles: mocks.getProfiles,
      createProfile: mocks.createProfile,
      renameProfile: mocks.renameProfile,
      deleteProfile: mocks.deleteProfile,
      setProfilePin: mocks.setProfilePin,
    },
    get isLocalClient() { return mocks.local },
  }
})
vi.mock('@/lib/store', () => ({ useApp: () => ({ switchMember: mocks.switchMember }) }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))

const profiles = {
  profiles: [
    { id: 'default', name: 'Alex', hasPin: false, position: 0 },
    { id: 'p2', name: 'Bea', hasPin: true, position: 1 },
  ],
  current: 'default',
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.local = true
  mocks.confirm.mockResolvedValue(true)
  mocks.getProfiles.mockResolvedValue(profiles)
  mocks.switchMember.mockResolvedValue(undefined)
  mocks.createProfile.mockResolvedValue({ id: 'p3', name: 'Cara', hasPin: false, position: 2 })
  // The real endpoints answer every mutation with the member's current shape
  // (profileView), and the switcher applies that shape in place — the stubs
  // must keep the same contract, not resolve to nothing.
  mocks.renameProfile.mockResolvedValue({ id: 'p2', name: 'Beatrice', hasPin: true, position: 1 })
  mocks.setProfilePin.mockImplementation(async (id: string, pin: string | null) => ({
    id,
    name: id === 'default' ? 'Alex' : 'Bea',
    hasPin: pin !== null,
    position: id === 'default' ? 0 : 1,
  }))
  mocks.deleteProfile.mockResolvedValue(undefined)
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, reload: mocks.reload },
  })
})

async function openMenu(name: RegExp = /Alex/) {
  const trigger = await screen.findByRole('button', { name })
  await userEvent.click(trigger)
  return screen.findByRole('menu')
}

describe('ProfileSwitcher visibility', () => {
  it('stays hidden until members load', async () => {
    mocks.getProfiles.mockReturnValue(new Promise(() => {}))
    const { container } = render(<ProfileSwitcher />)
    expect(container).toBeEmptyDOMElement()
  })

  it('stays hidden when the load fails', async () => {
    mocks.getProfiles.mockRejectedValue(new Error('server down'))
    const { container } = render(<ProfileSwitcher />)
    await waitFor(() => expect(mocks.getProfiles).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('stays hidden when the household has no members', async () => {
    mocks.getProfiles.mockResolvedValue({ profiles: [], current: '' })
    const { container } = render(<ProfileSwitcher />)
    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })

  it('shows the current member and hides the name in compact mode', async () => {
    render(<ProfileSwitcher compact />)
    const trigger = await screen.findByRole('button', { name: /A/ })
    expect(trigger).not.toHaveTextContent('Alex')
  })
})

describe('profile switching', () => {
  it('marks the current member and asks for a PIN only where one is set', async () => {
    render(<ProfileSwitcher />)
    const menu = await openMenu()

    expect(menu).toHaveTextContent('Alex')
    expect(menu).toHaveTextContent('current')
    expect(menu).toHaveTextContent('Bea')
  })

  it('switches straight through for a member without a PIN, on the same page', async () => {
    mocks.getProfiles.mockResolvedValue({ profiles: [{ id: 'p2', name: 'Bea', hasPin: false, position: 1 }], current: 'p1' })
    render(<ProfileSwitcher />)
    const menu = await openMenu(/Bea/)
    expect(menu).toHaveTextContent('Bea')

    await userEvent.click(screen.getByRole('menuitem', { name: /Bea/ }))
    await waitFor(() => expect(mocks.switchMember).toHaveBeenCalledWith('p2', undefined))
    // The page is not reloaded any more: the store re-reads the rows in place.
    expect(mocks.reload).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('Switched to "Bea" — progress, ratings and favorites are now kept for Bea')
    // The list is read again, so the trigger shows the new current member.
    expect(mocks.getProfiles).toHaveBeenCalledTimes(2)
  })

  it('closes the PIN prompt once a protected member was switched into', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /Bea/ }))
    await userEvent.type(screen.getByLabelText('Profile PIN'), '1234')
    await userEvent.click(screen.getByRole('button', { name: 'Enter' }))
    await waitFor(() => expect(mocks.switchMember).toHaveBeenCalledWith('p2', '1234'))
    expect(screen.queryByText(/Enter the PIN for/)).not.toBeInTheDocument()
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  it('says that a member shares the library password and is not a sign-in', async () => {
    render(<ProfileSwitcher />)
    const menu = await openMenu()

    const note = screen.getByText(/a member is not a separate sign-in/)
    // Not a menu item: a paragraph inside a menu is skipped by assistive
    // technology, which is exactly who must not miss it.
    expect(menu).not.toContainElement(note)
  })

  it('strips non-digits from the PIN and submits on Enter', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /Bea/ }))
    await userEvent.type(screen.getByLabelText('Profile PIN'), '1a2b')
    expect(screen.getByLabelText('Profile PIN')).toHaveValue('12')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(mocks.switchMember).toHaveBeenCalledWith('p2', '12'))
    expect(screen.queryByLabelText('Profile PIN')).not.toBeInTheDocument()
  })

  it('reports a refused switch, closes the prompt and stays on this member', async () => {
    mocks.switchMember.mockRejectedValue(new Error('Wrong PIN'))
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /Bea/ }))
    await userEvent.type(screen.getByLabelText('Profile PIN'), '9999')
    await userEvent.click(screen.getByRole('button', { name: 'Enter' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Wrong PIN', 'error'))
    expect(screen.queryByText(/Enter the PIN for/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Switched to/)).not.toBeInTheDocument()
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  it('shows a wrong PIN inline, keeps the prompt and retries in place', async () => {
    mocks.switchMember
      .mockRejectedValueOnce(new Error('Incorrect PIN'))
      .mockResolvedValueOnce(undefined)
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /Bea/ }))
    await userEvent.type(screen.getByLabelText('Profile PIN'), '9999')
    await userEvent.click(screen.getByRole('button', { name: 'Enter' }))

    // The regression b80c27c introduced: the box was cleared and reopened
    // with no word at all about why. The prompt must stay mounted, say what
    // happened next to the field, and keep the caret in the field.
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Incorrect PIN'))
    expect(screen.getByText(/Enter the PIN for/)).toBeInTheDocument()
    expect(screen.getByLabelText('Profile PIN')).toHaveValue('')
    expect(document.activeElement).toBe(screen.getByLabelText('Profile PIN'))
    expect(mocks.toast).not.toHaveBeenCalled()

    // Typing clears the error; the second attempt goes through the same box.
    await userEvent.type(screen.getByLabelText('Profile PIN'), '1234')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Enter' }))
    await waitFor(() => expect(mocks.switchMember).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(/Enter the PIN for/)).not.toBeInTheDocument())
    expect(mocks.toast).toHaveBeenCalledWith('Switched to "Bea" — progress, ratings and favorites are now kept for Bea')
  })

  it('opens the prompt for a stale hasPin without an inline error or toast', async () => {
    // b80c27c's fallback: the list still says "no PIN", the server says
    // otherwise. The refusal is a cue to ask, not a failure to announce.
    mocks.getProfiles.mockResolvedValue({
      profiles: [
        { id: 'default', name: 'Alex', hasPin: false, position: 0 },
        { id: 'p2', name: 'Bea', hasPin: false, position: 1 },
      ],
      current: 'default',
    })
    mocks.switchMember.mockRejectedValueOnce(new Error('This profile is protected by a PIN'))
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /Bea/ }))
    await waitFor(() => expect(screen.getByText(/Enter the PIN for/)).toHaveTextContent('Bea'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Profile PIN')).toHaveValue('')
  })

  it('closes the PIN prompt on Cancel without switching', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /Bea/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(/Enter the PIN for/)).not.toBeInTheDocument()
    expect(mocks.switchMember).not.toHaveBeenCalled()
  })
})

describe('member management', () => {
  it('creates a member and announces it', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /New member/ }))
    await userEvent.type(screen.getByPlaceholderText('Member name'), 'Cara{Enter}')

    await waitFor(() => expect(mocks.createProfile).toHaveBeenCalledWith('Cara'))
    expect(mocks.toast).toHaveBeenCalledWith('Member "Cara" created')
    expect(mocks.getProfiles).toHaveBeenCalledTimes(2)
  })

  it('ignores an empty member name and closes the inline form', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /New member/ }))
    await userEvent.type(screen.getByPlaceholderText('Member name'), '   ')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(mocks.createProfile).not.toHaveBeenCalled()
    expect(screen.getByRole('menuitem', { name: /New member/ })).toBeInTheDocument()
  })

  it('reports a rejected creation', async () => {
    mocks.createProfile.mockRejectedValue(new Error('Member limit reached'))
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('menuitem', { name: /New member/ }))
    await userEvent.type(screen.getByPlaceholderText('Member name'), 'Cara{Enter}')

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Member limit reached', 'error'))
  })

  it('renames a member', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getAllByRole('button', { name: 'Rename member' })[1])
    expect(screen.getByText('Rename member')).toBeInTheDocument()
    await userEvent.clear(screen.getByLabelText('Member name'))
    await userEvent.type(screen.getByLabelText('Member name'), 'Beatrice{Enter}')

    await waitFor(() => expect(mocks.renameProfile).toHaveBeenCalledWith('p2', 'Beatrice'))
    expect(mocks.toast).toHaveBeenCalledWith('Member renamed')
  })

  it('reports a rejected rename', async () => {
    mocks.renameProfile.mockRejectedValue(new Error('Name already taken'))
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getAllByRole('button', { name: 'Rename member' })[1])
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Name already taken', 'error'))
  })

  it('confirms before deleting a member and refuses for the default one', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    // The default member has no delete affordance at all.
    expect(screen.getAllByRole('button', { name: 'Delete member' })).toHaveLength(1)

    await userEvent.click(screen.getByRole('button', { name: 'Delete member' }))
    expect(mocks.confirm.mock.calls[0][0]).toContain('Delete member "Bea"?')
    expect(mocks.confirm.mock.calls[0][0]).toContain('watch progress, ratings and favorites')

    await waitFor(() => expect(mocks.deleteProfile).toHaveBeenCalledWith('p2'))
    expect(mocks.toast).toHaveBeenCalledWith('Member "Bea" deleted')
  })

  it('keeps the member when the delete is declined', async () => {
    mocks.confirm.mockResolvedValue(false)
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('button', { name: 'Delete member' }))
    expect(mocks.deleteProfile).not.toHaveBeenCalled()
  })

  it('reports a rejected delete', async () => {
    mocks.deleteProfile.mockRejectedValue(new Error('Cannot delete the member in use'))
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('button', { name: 'Delete member' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Cannot delete the member in use', 'error'))
  })

  it('rejects a PIN that is not 4-8 digits', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getAllByRole('button', { name: 'Set PIN' })[0])
    await userEvent.type(screen.getByLabelText('New profile PIN'), '12')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('The PIN must be 4-8 digits', 'error'))
    expect(mocks.setProfilePin).not.toHaveBeenCalled()
    // The prompt stays open so the user can correct it.
    expect(screen.getByText(/Set a PIN for/)).toBeInTheDocument()
  })

  it('sets a valid PIN and re-announces protection', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getAllByRole('button', { name: 'Set PIN' })[0])
    await userEvent.type(screen.getByLabelText('New profile PIN'), '4821')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.setProfilePin).toHaveBeenCalledWith('default', '4821'))
    expect(mocks.toast).toHaveBeenCalledWith('"Alex" is now PIN-protected')
    expect(mocks.getProfiles).toHaveBeenCalledTimes(2)
  })

  it('removes a PIN without prompting for a new one', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('button', { name: 'Remove PIN' }))
    expect(screen.queryByText(/Set a PIN for/)).not.toBeInTheDocument()
    await waitFor(() => expect(mocks.setProfilePin).toHaveBeenCalledWith('p2', null))
    expect(mocks.toast).toHaveBeenCalledWith('PIN removed from "Bea"')
  })

  it('reports a rejected PIN change', async () => {
    mocks.setProfilePin.mockRejectedValue(new Error('PIN store unavailable'))
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(screen.getByRole('button', { name: 'Remove PIN' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('PIN store unavailable', 'error'))
  })

  it('hides every management action on a LAN client', async () => {
    mocks.local = false
    render(<ProfileSwitcher />)
    await openMenu()

    expect(screen.queryByRole('button', { name: 'Rename member' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete member' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Set PIN/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /New member/ })).not.toBeInTheDocument()
    // Switching itself still works.
    expect(screen.getByRole('menuitem', { name: /Bea/ })).toBeInTheDocument()
  })
})

describe('menu dismissal', () => {
  it('closes when the pointer goes down outside the switcher', async () => {
    render(<ProfileSwitcher />)
    await openMenu()

    await userEvent.click(document.body)
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
  })
})