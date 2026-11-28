import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TrashPage } from './trash-page'

const mocks = vi.hoisted(() => {
  const restoreFromTrash = vi.fn()
  const restoreAllFromTrash = vi.fn()
  const discardTrashRecord = vi.fn()
  const purgeTrashItem = vi.fn()
  return {
    state: {
      trashItems: [] as unknown[],
      restoreFromTrash,
      restoreAllFromTrash,
      discardTrashRecord,
      purgeTrashItem,
    },
    restoreFromTrash,
    restoreAllFromTrash,
    discardTrashRecord,
    purgeTrashItem,
    getTrashPurgeImpact: vi.fn(),
    revealTrashFolder: vi.fn(),
    confirm: vi.fn(),
    toast: vi.fn(),
    local: true,
  }
})

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/api', () => ({
  api: {
    getTrashPurgeImpact: mocks.getTrashPurgeImpact,
    revealTrashFolder: mocks.revealTrashFolder,
  },
  // Read as a getter so a test can flip the page between host and LAN view.
  get isLocalClient() { return mocks.local },
}))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
// jsdom has no layout: render every row, same convention as video-grid.test.tsx.
// The option callbacks are actually invoked so their measured values are real.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize, getItemKey, getScrollElement }: {
    count: number
    estimateSize: () => number
    getItemKey: (index: number) => unknown
    getScrollElement: () => HTMLElement | null
  }) => ({
    getVirtualItems: () => {
      getScrollElement()
      return Array.from({ length: count }, (_unused, index) => ({
        index,
        start: index * estimateSize(),
        key: getItemKey(index),
      }))
    },
    getTotalSize: () => count * estimateSize(),
    measureElement: () => {},
  }),
}))

function item(id: string, name: string) {
  return {
    videoId: id,
    name,
    path: `D:\\Videos\\${name}`,
    size: 1024 ** 3,
    deletedAt: Date.UTC(2026, 10, 25, 8, 30),
  }
}

function row(name: string) {
  return screen.getByText(name).closest('div.rounded-lg') as HTMLElement
}

