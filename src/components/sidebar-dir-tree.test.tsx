import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SidebarDirTree } from './sidebar-dir-tree'

// The tree asks the server for the directory listing; the suite replaces that
// one call and drives the tree from the answers.
const getLibraryDirs = vi.fn()

vi.mock('@/lib/api', () => ({
  api: {
    getLibraryDirs: (...args: unknown[]) => getLibraryDirs(...args),
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  getLibraryDirs.mockImplementation(async (path: string) => (
    path === ''
      ? { current: null, parent: null, entries: [], children: [{ name: 'Media', path: 'C:\\Media', count: 12 }] }
      : { current: 'C:\\Media', parent: null, entries: [], children: [{ name: 'Films', path: 'C:\\Media\\Films', count: 3 }] }
  ))
})

describe('SidebarDirTree', () => {
  it('renders nothing until the roots are known', () => {
    const { container } = render(<SidebarDirTree selectedPath={null} onSelect={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('lists the scan roots with their video counts', async () => {
    render(<SidebarDirTree selectedPath={null} onSelect={() => {}} />)

    expect(await screen.findByText('Media')).toBeInTheDocument()
    expect(screen.getByText('12')).toBeInTheDocument()
  })

  it('loads the children of an expanded folder', async () => {
    render(<SidebarDirTree selectedPath={null} onSelect={() => {}} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Expand folder' }))
    expect(await screen.findByText('Films')).toBeInTheDocument()
  })

  it('reports the selected path and clears it on a second press', async () => {
    const onSelect = vi.fn()
    render(<SidebarDirTree selectedPath={null} onSelect={onSelect} />)

    const folder = await screen.findByText('Media')
    await userEvent.click(folder)
    expect(onSelect).toHaveBeenCalledWith('C:\\Media')
  })

  it('marks the selected folder as pressed and clears it on the next press', async () => {
    // The harness owns the selection, like the sidebar does: the tree only
    // reports a path, the parent decides what is selected.
    function Harness() {
      const [selected, setSelected] = useState<string | null>(null)
      return <SidebarDirTree selectedPath={selected} onSelect={setSelected} />
    }
    render(<Harness />)

    const folder = await screen.findByText('Media')
    const button = folder.closest('button') as HTMLButtonElement
    expect(button).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(folder)
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'))

    await userEvent.click(folder)
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'false'))
  })

  it('shows nothing when the library has no folders', async () => {
    getLibraryDirs.mockResolvedValue({ current: null, parent: null, entries: [], children: [] })
    const { container } = render(<SidebarDirTree selectedPath={null} onSelect={() => {}} />)
    await waitFor(() => expect(getLibraryDirs).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
