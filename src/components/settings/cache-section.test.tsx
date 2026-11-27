import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CacheSection } from './cache-section'

// Only the api surface this section owns is replaced; the store is not involved.
const mocks = vi.hoisted(() => ({
  getCacheStats: vi.fn(),
  getCacheRebuildProgress: vi.fn(),
  startCacheRebuild: vi.fn(),
  updateCacheLimit: vi.fn(),
  evictCaches: vi.fn(),
  cleanupLegacyFiles: vi.fn(),
  getDbBackups: vi.fn(),
  createDbBackup: vi.fn(),
  restoreDbBackup: vi.fn(),
  drillDbBackup: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: {
    getCacheStats: mocks.getCacheStats,
    getCacheRebuildProgress: mocks.getCacheRebuildProgress,
    startCacheRebuild: mocks.startCacheRebuild,
    updateCacheLimit: mocks.updateCacheLimit,
    evictCaches: mocks.evictCaches,
    cleanupLegacyFiles: mocks.cleanupLegacyFiles,
    getDbBackups: mocks.getDbBackups,
    createDbBackup: mocks.createDbBackup,
    restoreDbBackup: mocks.restoreDbBackup,
    drillDbBackup: mocks.drillDbBackup,
  },
  isLocalClient: true,
}))
vi.mock('../ui/toast', () => ({ toast: mocks.toast }))
vi.mock('../ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('../folder-picker', () => ({ FolderPicker: () => null }))

const GB = 1024 ** 3
const MB = 1024 ** 2

function stats() {
  return {
    caches: {
      thumbnails: { files: 1200, bytes: 400 * MB },
      shots: { files: 300, bytes: 3 * GB },
      hls: { files: 40, bytes: 6 * GB },
      remuxed: { files: 5, bytes: 2 * GB },
      faces: { files: 900, bytes: GB },
    },
    videos: 350,
    cacheLimitBytes: 5 * GB,
    shotsCacheLimitBytes: 1 * GB,
    databaseBytes: 6 * MB,
    derivedBytes: 12 * GB,
    disk: { freeBytes: 100 * GB, totalBytes: 500 * GB },
    legacy: [{ name: 'app-data.json', bytes: 2 * MB }],
  }
}

function progress(overrides: Record<string, unknown> = {}) {
  return {
    running: false, total: 0, done: 0, failed: 0,
    startedAt: 0, finishedAt: null, ...overrides,
  }
}

function backupEntry(name: string, createdAtMs: number, manifest: unknown) {
  return { name, createdAtMs, sizeBytes: 4 * MB, manifest }
}

const manifest = { createdAt: 1, caches: { hls: { files: 40, bytes: 6 * GB } } }

describe('CacheSection', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.getCacheStats.mockResolvedValue(stats())
    mocks.getCacheRebuildProgress.mockResolvedValue(progress())
    mocks.updateCacheLimit.mockResolvedValue({ limitBytes: 0, shotsCacheLimitBytes: 1 * GB })
    mocks.evictCaches.mockResolvedValue({ freedBytes: 3 * GB, evicted: ['a', 'b'] })
    mocks.cleanupLegacyFiles.mockResolvedValue({ removed: ['app-data.json'], freedBytes: 2 * MB })
    mocks.getDbBackups.mockResolvedValue({
      backups: [backupEntry('old.db', Date.UTC(2026, 10, 24), manifest), backupEntry('new.db', Date.UTC(2026, 10, 25), null)],
      encryptedBackups: [],
      backupDir: 'D:\\Backups',
    })
    mocks.restoreDbBackup.mockResolvedValue({
      restoredFrom: 'new.db',
      safetyBackup: 'before-restore.db',
      counts: { videos: 350, tags: 20, faces: 900, watchRecords: 40, collections: 3 },
      cacheDiff: { hls: { filesAtBackup: 40, bytesAtBackup: 6 * GB, filesNow: 12, bytesNow: 2 * GB, missingFiles: 28, missingBytes: 4 * GB } },
      missingTiers: ['shots'],
    })
    mocks.confirm.mockResolvedValue(true)
  })

  it('reports the census and the bytes a clean pass could free right away', async () => {
    render(<CacheSection />)

    expect(await screen.findByText(/Cleanable now: 5 GB/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Derived caches' })).toBeInTheDocument()
    expect(screen.getByText('40 · 6 GB')).toBeInTheDocument()
    expect(screen.getByText('1200 · 400 MB')).toBeInTheDocument()
    // Both capped tiers are over their limit, and the page says so per tier.
    expect(screen.getByText(/HLS \+ remuxed currently use 8 GB of 5 GB — over the limit/)).toBeInTheDocument()
    expect(screen.getByText(/Screenshots currently use 3 GB of 1 GB — over the limit/)).toBeInTheDocument()
  })

  it('keeps a limit that is not one of the presets selectable', async () => {
    mocks.getCacheStats.mockResolvedValue({ ...stats(), cacheLimitBytes: 7 * GB })
    render(<CacheSection />)

    const selects = await screen.findAllByRole('combobox')
    expect(selects[0]).toHaveValue(String(7 * GB))
    expect(within(selects[0]).getAllByRole('option').map(option => option.textContent))
      .toContain('7 GB (current)')
  })

  it('removing a limit is confirmed to the user as the behaviour it changes', async () => {
    render(<CacheSection />)

    const selects = await screen.findAllByRole('combobox')
    await userEvent.selectOptions(selects[0], '0')

    await waitFor(() => expect(mocks.updateCacheLimit).toHaveBeenCalledWith({ limitBytes: 0 }))
    expect(mocks.toast).toHaveBeenCalledWith(
      'Transcode cache limit removed — nothing is evicted automatically', 'success')
    // The new limit comes back from the server, not from the local draft.
    await waitFor(() => expect(screen.getByText(/HLS \+ remuxed currently use 8 GB \(no limit\)/)).toBeInTheDocument())
    expect(screen.queryByText(/Cleanable now/)).not.toBeInTheDocument()
  })

  it('a limit save that fails leaves the stated limit unchanged', async () => {
    mocks.updateCacheLimit.mockRejectedValueOnce(new Error('read-only member'))
    render(<CacheSection />)

    const selects = await screen.findAllByRole('combobox')
    await userEvent.selectOptions(selects[1], String(4 * GB))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Failed to update the limit: read-only member', 'error'))
    expect(screen.getByText(/Screenshots currently use 3 GB of 1 GB/)).toBeInTheDocument()
  })

  it('starts a rebuild and shows its progress from the poll', async () => {
    mocks.startCacheRebuild.mockResolvedValue({ started: true })
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Rebuild missing thumbnails/ }))
    expect(mocks.toast).toHaveBeenCalledWith(
      'Cache rebuild started — missing thumbnails and shots regenerate in the background', 'success')

    mocks.getCacheRebuildProgress.mockResolvedValue(progress({ running: true, total: 350, done: 42, failed: 1 }))
    // The progress arrives on the next poll tick (1.5 s), not on click.
    await waitFor(
      () => expect(screen.getByRole('button', { name: /Rebuild missing thumbnails/ })).toBeDisabled(),
      { timeout: 5000 },
    )
    expect(await screen.findByText('42/350 videos (12%) · 1 failed')).toBeInTheDocument()
  })

  it('distinguishes an interrupted rebuild from a finished one', async () => {
    mocks.getCacheRebuildProgress.mockResolvedValue(progress({ interrupted: true, total: 350, done: 100, finishedAt: Date.UTC(2026, 10, 25) }))
    render(<CacheSection />)

    expect(await screen.findByText(/Last rebuild was interrupted by a server restart at 100\/350/)).toBeInTheDocument()
    expect(screen.queryByText('Last rebuild finished')).not.toBeInTheDocument()
  })

  it('cleans now only reporting what the eviction actually freed', async () => {
    render(<CacheSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Clean now' }))

    await waitFor(() => expect(mocks.evictCaches).toHaveBeenCalled())
    expect(mocks.toast).toHaveBeenCalledWith('Freed 3 GB from 2 cache entries', 'success')

    mocks.evictCaches.mockResolvedValueOnce({ freedBytes: 0, evicted: [] })
    await userEvent.click(screen.getByRole('button', { name: 'Clean now' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Caches are already within the limit — nothing to clean', 'success'))
  })

  it('removes legacy JSON files only after a confirmation', async () => {
    render(<CacheSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }))

    await waitFor(() => expect(mocks.cleanupLegacyFiles).toHaveBeenCalled())
    expect(mocks.confirm.mock.calls[0][0]).toContain('last copy of the old format')
    expect(mocks.toast).toHaveBeenCalledWith('Removed 1 legacy file, freeing 2 MB', 'success')
  })

  it('lists backups newest first and shows the cache diff a restore produced', async () => {
    render(<CacheSection />)

    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' })
    expect(restoreButtons).toHaveLength(2)
    // Reversed: the 25th above the 24th, and a manifest-less snapshot says so.
    const rows = restoreButtons.map(button => button.closest('li')!.textContent)
    expect(rows[0]).toContain('no cache manifest')
    expect(rows[1]).toContain('cache manifest included')
    expect(screen.getByText(/Backups are written to/)).toBeInTheDocument()

    await userEvent.click(restoreButtons[0])

    await waitFor(() => expect(mocks.restoreDbBackup).toHaveBeenCalledWith('new.db'))
    expect(await screen.findByText(/Restored from new\.db — the previous state is saved as before-restore\.db/)).toBeInTheDocument()
    expect(screen.getByText(/hls: 12 now vs 40 at backup — 28 missing \(4 GB\)/)).toBeInTheDocument()
    expect(screen.getByText(/Missing tiers: shots/)).toBeInTheDocument()
  })

  it('explains an empty backup list instead of showing a blank panel', async () => {
    mocks.getDbBackups.mockResolvedValue({ backups: [], encryptedBackups: [], backupDir: null })
    render(<CacheSection />)

    expect(await screen.findByText(/No backups yet/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Verify latest backup/ })).toBeDisabled()
  })

  it('surfaces a backup list that could not be read', async () => {
    mocks.getDbBackups.mockRejectedValueOnce(new Error('EACCES: backup dir'))
    render(<CacheSection />)

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Could not load backups: EACCES: backup dir', 'error'))
  })
})