describe('TrashPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.local = true
    mocks.state.trashItems = []
    mocks.confirm.mockResolvedValue(true)
    mocks.restoreFromTrash.mockResolvedValue(undefined)
    mocks.discardTrashRecord.mockResolvedValue(undefined)
    mocks.getTrashPurgeImpact.mockResolvedValue({
      name: 'Old concert.mp4',
      path: 'D:\\Videos\\Old concert.mp4',
      previewToken: 'purge-tok',
    })
    mocks.purgeTrashItem.mockResolvedValue({ purged: 1, backupsScrubbed: 2 })
    mocks.restoreAllFromTrash.mockResolvedValue({ restored: 2, failed: 0 })
  })

  it('explains an empty trash and offers no bulk action', async () => {
    render(<TrashPage />)
    expect(await screen.findByText('Trash is empty')).toBeInTheDocument()
    expect(screen.getByText(/Deleted videos first go to the system recycle bin/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Restore all/ })).not.toBeInTheDocument()
  })

  it('restores a video and keeps going when the restore fails', async () => {
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    render(<TrashPage />)

    expect(await screen.findByText(/1 GB/)).toBeInTheDocument()
    expect(screen.getByTitle('Open the folder in Explorer: D:\\Videos\\Old concert.mp4')).toBeInTheDocument()

    await userEvent.click(within(row('Old concert.mp4')).getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(mocks.restoreFromTrash).toHaveBeenCalledWith('v1'))
    expect(mocks.toast).toHaveBeenCalledWith('Restored "Old concert.mp4" to its original location', 'success')

    mocks.restoreFromTrash.mockRejectedValueOnce(new Error('file is already back'))
    await userEvent.click(within(row('Old concert.mp4')).getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Restore failed: file is already back', 'error'))
  })

  it('states the blast radius before a permanent delete, and never without confirmation', async () => {
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    render(<TrashPage />)

    await userEvent.click(within(row('Old concert.mp4')).getByTitle('Permanently delete the file from disk (purges its recycle bin entry; cannot be undone)'))

    await waitFor(() => expect(mocks.getTrashPurgeImpact).toHaveBeenCalledWith('v1'))
    expect(mocks.confirm.mock.calls[0][0]).toContain('D:\\Videos\\Old concert.mp4')
    expect(mocks.confirm.mock.calls[0][0]).toContain('daily backups are scrubbed')
    await waitFor(() => expect(mocks.purgeTrashItem).toHaveBeenCalledWith('v1', 'purge-tok'))
    expect(mocks.toast).toHaveBeenCalledWith(
      '"Old concert.mp4" was permanently deleted from disk and scrubbed from 2 daily backup(s)', 'success')
  })

  it('says so when the file was already gone from the recycle bin', async () => {
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    mocks.purgeTrashItem.mockResolvedValue({ purged: 0, backupsScrubbed: 0 })
    render(<TrashPage />)

    await userEvent.click(within(row('Old concert.mp4')).getByTitle('Permanently delete the file from disk (purges its recycle bin entry; cannot be undone)'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      '"Old concert.mp4" was not found in the recycle bin (it may have been emptied already); the restore record was removed',
      'info'))
  })

  it('drops the restore record on its own when asked to', async () => {
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    render(<TrashPage />)

    await userEvent.click(within(row('Old concert.mp4')).getByTitle('Remove the restore record only; the file stays in the recycle bin'))
    await waitFor(() => expect(mocks.discardTrashRecord).toHaveBeenCalledWith('v1'))
    expect(mocks.toast).toHaveBeenCalledWith('Restore record removed', 'info')

    mocks.confirm.mockResolvedValueOnce(false)
    await userEvent.click(within(row('Old concert.mp4')).getByTitle('Remove the restore record only; the file stays in the recycle bin'))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2))
    expect(mocks.discardTrashRecord).toHaveBeenCalledTimes(1)
  })

  it('restores everything with one reload and reports partial failure', async () => {
    mocks.state.trashItems = [item('v1', 'One.mp4'), item('v2', 'Two.mp4')]
    mocks.restoreAllFromTrash.mockResolvedValue({ restored: 1, failed: 1 })
    render(<TrashPage />)

    await userEvent.click(await screen.findByRole('button', { name: /Restore all/ }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith('Restore all 2 video(s) to their original locations?'))
    await waitFor(() => expect(mocks.restoreAllFromTrash).toHaveBeenCalledWith(['v1', 'v2']))
    expect(mocks.toast).toHaveBeenCalledWith(
      'Restored 1, 1 failed (retry later or restore manually from the recycle bin)', 'error')
    // Per-item restores are not triggered by the bulk action.
    expect(mocks.restoreFromTrash).not.toHaveBeenCalled()
  })

  it('reads as a list, not a workbench, for a remote client', async () => {
    mocks.local = false
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    render(<TrashPage />)

    expect(await screen.findByText('Old concert.mp4')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Restore all/ })).not.toBeInTheDocument()
    // The path is plain text: revealing an Explorer window is a host-only act.
    expect(screen.getByText('D:\\Videos\\Old concert.mp4').tagName).toBe('P')
  })

  it('opens the recycle-bin folder and reports a failure', async () => {
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    render(<TrashPage />)

    await userEvent.click(screen.getByTitle('Open the folder in Explorer: D:\\Videos\\Old concert.mp4'))
    await waitFor(() => expect(mocks.revealTrashFolder).toHaveBeenCalledWith('v1'))

    mocks.revealTrashFolder.mockRejectedValueOnce(new Error('drive is offline'))
    await userEvent.click(screen.getByTitle('Open the folder in Explorer: D:\\Videos\\Old concert.mp4'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Could not open the folder of "Old concert.mp4": drive is offline', 'error'))
  })

  it('reports a failed restore-record removal', async () => {
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    mocks.discardTrashRecord.mockRejectedValueOnce(new Error('ledger locked'))
    render(<TrashPage />)

    await userEvent.click(within(row('Old concert.mp4')).getByTitle('Remove the restore record only; the file stays in the recycle bin'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Operation failed: ledger locked', 'error'))
  })

  it('reports a purge that never reached the server', async () => {
    mocks.state.trashItems = [item('v1', 'Old concert.mp4')]
    mocks.getTrashPurgeImpact.mockRejectedValueOnce(new Error('not in the recycle bin'))
    render(<TrashPage />)

    await userEvent.click(within(row('Old concert.mp4')).getByTitle('Permanently delete the file from disk (purges its recycle bin entry; cannot be undone)'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Purge failed: not in the recycle bin', 'error'))
    // No impact preview, no confirmation, no write.
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.purgeTrashItem).not.toHaveBeenCalled()
  })

  it('announces a clean bulk restore', async () => {
    mocks.state.trashItems = [item('v1', 'One.mp4'), item('v2', 'Two.mp4')]
    mocks.restoreAllFromTrash.mockResolvedValue({ restored: 2, failed: 0 })
    render(<TrashPage />)

    await userEvent.click(await screen.findByRole('button', { name: /Restore all/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Restored all 2 video(s)', 'success'))
  })

  it('does nothing when the bulk restore is declined', async () => {
    mocks.state.trashItems = [item('v1', 'One.mp4')]
    mocks.confirm.mockResolvedValueOnce(false)
    render(<TrashPage />)

    await userEvent.click(await screen.findByRole('button', { name: /Restore all/ }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled())
    expect(mocks.restoreAllFromTrash).not.toHaveBeenCalled()
  })
})
