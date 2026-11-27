import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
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
})