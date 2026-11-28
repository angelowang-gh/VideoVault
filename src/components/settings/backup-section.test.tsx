import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BackupSection } from './backup-section'
import type { AppDataImportResult } from '@/lib/api'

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

function importResult(overrides: Partial<AppDataImportResult> = {}): AppDataImportResult {
  return {
    counts: { tags: 4, videos: 40, faces: 12, watchRecords: 9 },
    datasets: null,
    backup: 'data/db-backup-1.sqlite',
    dropped: { total: 0, bySection: {}, details: [] },
    warning: null,
    ...overrides,
  }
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
    }))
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

  it('opens the file picker from the import button', async () => {
    render(<BackupSection />)
    const input = document.querySelector('input[type=file]') as HTMLInputElement
    const pick = vi.spyOn(input, 'click').mockImplementation(() => {})

    await userEvent.click(screen.getByRole('button', { name: 'Import backup' }))
    expect(pick).toHaveBeenCalled()
    expect(mocks.importAppData).not.toHaveBeenCalled()
  })

  it('locks both buttons while the export runs', async () => {
    let finish!: (value: { filename: string; size: number }) => void
    mocks.exportAppData.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render(<BackupSection />)

    await userEvent.click(screen.getByRole('button', { name: /Export app-data.json/ }))
    const exportButton = screen.getByRole('button', { name: /Export app-data.json/ })
    expect(exportButton).toBeDisabled()
    expect(exportButton.querySelector('.animate-spin')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Import backup' })).toBeDisabled()

    finish({ filename: 'app-data.json', size: 1024 })
    await waitFor(() => expect(exportButton).toBeEnabled())
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('(1 KB)'), 'success')
  })

  it('omits the backup note when the server wrote no copy', async () => {
    mocks.importAppData.mockResolvedValueOnce(importResult({ backup: null }))
    render(<BackupSection />)
    const file = new File(['{}'], 'backup.json', { type: 'application/json' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Imported 4 tags · 40 video metadata entries · 12 faces · 9 watch records', 'success'))
  })

  it('explains the worst sections and any warning of a partial import', async () => {
    mocks.importAppData.mockResolvedValueOnce(importResult({
      dropped: { total: 6, bySection: { faces: 1, tags: 5 }, details: [] },
      warning: 'Two ratings were clamped to the 1-10 range',
    }))
    render(<BackupSection />)
    const file = new File(['{}'], 'backup.json', { type: 'application/json' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Imported with 6 row(s) dropped (5 tags, 1 faces). Check the backup file before relying on it.', 'error'))
    expect(toast).toHaveBeenCalledWith('Two ratings were clamped to the 1-10 range', 'error')
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining('Imported 4 tags'), 'success')
  })

  it('passes a warning through even when every row was accepted', async () => {
    mocks.importAppData.mockResolvedValueOnce(importResult({
      warning: 'Scan paths were rebased onto this machine',
    }))
    render(<BackupSection />)
    const file = new File(['{}'], 'backup.json', { type: 'application/json' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file)
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Scan paths were rebased onto this machine', 'error'))
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('Imported 4 tags'), 'success')
  })
})