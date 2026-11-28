import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { findSameNameClusters, RenameMergeConfirmDialog } from './person-rename-merge'
import type { FaceClusterInfo } from '@/lib/types'

// The dialog itself is reachable only through the people page's inline rename,
// so this suite drives it directly: the duplicate-name hand-off, the radio
// target list and the two escape hatches (rename only / merge).
function cluster(id: string, name: string, overrides: Partial<FaceClusterInfo> = {}): FaceClusterInfo {
  return {
    id,
    name,
    faceCount: 4,
    videoIds: ['v1', 'v2'],
    repFaceUrl: `data:image/png;base64,${id}`,
    ...overrides,
  }
}

const source = cluster('c1', 'Ada')
const twin = cluster('c2', 'ada')
const second = cluster('c3', 'Ada Lovelace', { faceCount: 9, videoIds: ['v3'] })

afterEach(cleanup)

describe('findSameNameClusters', () => {
  it('ignores a blank name', () => {
    expect(findSameNameClusters([twin], 'c1', '   ')).toEqual([])
  })

  it('matches case and surrounding whitespace but never the source itself', () => {
    expect(findSameNameClusters([source, twin], 'c1', '  ADA ')).toEqual([twin])
  })

  it('keeps every same-named group when several exist', () => {
    const other = cluster('c4', 'ada')
    expect(findSameNameClusters([source, twin, other], 'c1', 'Ada')).toEqual([twin, other])
  })

  it('does not match a longer name that merely starts the same', () => {
    expect(findSameNameClusters([second], 'c1', 'Ada')).toEqual([])
  })
})

describe('RenameMergeConfirmDialog', () => {
  it('shows the two summaries and the rename-only escape when nothing is ambiguous', () => {
    render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[twin]}
        newName="ada"
        onClose={vi.fn()}
        onRenameOnly={vi.fn().mockResolvedValue(undefined)}
        onMerge={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Duplicate person name detected' })).toBeInTheDocument()
    expect(screen.getByText('Renaming…')).toBeInTheDocument()
    // Both names appear once as the avatar alt and once as the caption.
    expect(screen.getAllByAltText('Ada')).toHaveLength(1)
    expect(screen.getAllByText('Ada')).toHaveLength(1)
    expect(screen.getAllByAltText('ada')).toHaveLength(1)
    expect(screen.getAllByText('ada')).toHaveLength(1)
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.getByText(/all videos and faces of "Ada" move to "ada"/)).toBeInTheDocument()
  })

  it('lists a radio per same-named target and follows the selection', async () => {
    const onMerge = vi.fn().mockResolvedValue(undefined)
    const { container } = render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[twin, second]}
        newName="Ada"
        onClose={vi.fn()}
        onRenameOnly={vi.fn().mockResolvedValue(undefined)}
        onMerge={onMerge}
      />,
    )

    const radios = within(container).getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(radios[0]).toBeChecked()
    expect(within(radios[0].closest('label')!).getByText('2 video(s) · 4 faces')).toBeInTheDocument()
    expect(within(radios[1].closest('label')!).getByText('1 video(s) · 9 faces')).toBeInTheDocument()

    await userEvent.click(radios[1])
    expect(radios[1]).toBeChecked()
    expect(screen.getByText(/move to "Ada Lovelace"/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Review merge' }))
    await waitFor(() => expect(onMerge).toHaveBeenCalledWith(second))
  })

  it('falls back to the first target when the id is not in the list', async () => {
    const onMerge = vi.fn().mockResolvedValue(undefined)
    render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[twin]}
        newName="ada"
        onClose={vi.fn()}
        onRenameOnly={vi.fn().mockResolvedValue(undefined)}
        onMerge={onMerge}
      />,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Review merge' }))
    await waitFor(() => expect(onMerge).toHaveBeenCalledWith(twin))
  })

  it('runs the rename-only path and marks the buttons busy meanwhile', async () => {
    let settle = () => {}
    const onRenameOnly = vi.fn(() => new Promise<void>(resolve => { settle = resolve }))
    render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[twin]}
        newName="ada"
        onClose={vi.fn()}
        onRenameOnly={onRenameOnly}
        onMerge={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Rename only, keep both' }))
    await waitFor(() => expect(onRenameOnly).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Review merge' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

    settle()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rename only, keep both' })).toBeEnabled())
  })

  it('reports a failed operation instead of closing', async () => {
    const onClose = vi.fn()
    render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[twin]}
        newName="ada"
        onClose={onClose}
        onRenameOnly={vi.fn().mockRejectedValue(new Error('lock held'))}
        onMerge={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Rename only, keep both' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Operation failed: lock held')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Rename only, keep both' })).toBeEnabled()
  })

  it('ignores Escape and backdrop clicks while a request is in flight', async () => {
    let settle = () => {}
    const onClose = vi.fn()
    const { container } = render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[twin]}
        newName="ada"
        onClose={onClose}
        onRenameOnly={vi.fn(() => new Promise<void>(resolve => { settle = resolve }))}
        onMerge={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Rename only, keep both' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled())

    const dialog = container.querySelector('dialog')!
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await userEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()

    settle()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rename only, keep both' })).toBeEnabled())
  })

  it('closes on Escape, backdrop click and Cancel, but not on a click inside the card', async () => {
    const onClose = vi.fn()
    const { container } = render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[twin]}
        newName="ada"
        onClose={onClose}
        onRenameOnly={vi.fn().mockResolvedValue(undefined)}
        onMerge={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    const dialog = container.querySelector('dialog')!
    await userEvent.click(screen.getByRole('heading', { name: 'Duplicate person name detected' }))
    expect(onClose).not.toHaveBeenCalled()

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))

    await userEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(2)

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('keeps Review merge disabled when no target came through', async () => {
    render(
      <RenameMergeConfirmDialog
        source={source}
        targets={[]}
        newName="ada"
        onClose={vi.fn()}
        onRenameOnly={vi.fn().mockResolvedValue(undefined)}
        onMerge={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    expect(screen.getByRole('button', { name: 'Review merge' })).toBeDisabled()
    expect(screen.queryByText(/After merging/)).not.toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })
})
