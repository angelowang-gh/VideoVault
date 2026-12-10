import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FolderPicker } from './folder-picker'
import type { FolderListing } from '@/lib/types'

// The picker is the only way a Windows path reaches the scan-folder form:
// it walks the server's directory listing one level at a time and hands the
// current folder back through onPick.
const getBrowseDir = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api', () => ({ api: { getBrowseDir } }))

function listing(current: string | null, parent: string | null, entries: Array<[string, string]>): FolderListing {
  return {
    current,
    parent,
    entries: entries.map(([name, path]) => ({ name, path })),
  } as unknown as FolderListing
}

const ROOT = () => listing(null, null, [['C:\\Media', 'C:\\Media'], ['D:\\Movies', 'D:\\Movies']])

const onClose = vi.fn()
const onPick = vi.fn()

function renderPicker(open = true, title = 'Choose a folder') {
  return render(<FolderPicker open={open} title={title} onClose={onClose} onPick={onPick} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  getBrowseDir.mockResolvedValue(ROOT())
})

describe('FolderPicker', () => {
  it('renders nothing while closed and asks for nothing', () => {
    const { container } = renderPicker(false)
    expect(container).toBeEmptyDOMElement()
    expect(getBrowseDir).not.toHaveBeenCalled()
  })

  it('opens at the drive list with the root label and Select disabled', async () => {
    renderPicker()

    expect(screen.getByRole('dialog', { name: 'Choose a folder' })).toBeInTheDocument()
    expect(await screen.findByText('C:\\Media')).toBeInTheDocument()
    expect(screen.getByText('D:\\Movies')).toBeInTheDocument()
    // The root has no parent and nothing is selected yet.
    expect(screen.getByTitle('Up one level')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Select this folder' })).toBeDisabled()
    expect(screen.getByText('This PC')).toBeInTheDocument()
    expect(getBrowseDir).toHaveBeenCalledWith(undefined, undefined)
  })

  it('descends into a folder and lets the current one be selected', async () => {
    getBrowseDir.mockImplementation(async (path?: string) =>
      path === 'C:\\Media'
        ? listing('C:\\Media', 'C:\\', [['Movies', 'C:\\Media\\Movies']])
        : ROOT())
    renderPicker()

    await userEvent.click(await screen.findByText('C:\\Media'))
    expect(await screen.findByText('Movies')).toBeInTheDocument()
    expect(screen.getByTitle('C:\\Media')).toBeInTheDocument()
    expect(screen.getByTitle('Up one level')).toBeEnabled()

    await userEvent.click(screen.getByRole('button', { name: 'Select this folder' }))
    expect(onPick).toHaveBeenCalledWith('C:\\Media')
  })

  it('walks back up to the parent level', async () => {
    getBrowseDir.mockImplementation(async (path?: string) =>
      path === 'C:\\Media'
        ? listing('C:\\Media', 'C:\\', [])
        : ROOT())
    renderPicker()
    await userEvent.click(await screen.findByText('C:\\Media'))
    await waitFor(() => expect(screen.getByTitle('C:\\Media')).toBeInTheDocument())

    await userEvent.click(screen.getByTitle('Up one level'))
    expect(await screen.findByText('This PC')).toBeInTheDocument()
    expect(getBrowseDir).toHaveBeenLastCalledWith('C:\\', undefined)
  })

  it('explains an empty folder instead of rendering a blank panel', async () => {
    getBrowseDir.mockImplementation(async (path?: string) =>
      path === 'C:\\Empty'
        ? listing('C:\\Empty', 'C:\\', [])
        : listing(null, null, [['Empty', 'C:\\Empty']]))
    renderPicker()

    await userEvent.click(await screen.findByText('Empty'))
    expect(await screen.findByText('No subfolders here')).toBeInTheDocument()
  })

  it('shows a loading state and disables both navigation buttons while it waits', async () => {
    let release: (value: FolderListing) => void = () => {}
    getBrowseDir.mockImplementation(() => new Promise<FolderListing>(resolve => { release = resolve }))
    renderPicker()

    expect(await screen.findByText('Loading folders…')).toBeInTheDocument()
    expect(screen.getByTitle('Up one level')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Select this folder' })).toBeDisabled()

    release(listing('C:\\Media', 'C:\\', []))
    await waitFor(() => expect(screen.queryByText('Loading folders…')).not.toBeInTheDocument())
  })

  it('reports a failed listing and keeps Select unavailable', async () => {
    getBrowseDir.mockRejectedValueOnce(new Error('permission denied'))
    renderPicker()

    expect(await screen.findByText('permission denied')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Select this folder' })).toBeDisabled()
    expect(screen.queryByText('No subfolders here')).not.toBeInTheDocument()
  })

  it('closes from Cancel, the backdrop and Escape, but not from a click inside', async () => {
    renderPicker()
    const dialog = await screen.findByRole('dialog', { name: 'Choose a folder' })

    await userEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    // The backdrop is the overlay itself, i.e. the dialog's parent.
    fireEvent.click(dialog.parentElement!)
    expect(onClose).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('takes the dialog title from the caller', () => {
    renderPicker(true, 'Add a scan folder')
    expect(screen.getByRole('dialog', { name: 'Add a scan folder' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Add a scan folder' })).toBeInTheDocument()
  })
})

describe('FolderPicker in model-zip mode', () => {
  const DOWNLOADS = () => ({
    current: 'C:\\Downloads',
    parent: 'C:\\',
    entries: [
      { name: 'Keep', path: 'C:\\Downloads\\Keep', kind: 'dir' as const },
      { name: 'buffalo_l.zip', path: 'C:\\Downloads\\buffalo_l.zip', kind: 'zip' as const },
      { name: 'notes.zip', path: 'C:\\Downloads\\notes.zip', kind: 'zip' as const },
    ],
  })

  beforeEach(() => {
    vi.clearAllMocks()
    getBrowseDir.mockResolvedValue(DOWNLOADS())
  })

  function renderZipPicker() {
    return render(
      <FolderPicker open title="Import the model archive" onClose={onClose} onPick={onPick} select="model-zip" />
    )
  }

  it('lists zip files and offers no folder-select button', async () => {
    renderZipPicker()

    expect(getBrowseDir).toHaveBeenCalledWith(undefined, 'zip')
    expect(await screen.findByText('buffalo_l.zip')).toBeInTheDocument()
    expect(screen.getByText('notes.zip')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Select this folder' })).not.toBeInTheDocument()
    expect(screen.getByText('Choose a .zip file above to import it')).toBeInTheDocument()
  })

  it('hands the clicked archive straight to onPick', async () => {
    renderZipPicker()

    await userEvent.click(await screen.findByText('buffalo_l.zip'))
    expect(onPick).toHaveBeenCalledWith('C:\\Downloads\\buffalo_l.zip')
    expect(onPick).toHaveBeenCalledTimes(1)
  })

  it('still descends into folders instead of picking them', async () => {
    getBrowseDir.mockImplementation(async (path?: string) =>
      path === 'C:\\Downloads\\Keep'
        ? { current: 'C:\\Downloads\\Keep', parent: 'C:\\Downloads', entries: [] }
        : DOWNLOADS())
    renderZipPicker()

    await userEvent.click(await screen.findByText('Keep'))
    expect(await screen.findByText('No subfolders here')).toBeInTheDocument()
    expect(getBrowseDir).toHaveBeenLastCalledWith('C:\\Downloads\\Keep', 'zip')
    expect(onPick).not.toHaveBeenCalled()
  })
})
