import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BackupSection } from './backup-section'
import type { ImportAppDataResult } from '@/lib/types'

// Both endpoints dump or replace the whole database, so the section is
// host-only and every call is replaced here.
const mocks = vi.hoisted(() => ({
  exportAppData: vi.fn(),
  importAppData: vi.fn(),
  refreshVideos: vi.fn(),
  refreshTags: vi.fn(),
  refreshCountries: vi.fn(),
  refreshScenes: vi.fn(),
  refreshPersons: vi.fn(),
  refreshFaces: vi.fn(),
  flags: { local: true },
}))

vi.mock('@/lib/api', () => ({
  api: {
    exportAppData: (...args: unknown[]) => mocks.exportAppData(...args),
    importAppData: (...args: unknown[]) => mocks.importAppData(...args),
  },
  get isLocalClient() { return mocks.flags.local },
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    refreshVideos: (...args: unknown[]) => mocks.refreshVideos(...args),
    refreshTags: (...args: unknown[]) => mocks.refreshTags(...args),
    refreshCountries: (...args: unknown[]) => mocks.refreshCountries(...args),
    refreshScenes: (...args: unknown[]) => mocks.refreshScenes(...args),
    refreshPersons: (...args: unknown[]) => mocks.refreshPersons(...args),
    refreshFaces: (...args: unknown[]) => mocks.refreshFaces(...args),
  }),
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

function importResult(overrides: Partial<ImportAppDataResult> = {}): ImportAppDataResult {
  return {
    counts: { tags: 4, videos: 40, faces: 12, watchRecords: 9 },
    backup: 'data/db-backup-1.sqlite',
    dropped: { total: 0, bySection: {}, details: [] },
    ...overrides,
  } as unknown as ImportAppDataResult
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.flags.local = true
  mocks.exportAppData.mockResolvedValue({ filename: 'app-data.json', size: 2048 })
  mocks.importAppData.mockResolvedValue(importResult())
})

describe('BackupSection', () => {
  it('exports the whole dataset and names the file and size', async () => {
    render(<BackupSection />)
    await userEvent.click(screen.getByRole('button', { name: /Export app-data.json/ }))

    await waitFor(() => expect(mocks.exportAppData).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith(
      expect.stringContaining('Exported app-data.json'), 'success')
  })

  it('reports a failed export', async () => {
    mocks.exportAppData.mockRejectedValueOnce(new Error('disk full'))
    render(<BackupSection />)
    await userEvent.click(screen.getByRole('button', { name: /Export app-data.json/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Export failed: disk full', 'error'))
  })

  it('imports a file after confirmation and refreshes every slice', async () => {
    render(<BackupSection />)
    const file = new File(['{}'], 'backup.json', { type: 'application/json' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.importAppData).toHaveBeenCalledWith(file))
    expect(mocks.refreshVideos).toHaveBeenCalled()
    expect(mocks.refreshTags).toHaveBeenCalled()
    expect(mocks.refreshCountries).toHaveBeenCalled()
    expect(mocks.refreshScenes).toHaveBeenCalled()
    expect(mocks.refreshPersons).toHaveBeenCalled()
    expect(mocks.refreshFaces).toHaveBeenCalled()
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('Imported 4 tags'), 'success')
  })

  it('does not import when the confirmation is declined', async () => {
    render(<BackupSection />)
    const file = new File(['{}'], 'backup.json', { type: 'application/json' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file)
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.importAppData).not.toHaveBeenCalled()
    expect(mocks.refreshVideos).not.toHaveBeenCalled()
  })

  it('never reports a partial import as a plain success', async () => {
    mocks.importAppData.mockResolvedValueOnce(importResult({
      dropped: {
        total: 3,
        bySection: { tags: 2, faces: 1 },
        details: [{ section: 'tags', key: 'Broken', reason: 'unknown colour' }],
      },
    } as Partial<ImportAppDataResult>))
    render(<BackupSection />)
    const file = new File(['{}'], 'backup.json', { type: 'application/json' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('Imported with 3 row(s) dropped'), 'error'))
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining('Imported 4 tags'), 'success')
  })

  it('reports a failed import', async () => {
    mocks.importAppData.mockRejectedValueOnce(new Error('not a backup file'))
    render(<BackupSection />)
    const file = new File(['{}'], 'backup.json', { type: 'application/json' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Import failed: not a backup file', 'error'))
  })

  it('offers no controls on LAN clients', () => {
    mocks.flags.local = false
    render(<BackupSection />)

    expect(screen.getByText('Export and import run on the host machine.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Export app-data.json/ })).not.toBeInTheDocument()
  })
})