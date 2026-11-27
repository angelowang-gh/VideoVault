import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { HealthStatus, LibraryCounts } from '@/lib/types'
import { StatsSection } from './overview-section'

const mocks = vi.hoisted(() => ({
  getMetaBackfillStatus: vi.fn(),
  getHealth: vi.fn(),
  getOnlineMetadataStatus: vi.fn(),
  setMetaBackfillPaused: vi.fn(),
  importLocalMetadata: vi.fn(),
  startOnlineMetadataMatch: vi.fn(),
  cancelOnlineMetadataJob: vi.fn(),
  canManage: vi.fn(() => true),
  promptInstall: vi.fn(),
  toast: vi.fn(),
  install: { available: false },
  libraryCounts: null as unknown,
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({ libraryCounts: mocks.libraryCounts }),
}))
vi.mock('@/lib/api', () => ({
  api: {
    getMetaBackfillStatus: mocks.getMetaBackfillStatus,
    getHealth: mocks.getHealth,
    getOnlineMetadataStatus: mocks.getOnlineMetadataStatus,
    setMetaBackfillPaused: mocks.setMetaBackfillPaused,
    importLocalMetadata: mocks.importLocalMetadata,
    startOnlineMetadataMatch: mocks.startOnlineMetadataMatch,
    cancelOnlineMetadataJob: mocks.cancelOnlineMetadataJob,
  },
  canManage: mocks.canManage,
}))
vi.mock('@/lib/pwa-install', () => ({
  get canInstall() { return mocks.install.available },
  onInstallAvailabilityChange: (cb: () => void) => { cb(); return () => {} },
  promptInstall: mocks.promptInstall,
}))
vi.mock('../ui/toast', () => ({ toast: mocks.toast }))
vi.mock('../online-metadata-dialog', () => ({
  OnlineMetadataDialog: () => <div role="dialog" aria-label="Online metadata review" />,
}))

const GB = 1024 ** 3

