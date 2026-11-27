import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OnlineMetadataDialog } from './online-metadata-dialog'
import type { OnlineMetadataProposal } from '@/lib/types'

// The dialog previews TMDB proposals and applies the checked rows through the
// API, then refreshes the library; every call is replaced here.
const mocks = vi.hoisted(() => ({
  getOnlineMetadataProposals: vi.fn(),
  applyOnlineMetadata: vi.fn(),
  getOnlineMetadataStatus: vi.fn(),
  refreshVideos: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: {
    getOnlineMetadataProposals: (...args: unknown[]) => mocks.getOnlineMetadataProposals(...args),
    applyOnlineMetadata: (...args: unknown[]) => mocks.applyOnlineMetadata(...args),
    getOnlineMetadataStatus: (...args: unknown[]) => mocks.getOnlineMetadataStatus(...args),
  },
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({ refreshVideos: (...args: unknown[]) => mocks.refreshVideos(...args) }),
}))

const toast = vi.fn()
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

function proposal(videoId: string, name: string): OnlineMetadataProposal {
  return {
    videoId, name,
    currentTitle: null, currentYear: null,
    candidateTitle: `Matched ${name}`, candidateYear: 2020, candidateOriginalTitle: null,
    providerId: `tmdb-${videoId}`, score: 0.91, reasons: ['title match'], hasPoster: true, durationSeconds: null,
  }
}

function applyStatus(overrides: Record<string, unknown> = {}) {
  return {
    configured: true,
    phase: 'idle',
    match: { running: false, cancelled: false, total: 0, processed: 0, matched: 0, unmatched: 0, skipped: 0, failed: 0, startedAt: 0, finishedAt: null, lastError: null, failures: [], proposals: 0 },
    apply: {
      running: false, cancelled: false, total: 2, processed: 2, applied: 2, posters: 2, skipped: 0, failed: 0,
      startedAt: 0, finishedAt: 1, lastError: null, failures: [],
      ...overrides,
    },
  }
}

const onClose = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getOnlineMetadataProposals.mockResolvedValue({ proposals: [proposal('v1', 'A.mp4'), proposal('v2', 'B.mp4')] })
  mocks.applyOnlineMetadata.mockResolvedValue({ success: true })
  mocks.getOnlineMetadataStatus.mockResolvedValue(applyStatus())
  mocks.refreshVideos.mockResolvedValue(undefined)
})

describe('OnlineMetadataDialog', () => {
  it('loads proposals with every row checked by default', async () => {
    render(<OnlineMetadataDialog onClose={onClose} />)

    expect(await screen.findByText('A.mp4')).toBeInTheDocument()
    expect(screen.getByText('2 / 2 rows checked')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply to 2' })).toBeEnabled()
  })

  it('applies only the checked rows after confirmation, then closes', async () => {
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')
    await userEvent.click(screen.getAllByRole('checkbox')[1])
    expect(screen.getByText('1 / 2 rows checked')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Apply to 1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.applyOnlineMetadata).toHaveBeenCalledWith(['v1']))
    expect(mocks.refreshVideos).toHaveBeenCalled()
    expect(toast).toHaveBeenCalledWith('Applied to 2 video(s) · 2 poster(s)', 'success')
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps failed rows listed for a retry instead of closing', async () => {
    mocks.getOnlineMetadataStatus.mockResolvedValue(applyStatus({
      applied: 1, posters: 1, failed: 1,
      failures: [{ videoId: 'v2', name: 'B.mp4', error: 'no match' }],
    }))
    mocks.getOnlineMetadataProposals
      .mockResolvedValueOnce({ proposals: [proposal('v1', 'A.mp4'), proposal('v2', 'B.mp4')] })
      .mockResolvedValueOnce({ proposals: [proposal('v2', 'B.mp4')] })
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')

    await userEvent.click(screen.getByRole('button', { name: 'Apply to 2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Applied to 1 video(s) · 1 failed — the failed rows stay listed for a retry', 'error'))
    expect(onClose).not.toHaveBeenCalled()
    expect(await screen.findByText('1 / 1 rows checked')).toBeInTheDocument()
    expect(screen.getByText('B.mp4: no match')).toBeInTheDocument()
  })

  it('reports a failed proposal load', async () => {
    mocks.getOnlineMetadataProposals.mockRejectedValueOnce(new Error('offline'))
    render(<OnlineMetadataDialog onClose={onClose} />)

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not load online matches: offline', 'error'))
  })

  it('reports a failed apply without closing', async () => {
    mocks.applyOnlineMetadata.mockRejectedValueOnce(new Error('server said no'))
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')

    await userEvent.click(screen.getByRole('button', { name: 'Apply to 2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Online metadata failed: server said no', 'error'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows the empty state and disables apply when nothing is pending', async () => {
    mocks.getOnlineMetadataProposals.mockResolvedValue({ proposals: [] })
    render(<OnlineMetadataDialog onClose={onClose} />)

    expect(await screen.findByText(/No pending matches/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply to 0' })).toBeDisabled()
  })
})