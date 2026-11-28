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
  setDbBackupDir: vi.fn(),
  drillDbBackup: vi.fn(),
  createEncryptedDbBackup: vi.fn(),
  restoreEncryptedDbBackup: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
  host: { value: true },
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
    setDbBackupDir: mocks.setDbBackupDir,
    drillDbBackup: mocks.drillDbBackup,
    createEncryptedDbBackup: mocks.createEncryptedDbBackup,
    restoreEncryptedDbBackup: mocks.restoreEncryptedDbBackup,
  },
  get isLocalClient() { return mocks.host.value },
}))
vi.mock('../ui/toast', () => ({ toast: mocks.toast }))
vi.mock('../ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('../folder-picker', () => ({
  FolderPicker: ({ open, onPick }: { open: boolean; onPick: (dir: string) => void }) =>
    open ? <div role="dialog"><button onClick={() => onPick('E:\\Backups')}>pick backup dir</button></div> : null,
}))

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

function restoredResult(overrides: Record<string, unknown> = {}) {
  return {
    restoredFrom: 'new.db',
    safetyBackup: 'before-restore.db',
    counts: { videos: 350, tags: 20, faces: 900, watchRecords: 40, collections: 3 },
    cacheDiff: {},
    missingTiers: [],
    ...overrides,
  }
}

function encryptedEntry(name: string, createdAtMs: number) {
  return { name, createdAtMs, sizeBytes: 2 * MB }
}

// Whole-node text match: the panels compose their copy from several children.
function exactParagraph(text: string) {
  return (_content: string, element: Element | null) => element?.tagName === 'P' && element.textContent === text
}