describe('StatsSection', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.canManage.mockReturnValue(true)
    mocks.install.available = false
    mocks.getMetaBackfillStatus.mockResolvedValue({
      running: false, paused: false, pending: 30, undecodable: 2, processed: 320,
      startedAt: 0, finishedAt: 0, lastError: null,
    })
    mocks.getHealth.mockResolvedValue({
      status: 'ok',
      database: { writable: true, lastDiskFullAt: null },
      disk: { freeBytes: 100 * GB, totalBytes: 500 * GB },
      ffmpeg: { available: true },
      faceModels: { ready: true },
      scanPaths: { complete: true, unreachable: 0, total: 4 },
      queues: {},
    })
    mocks.getOnlineMetadataStatus.mockResolvedValue({
      configured: false,
      phase: 'idle',
      match: { total: 0, processed: 0, matched: 0, failed: 0, failures: [], proposals: 0 },
      apply: { total: 0, processed: 0, applied: 0, posters: 0 },
    })
    mocks.importLocalMetadata.mockResolvedValue({ updated: 12, posters: 3 })
    mocks.setMetaBackfillPaused.mockResolvedValue({
      running: false, paused: true, pending: 30, undecodable: 2, processed: 320,
      startedAt: 0, finishedAt: 0, lastError: null,
    })
  })

  it('renders the census from the server-side counts', async () => {
    mocks.libraryCounts = {
      total: 350, totalBytes: 1200 * GB, totalDuration: 37250, unknownDuration: 4,
      probed: { duration: 320, resolution: 300, codec: 320 },
      watched: 140, inProgress: 12,
      ratingCounts: { 5: 30, 4: 40, 3: 20, 2: 5, 1: 2, 0: 253 },
    } as unknown as LibraryCounts
    render(<StatsSection />)

    expect(await screen.findByText('350')).toBeInTheDocument()
    expect(screen.getByText('10 h 21 min')).toBeInTheDocument()
    expect(screen.getByText('4 video(s) without a probed duration')).toBeInTheDocument()
    expect(screen.getByText('1.2 TB')).toBeInTheDocument()
    expect(screen.getByText('40% · 12 in progress')).toBeInTheDocument()
    // Coverage is stated as known/total with a rounded percentage; duration
    // and codec share the same probed count here, resolution lags behind.
    expect(screen.getAllByText('320/350 · 91%')).toHaveLength(2)
    expect(screen.getByText('300/350 · 86%')).toBeInTheDocument()
    expect(screen.getByText('★★★★★')).toBeInTheDocument()
    expect(screen.getByText('30 · 9%')).toBeInTheDocument()
  })

  it('shows a library with no counts as zeros rather than blanks', async () => {
    mocks.libraryCounts = null
    render(<StatsSection />)

    expect(await screen.findByText('0 h 0 min')).toBeInTheDocument()
    expect(screen.getAllByText('0/0 · 0%')).toHaveLength(3)
  })

  it('surfaces a degraded server and an unreachable folder', async () => {
    mocks.libraryCounts = { total: 0, probed: {}, ratingCounts: {} } as unknown as LibraryCounts
    mocks.getHealth.mockResolvedValue({
      status: 'degraded',
      database: { writable: false, error: 'attempt 1 wrote a disk-full error', lastDiskFullAt: Date.UTC(2026, 10, 25) },
      disk: null,
      ffmpeg: { available: false },
      faceModels: { ready: false },
      scanPaths: { complete: false, unreachable: 2, total: 4 },
    } as unknown as HealthStatus)
    render(<StatsSection />)

    expect(await screen.findByText('Degraded')).toBeInTheDocument()
    expect(screen.getByText('attempt 1 wrote a disk-full error')).toBeInTheDocument()
    expect(screen.getByText('Missing')).toBeInTheDocument()
    expect(screen.getByText('Not loaded')).toBeInTheDocument()
    expect(screen.getByText('2 of 4 unreachable')).toBeInTheDocument()
    expect(screen.getByText('Unknown')).toBeInTheDocument()
    expect(screen.getByText(/A write was rejected with the disk full at/)).toBeInTheDocument()
  })

  it('pauses and resumes the background prober', async () => {
    mocks.libraryCounts = { total: 350, probed: { duration: 320, resolution: 300, codec: 320 }, ratingCounts: {} } as unknown as LibraryCounts
    render(<StatsSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(mocks.setMetaBackfillPaused).toHaveBeenCalledWith(true))
    expect(await screen.findByText('Background prober paused')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resume probing' })).toBeInTheDocument()
  })

  it('imports local metadata and reports a failure instead of silence', async () => {
    mocks.libraryCounts = { total: 350, probed: {}, ratingCounts: {} } as unknown as LibraryCounts
    render(<StatsSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Import local metadata' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Local metadata: 12 video(s) filled, 3 poster(s) imported', 'success'))

    mocks.importLocalMetadata.mockRejectedValueOnce(new Error('no read access'))
    await userEvent.click(screen.getByRole('button', { name: 'Import local metadata' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Local metadata import failed: no read access', 'error'))
  })

  it('hides the write-side tools for members that may not manage the library', async () => {
    mocks.canManage.mockReturnValue(false)
    mocks.libraryCounts = { total: 350, probed: {}, ratingCounts: {} } as unknown as LibraryCounts
    render(<StatsSection />)

    await screen.findByText('Metadata coverage')
    expect(screen.queryByRole('button', { name: 'Import local metadata' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Online metadata \(TMDB\)/)).not.toBeInTheDocument()
  })

  it('explains why online matching is unavailable without a provider key', async () => {
    mocks.libraryCounts = { total: 350, probed: {}, ratingCounts: {} } as unknown as LibraryCounts
    render(<StatsSection />)

    const matchButton = await screen.findByRole('button', { name: /Match library online/ })
    expect(matchButton).toBeDisabled()
    expect(matchButton).toHaveAttribute('title', 'Set VIDEOVAULT_TMDB_API_KEY to enable online metadata')
    expect(screen.getByText(/Set VIDEOVAULT_TMDB_API_KEY on the server/)).toBeInTheDocument()
  })

  it('offers a running match job for cancellation', async () => {
    mocks.libraryCounts = { total: 350, probed: {}, ratingCounts: {} } as unknown as LibraryCounts
    mocks.getOnlineMetadataStatus.mockResolvedValue({
      configured: true,
      phase: 'matching',
      match: { total: 100, processed: 40, matched: 12, failed: 2, failures: [{ videoId: 'v9', name: 'Trip.mp4', error: 'rate limited' }], proposals: 5 },
      apply: { total: 0, processed: 0, applied: 0, posters: 0 },
    })
    mocks.cancelOnlineMetadataJob.mockResolvedValue({})
    render(<StatsSection />)

    expect(await screen.findByText('Matching… 40/100 searched · 12 matched · 2 failed')).toBeInTheDocument()
    expect(screen.getByText('Trip.mp4: rate limited')).toBeInTheDocument()
    // While matching, the only action offered is to stop.
    expect(screen.queryByRole('button', { name: /Match library online/ })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(mocks.cancelOnlineMetadataJob).toHaveBeenCalled())
  })

  it('reports a rejected online match as busy rather than as started', async () => {
    mocks.libraryCounts = { total: 350, probed: {}, ratingCounts: {} } as unknown as LibraryCounts
    mocks.getOnlineMetadataStatus.mockResolvedValue({
      configured: true,
      phase: 'idle',
      match: { total: 0, processed: 0, matched: 0, failed: 0, failures: [], proposals: 0 },
      apply: { total: 0, processed: 0, applied: 0, posters: 0 },
    })
    mocks.startOnlineMetadataMatch.mockResolvedValue({ started: false })
    render(<StatsSection />)

    await userEvent.click(await screen.findByRole('button', { name: /Match library online/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Another metadata job is already running', 'error'))
  })

  it('offers the PWA install only when the browser has an installable prompt', async () => {
    mocks.libraryCounts = { total: 0, probed: {}, ratingCounts: {} } as unknown as LibraryCounts
    mocks.install.available = true
    mocks.promptInstall.mockResolvedValue('accepted')
    render(<StatsSection />)

    await userEvent.click(await screen.findByRole('button', { name: 'Install' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Installing — find VideoVault on your home screen / app list', 'success'))
  })
})
