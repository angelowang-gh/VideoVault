import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OrphanDataSection } from './orphans-section'
import type { OrphanEntry, ScanPathHealth } from '@/lib/types'

// The section scans for leftovers and cleans them through the preview-token
// flow; both endpoints and the host gate are replaced here.
const mocks = vi.hoisted(() => ({
  getOrphans: vi.fn(),
  previewOrphanCleanup: vi.fn(),
  cleanupOrphans: vi.fn(),
  flags: { local: true },
}))

vi.mock('@/lib/api', () => ({
  api: {
    getOrphans: (...args: unknown[]) => mocks.getOrphans(...args),
    previewOrphanCleanup: (...args: unknown[]) => mocks.previewOrphanCleanup(...args),
    cleanupOrphans: (...args: unknown[]) => mocks.cleanupOrphans(...args),
  },
  get isLocalClient() { return mocks.flags.local },
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

function entry(id: string, name: string, over: Partial<OrphanEntry> = {}): OrphanEntry {
  return { id, name, kinds: ['meta'], size: 1024, mtime: 1, path: null, ...over } as unknown as OrphanEntry
}

function health(overrides: Partial<ScanPathHealth> = {}): ScanPathHealth {
  return { path: 'D:\\Media', status: 'online', unreadableDirs: 0, ...overrides } as unknown as ScanPathHealth
}

const cleanReport = {
  entries: [{ id: 'o1', name: 'A.mp4' }],
  targets: 1,
  previewToken: 'pt',
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.flags.local = true
  mocks.getOrphans.mockResolvedValue({ entries: [entry('o1', 'Gone.mp4')], scanHealth: { complete: true, paths: [health()] } })
  mocks.previewOrphanCleanup.mockResolvedValue(cleanReport)
  mocks.cleanupOrphans.mockResolvedValue({ cleaned: 1 })
})

describe('OrphanDataSection', () => {
  it('lists the orphans a scan found', async () => {
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))

    expect(await screen.findByText('Gone.mp4')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Clean all 1/ })).toBeInTheDocument()
  })

  it('celebrates a clean library', async () => {
    mocks.getOrphans.mockResolvedValue({ entries: [], scanHealth: { complete: true, paths: [] } })
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('No orphaned data found — the library is clean', 'success'))
    expect(await screen.findByText('Nothing to clean.')).toBeInTheDocument()
  })

  it('reports a failed scan', async () => {
    mocks.getOrphans.mockRejectedValueOnce(new Error('disk offline'))
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Scan failed: disk offline', 'error'))
  })

  it('cleans one entry only after the impact confirmation', async () => {
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clean this orphaned entry' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.cleanupOrphans).toHaveBeenCalledWith(['o1'], 'pt'))
    expect(toast).toHaveBeenCalledWith('Cleaned 1 orphaned entry', 'success')
    expect(screen.queryByText('Gone.mp4')).not.toBeInTheDocument()
  })

  it('does not clean when the preview reports nothing left to remove', async () => {
    mocks.previewOrphanCleanup.mockResolvedValueOnce({ entries: [], targets: 0, previewToken: 'pt' })
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clean this orphaned entry' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Nothing to clean — those records belong to live videos now', 'info'))
    expect(mocks.cleanupOrphans).not.toHaveBeenCalled()
  })

  it('blocks cleanup while a scan folder is unreachable', async () => {
    mocks.getOrphans.mockResolvedValue({
      entries: [entry('o1', 'Gone.mp4')],
      scanHealth: { complete: false, paths: [health({ status: 'offline' })] },
    })
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))

    expect(await screen.findByText(/Cleanup is disabled — this folder is not readable right now/)).toBeInTheDocument()
    expect(screen.getByText(/D:\\Media · offline/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Clean all 1/ })).toBeDisabled()
  })

  it('reports a failed cleanup', async () => {
    mocks.cleanupOrphans.mockRejectedValueOnce(new Error('locked'))
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clean this orphaned entry' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Cleanup failed: locked', 'error'))
    expect(screen.getByText('Gone.mp4')).toBeInTheDocument()
  })

  it('hides both clean affordances on LAN clients', async () => {
    mocks.flags.local = false
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))
    await screen.findByText('Gone.mp4')

    expect(screen.queryByRole('button', { name: /Clean all/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clean this orphaned entry' })).not.toBeInTheDocument()
  })

  it('cleans the whole list at once and counts it in the plural', async () => {
    mocks.getOrphans.mockResolvedValue({
      entries: [entry('o1', 'A.mp4'), entry('o2', 'B.mp4')],
      scanHealth: { complete: true, paths: [health()] },
    })
    mocks.previewOrphanCleanup.mockResolvedValue({
      entries: [{ id: 'o1', name: 'A.mp4' }, { id: 'o2', name: 'B.mp4' }],
      targets: 2,
      previewToken: 'pt',
    })
    mocks.cleanupOrphans.mockResolvedValue({ cleaned: 2 })
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))
    await userEvent.click(await screen.findByRole('button', { name: /Clean all 2/ }))

    expect(await screen.findByText(/Permanently clean 2 orphaned entries\?/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.cleanupOrphans).toHaveBeenCalledWith(['o1', 'o2'], 'pt'))
    expect(toast).toHaveBeenCalledWith('Cleaned 2 orphaned entries', 'success')
    expect(screen.queryByText('A.mp4')).not.toBeInTheDocument()
    expect(screen.queryByText('B.mp4')).not.toBeInTheDocument()
    expect(await screen.findByText('Nothing to clean.')).toBeInTheDocument()
  })

  it('leaves everything alone when the impact confirmation is declined', async () => {
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clean this orphaned entry' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.cleanupOrphans).not.toHaveBeenCalled()
    expect(screen.getByText('Gone.mp4')).toBeInTheDocument()
  })

  it('names every unreachable folder and why it blocks the cleanup', async () => {
    mocks.getOrphans.mockResolvedValue({
      entries: [entry('o1', 'Gone.mp4')],
      scanHealth: {
        complete: false,
        paths: [
          health({ path: 'D:\\Photos', status: 'failed' }),
          health({ path: 'E:\\Cam', status: 'online', unreadableDirs: 2 }),
        ],
      },
    })
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))

    expect(await screen.findByText(/Cleanup is disabled — these folders are not readable right now/)).toBeInTheDocument()
    expect(screen.getByText(/D:\\Photos · unreadable/)).toBeInTheDocument()
    expect(screen.getByText(/E:\\Cam · 2 unreadable subfolders/)).toBeInTheDocument()
    // The row button only says why it is blocked, so that is its name here.
    expect(screen.getByRole('button', { name: 'Cleanup is blocked while some folders are unreachable' })).toBeDisabled()
  })

  it('says "subfolder" in the singular for one unreadable directory', async () => {
    mocks.getOrphans.mockResolvedValue({
      entries: [entry('o1', 'Gone.mp4')],
      scanHealth: { complete: false, paths: [health({ path: 'E:\\Cam', unreadableDirs: 1 })] },
    })
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))

    expect(await screen.findByText(/E:\\Cam · 1 unreadable subfolder$/)).toBeInTheDocument()
  })

  it('omits the size when the record carries none', async () => {
    mocks.getOrphans.mockResolvedValue({
      entries: [entry('o1', 'NoSize.mp4', { size: null }), entry('o2', 'Zero.mp4', { size: 0 })],
      scanHealth: { complete: true, paths: [health()] },
    })
    render(<OrphanDataSection />)
    await userEvent.click(screen.getByRole('button', { name: /Scan for orphaned data/ }))

    expect(await screen.findByText('NoSize.mp4')).toBeInTheDocument()
    expect(screen.getByText('Zero.mp4')).toBeInTheDocument()
    expect(screen.queryByText(/KB/)).not.toBeInTheDocument()
    expect(screen.getAllByText('meta')).toHaveLength(2)
  })
})