describe('CacheSection', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.host.value = true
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

  it('writes a snapshot on demand and reloads the list', async () => {
    mocks.createDbBackup.mockResolvedValue({ name: 'manual.db' })
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Back up now/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Snapshot written: manual.db', 'success'))
    // A new snapshot means the list is re-read, not patched locally.
    await waitFor(() => expect(mocks.getDbBackups).toHaveBeenCalledTimes(2))
  })

  it('reports a snapshot the server refused to write', async () => {
    mocks.createDbBackup.mockRejectedValue(new Error('disk is full'))
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Back up now/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Backup failed: disk is full', 'error'))
  })

  it('moves the backup directory through the picker and resets it', async () => {
    const list = (dir: string) => ({ backups: [], encryptedBackups: [], backupDir: dir })
    // Mount reads the old location, the change re-reads the new one, the reset
    // re-reads the default again — the banner always reflects the server.
    mocks.getDbBackups
      .mockResolvedValueOnce(list('D:\\Backups'))
      .mockResolvedValueOnce(list('E:\\Backups'))
      .mockResolvedValue(list('D:\\Backups'))
    mocks.setDbBackupDir
      .mockResolvedValueOnce({ backupDir: 'E:\\Backups' })
      .mockResolvedValueOnce({ backupDir: 'D:\\Backups' })
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Change/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'pick backup dir' }))
    await waitFor(() => expect(mocks.setDbBackupDir).toHaveBeenCalledWith('E:\\Backups'))
    expect(mocks.toast).toHaveBeenCalledWith('Backups are now written to E:\\Backups', 'success')
    expect(await screen.findByText('E:\\Backups')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => expect(mocks.setDbBackupDir).toHaveBeenLastCalledWith(null))
    expect(mocks.toast).toHaveBeenCalledWith('Backups are written to the default data/ location again', 'success')
  })

  it('reports a directory change the server refused', async () => {
    mocks.setDbBackupDir.mockRejectedValue(new Error('not a writable share'))
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Change/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'pick backup dir' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Could not change the backup directory: not a writable share', 'error'))
  })

  it('verifies the newest snapshot and shows what it found', async () => {
    mocks.drillDbBackup.mockResolvedValue({
      ok: true,
      file: 'new.db',
      quickCheck: 'ok',
      counts: { videos: 350, tags: 20, collections: 3, watchRecords: 40 },
      encrypted: true,
    })
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Verify latest backup/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Backup verified: quick_check ok', 'success'))
    // Only the first three tables are quoted, and the decryption is called out.
    expect(screen.getByText(exactParagraph(
      'new.db: quick_check ok · videos 350 · tags 20 · collections 3 · decrypted for verification',
    ))).toBeInTheDocument()
  })

  it('reports a verification that failed', async () => {
    mocks.drillDbBackup.mockRejectedValue(new Error('snapshot is truncated'))
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Verify latest backup/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Verification failed: snapshot is truncated', 'error'))
  })

  it('refuses a short or mismatched passphrase for the encrypted copy', async () => {
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Create encrypted copy/ }))
    const passphrase = screen.getByPlaceholderText('Passphrase (min 8 characters)')
    const repeat = screen.getByPlaceholderText('Repeat passphrase')

    await userEvent.type(passphrase, 'short')
    await userEvent.type(repeat, 'short')
    await userEvent.click(screen.getByRole('button', { name: /^Create$/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'The passphrase must be at least 8 characters', 'error'))
    expect(mocks.createEncryptedDbBackup).not.toHaveBeenCalled()

    await userEvent.clear(passphrase)
    await userEvent.type(passphrase, 'longenough')
    await userEvent.clear(repeat)
    await userEvent.type(repeat, 'longenough2')
    await userEvent.click(screen.getByRole('button', { name: /^Create$/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('The passphrases do not match', 'error'))
    expect(mocks.createEncryptedDbBackup).not.toHaveBeenCalled()
  })

  it('writes the encrypted copy, closing the form and clearing the fields', async () => {
    mocks.createEncryptedDbBackup.mockResolvedValue({ encrypted: 'library-2026.enc', sizeBytes: 2 * MB })
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Create encrypted copy/ }))
    await userEvent.type(screen.getByPlaceholderText('Passphrase (min 8 characters)'), 'longenough')
    await userEvent.type(screen.getByPlaceholderText('Repeat passphrase'), 'longenough')
    await userEvent.click(screen.getByRole('button', { name: /^Create$/ }))

    await waitFor(() => expect(mocks.createEncryptedDbBackup).toHaveBeenCalledWith('longenough'))
    expect(mocks.toast).toHaveBeenCalledWith('Encrypted copy written: library-2026.enc (2 MB)', 'success')
    await waitFor(() => expect(screen.queryByPlaceholderText('Passphrase (min 8 characters)')).not.toBeInTheDocument())
  })

  it('refuses an encrypted restore without a long enough passphrase', async () => {
    mocks.getDbBackups.mockResolvedValue({
      backups: [backupEntry('new.db', Date.UTC(2026, 10, 25), null)],
      encryptedBackups: [encryptedEntry('library-2026.enc', Date.UTC(2026, 10, 26))],
      backupDir: 'D:\\Backups',
    })
    render(<CacheSection />)

    // The plain snapshot has one Restore; the encrypted copy has the second.
    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' })
    expect(restoreButtons).toHaveLength(2)
    await userEvent.click(restoreButtons[1])

    const passphrase = screen.getByPlaceholderText('Passphrase')
    await userEvent.type(passphrase, 'short')
    await userEvent.click(within(passphrase.closest('div.rounded-md') as HTMLElement).getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'The passphrase must be at least 8 characters', 'error'))
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.restoreEncryptedDbBackup).not.toHaveBeenCalled()
  })

  it('restores from an encrypted copy and says the manifest is absent', async () => {
    mocks.getDbBackups.mockResolvedValue({
      backups: [backupEntry('new.db', Date.UTC(2026, 10, 25), null)],
      encryptedBackups: [encryptedEntry('library-2026.enc', Date.UTC(2026, 10, 26))],
      backupDir: 'D:\\Backups',
    })
    mocks.restoreEncryptedDbBackup.mockResolvedValue(restoredResult({ restoredFrom: undefined, encryptedSource: 'library-2026.enc' }))
    render(<CacheSection />)

    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' })
    await userEvent.click(restoreButtons[1])
    const passphrase = screen.getByPlaceholderText('Passphrase')
    await userEvent.type(passphrase, 'longenough')
    await userEvent.click(within(passphrase.closest('div.rounded-md') as HTMLElement).getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(mocks.restoreEncryptedDbBackup).toHaveBeenCalledWith('library-2026.enc', 'longenough'))
    expect(mocks.toast).toHaveBeenCalledWith(
      'Database restored from encrypted copy library-2026.enc', 'success')
    expect(await screen.findByText(exactParagraph(
      'Restored from library-2026.enc (encrypted copy) — the previous state is saved as before-restore.db',
    ))).toBeInTheDocument()
    // An empty diff is not a silent empty panel.
    expect(screen.getByText('This backup carries no cache manifest, so no cache comparison is available.'))
      .toBeInTheDocument()
    await waitFor(() => expect(screen.queryByPlaceholderText('Passphrase')).not.toBeInTheDocument())
  })

  it('does not overwrite the database when the restore is dismissed', async () => {
    mocks.confirm.mockResolvedValue(false)
    render(<CacheSection />)

    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' })
    await userEvent.click(restoreButtons[0])
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled())
    expect(mocks.restoreDbBackup).not.toHaveBeenCalled()
  })

  it('reports a rebuild that never starts', async () => {
    mocks.startCacheRebuild.mockRejectedValue(new Error('ffmpeg missing'))
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Rebuild missing thumbnails/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Rebuild failed to start: ffmpeg missing', 'error'))
  })

  it('says the last rebuild finished', async () => {
    mocks.getCacheRebuildProgress.mockResolvedValue(
      progress({ total: 350, done: 350, finishedAt: Date.UTC(2026, 10, 25) }))
    render(<CacheSection />)

    expect(await screen.findByText('Last rebuild finished')).toBeInTheDocument()
    expect(screen.queryByText(/interrupted by a server restart/)).not.toBeInTheDocument()
  })

  it('hides the host-only panels from a LAN client', async () => {
    mocks.host.value = false
    render(<CacheSection />)

    expect(await screen.findByRole('heading', { name: 'Derived caches' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clean now' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Rebuild missing thumbnails/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Database backups' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument()
    expect(screen.getByText(/removal is available on the host machine/)).toBeInTheDocument()
  })

  it('reports a cleanup that failed', async () => {
    mocks.evictCaches.mockRejectedValue(new Error('cache dir is busy'))
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Clean now' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Cache cleanup failed: cache dir is busy', 'error'))
    expect(screen.getByRole('button', { name: 'Clean now' })).toBeEnabled()
  })

  it('reports a restore the server refused', async () => {
    mocks.restoreDbBackup.mockRejectedValue(new Error('database is locked'))
    render(<CacheSection />)

    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' })
    await userEvent.click(restoreButtons[0])
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Restore failed: database is locked', 'error'))
    // No result panel claiming success.
    expect(screen.queryByText(/Restored from/)).not.toBeInTheDocument()
  })

  it('keeps the encryption form open and clears it after a failure', async () => {
    mocks.createEncryptedDbBackup.mockRejectedValue(new Error('no space left on device'))
    render(<CacheSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Create encrypted copy/ }))
    const passphrase = screen.getByPlaceholderText('Passphrase (min 8 characters)')
    await userEvent.type(passphrase, 'longenough')
    await userEvent.type(screen.getByPlaceholderText('Repeat passphrase'), 'longenough')
    await userEvent.click(screen.getByRole('button', { name: /^Create$/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Encryption failed: no space left on device', 'error'))
    // The passphrase never stays around after an attempt, successful or not.
    expect(passphrase).toHaveValue('')
    expect(screen.getByPlaceholderText('Repeat passphrase')).toHaveValue('')
  })

  it('reports an encrypted restore that was rejected', async () => {
    mocks.getDbBackups.mockResolvedValue({
      backups: [backupEntry('new.db', Date.UTC(2026, 10, 25), null)],
      encryptedBackups: [encryptedEntry('library-2026.enc', Date.UTC(2026, 10, 26))],
      backupDir: 'D:\\Backups',
    })
    mocks.restoreEncryptedDbBackup.mockRejectedValue(new Error('wrong passphrase or damaged file'))
    render(<CacheSection />)

    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' })
    await userEvent.click(restoreButtons[1])
    const passphrase = screen.getByPlaceholderText('Passphrase')
    await userEvent.type(passphrase, 'longenough')
    await userEvent.click(within(passphrase.closest('div.rounded-md') as HTMLElement).getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Restore failed: wrong passphrase or damaged file', 'error'))
    expect(screen.getByPlaceholderText('Passphrase')).toBeInTheDocument()
  })
})
