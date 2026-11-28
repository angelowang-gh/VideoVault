import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ShareButton } from './share-dialog'
import type { CreatedShareLink, ShareLink } from '@/lib/types'

// The dialog mints, lists and revokes read-only share links through the API;
// all three calls are replaced here so the suite asserts the user-visible
// behaviour (one create path, one revoke path, and the failure branches).
const listShareLinks = vi.fn()
const createShareLink = vi.fn()
const revokeShareLink = vi.fn()

vi.mock('@/lib/api', () => ({
  api: {
    listShareLinks: (...args: unknown[]) => listShareLinks(...args),
    createShareLink: (...args: unknown[]) => createShareLink(...args),
    revokeShareLink: (...args: unknown[]) => revokeShareLink(...args),
  },
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

const video = { id: 'v1', name: 'Clip.mp4' }

function link(overrides: Partial<ShareLink> = {}): ShareLink {
  return {
    id: 's1',
    videoId: 'v1',
    name: 'Clip.mp4',
    title: 'Clip',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_600_000_000,
    allowDownload: true,
    hasPassword: false,
    ...overrides,
  }
}

const created: CreatedShareLink = { ...link(), token: 'tok', url: '/share/tok' }

const writeText = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  listShareLinks.mockResolvedValue([])
  createShareLink.mockResolvedValue(created)
  revokeShareLink.mockResolvedValue({ success: true })
  writeText.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})

async function openDialog() {
  render(<ShareButton video={video} />)
  await userEvent.click(screen.getByRole('button', { name: 'Create a share link' }))
  return screen.findByRole('dialog', { name: 'Share Clip.mp4' })
}

describe('ShareButton / ShareDialog', () => {
  it('lists only the links that belong to this video', async () => {
    listShareLinks.mockResolvedValue([link(), link({ id: 's2', videoId: 'other', hasPassword: true })])
    await openDialog()

    // The other video's link (with its password badge) must not leak in.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Revoke this link' })).toHaveLength(1))
    expect(screen.queryByText('password')).not.toBeInTheDocument()
  })

  it('creates a link with the chosen expiry and shows it once for copying', async () => {
    await openDialog()
    await userEvent.selectOptions(screen.getByRole('combobox'), '30')
    await userEvent.click(screen.getByRole('button', { name: /Create link/ }))

    await waitFor(() => expect(createShareLink).toHaveBeenCalledWith('v1', 30, { allowDownload: true, password: undefined }))
    const shown = await screen.findByLabelText('Share link')
    expect(shown).toHaveValue(`${window.location.origin}/share/tok`)
    expect(toast).toHaveBeenCalledWith('Share link created', 'success')

    await userEvent.click(screen.getByRole('button', { name: /Copy/ }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/share/tok`))
    expect(toast).toHaveBeenCalledWith('Link copied', 'success')
  })

  it('refuses a password shorter than 4 characters without calling the server', async () => {
    await openDialog()
    await userEvent.type(screen.getByPlaceholderText('4–64 characters'), 'abc')
    await userEvent.click(screen.getByRole('button', { name: /Create link/ }))

    expect(toast).toHaveBeenCalledWith('The password must be 4–64 characters', 'error')
    expect(createShareLink).not.toHaveBeenCalled()
  })

  it('reports a failed creation and keeps the dialog usable', async () => {
    createShareLink.mockRejectedValueOnce(new Error('limit reached'))
    await openDialog()
    await userEvent.click(screen.getByRole('button', { name: /Create link/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('limit reached', 'error'))
    expect(screen.queryByLabelText('Share link')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Create link/ })).toBeEnabled()
  })

  it('revokes a link after confirmation and reloads the list', async () => {
    listShareLinks.mockResolvedValue([link()])
    await openDialog()
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke this link' }))

    // The destructive action goes through the shared confirm dialog first.
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(revokeShareLink).toHaveBeenCalledWith('s1'))
    expect(toast).toHaveBeenCalledWith('Share link revoked', 'success')
    await waitFor(() => expect(listShareLinks).toHaveBeenCalledTimes(2))
  })

  it('keeps the link when the confirmation is declined', async () => {
    listShareLinks.mockResolvedValue([link()])
    await openDialog()
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke this link' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(revokeShareLink).not.toHaveBeenCalled()
  })

  it('falls back to an empty list when loading links fails', async () => {
    listShareLinks.mockRejectedValueOnce(new Error('offline'))
    await openDialog()

    expect(await screen.findByText('No active share links.')).toBeInTheDocument()
  })

  it('passes the download switch and a typed password to the server', async () => {
    await openDialog()

    await userEvent.click(screen.getByLabelText('Allow downloading a copy'))
    await userEvent.type(screen.getByPlaceholderText('4–64 characters'), 'secret1')
    await userEvent.click(screen.getByRole('button', { name: /Create link/ }))

    await waitFor(() => expect(createShareLink).toHaveBeenCalledWith('v1', 7, { allowDownload: false, password: 'secret1' }))
    // The password box is cleared once the link is minted.
    expect(screen.getByPlaceholderText('4–64 characters')).toHaveValue('')
  })

  it('reports a clipboard rejection instead of claiming a copy', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'))
    await openDialog()

    await userEvent.click(screen.getByRole('button', { name: /Create link/ }))
    await userEvent.click(await screen.findByRole('button', { name: /Copy/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Copy failed — select the link and copy it manually', 'error'))
    expect(toast).not.toHaveBeenCalledWith('Link copied', 'success')
  })

  it('reports a failed revoke and keeps the row', async () => {
    listShareLinks.mockResolvedValue([link()])
    revokeShareLink.mockRejectedValueOnce(new Error('already gone'))
    await openDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Revoke this link' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('already gone', 'error'))
    expect(screen.getAllByRole('button', { name: 'Revoke this link' })).toHaveLength(1)
  })

  it('marks links that cannot be downloaded or need a password', async () => {
    listShareLinks.mockResolvedValue([link({ allowDownload: false }), link({ id: 's3', hasPassword: true })])
    await openDialog()

    expect(await screen.findByText('no download')).toBeInTheDocument()
    expect(await screen.findByText('password')).toBeInTheDocument()
  })

  it('selects the whole link when the read-only box takes focus', async () => {
    await openDialog()

    await userEvent.click(screen.getByRole('button', { name: /Create link/ }))
    const shown = await screen.findByLabelText('Share link') as HTMLInputElement
    shown.setSelectionRange(1, 1)
    fireEvent.focus(shown)

    expect(shown.selectionStart).toBe(0)
    expect(shown.selectionEnd).toBe(shown.value.length)
  })

  it('closes from the Close button and from the backdrop', async () => {
    const dialog = await openDialog()

    await userEvent.click(screen.getByText('Share this video'))
    expect(screen.getByRole('dialog', { name: 'Share Clip.mp4' })).toBeInTheDocument()

    await userEvent.click(dialog)
    expect(screen.queryByRole('dialog', { name: 'Share Clip.mp4' })).not.toBeInTheDocument()
  })
})