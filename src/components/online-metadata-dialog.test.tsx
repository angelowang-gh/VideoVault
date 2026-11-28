import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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

  it('lets an unchecked row be checked again', async () => {
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')

    const second = screen.getAllByRole('checkbox')[1]
    await userEvent.click(second)
    expect(screen.getByText('1 / 2 rows checked')).toBeInTheDocument()
    await userEvent.click(second)
    expect(screen.getByText('2 / 2 rows checked')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply to 2' })).toBeEnabled()
  })

  it('stops before applying when the confirmation is declined', async () => {
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')
    await userEvent.click(screen.getByRole('button', { name: 'Apply to 2' }))
    const prompt = await screen.findByRole('dialog', { name: 'Confirm action' })

    await userEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirm action' })).toBeNull())
    expect(mocks.applyOnlineMetadata).not.toHaveBeenCalled()
    expect(mocks.refreshVideos).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Apply to 2' })).toBeEnabled()
  })

  it('reports progress while the server keeps working', async () => {
    mocks.getOnlineMetadataStatus
      .mockResolvedValueOnce(applyStatus({ running: true, total: 3, processed: 1, applied: 1, posters: 1 }))
      .mockResolvedValueOnce(applyStatus())
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')
    await userEvent.click(screen.getByRole('button', { name: 'Apply to 2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    expect(await screen.findByText('Applying 1/3 · 1 updated · 1 poster(s)')).toBeInTheDocument()
    await waitFor(() => expect(mocks.getOnlineMetadataStatus).toHaveBeenCalledTimes(2), { timeout: 4000 })
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('renders a row with a known title and no poster or reasons', async () => {
    mocks.getOnlineMetadataProposals.mockResolvedValue({
      proposals: [
        {
          ...proposal('v3', 'C.mkv'),
          currentTitle: 'Old', currentYear: 2019,
          candidateTitle: 'Old', candidateYear: null,
          hasPoster: false, reasons: [], score: 0.42,
        },
        {
          ...proposal('v4', 'D.mkv'),
          currentTitle: 'Old', currentYear: null,
          candidateTitle: 'New', candidateYear: 2001,
          reasons: ['year differs'],
        },
      ],
    })
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('C.mkv')

    expect(screen.getByText('Old (2019)')).toBeInTheDocument()
    // Two bare "Old" labels: row A's candidate (same title, so it stays muted)
    // and row B's current title, which has no year to put in parentheses.
    expect(screen.getAllByText('Old')).toHaveLength(2)
    expect(screen.getByText('New (2001)')).toBeInTheDocument()
    expect(screen.getByText('42%')).toBeInTheDocument()
    expect(screen.getByText('year differs')).toBeInTheDocument()
    // Only the second row carries a poster badge.
    expect(screen.getAllByText('poster')).toHaveLength(1)
  })

  it('caps the failure list at five rows and falls back to the video id', async () => {
    const failures = [
      { videoId: 'f1', name: '', error: 'err 1' },
      ...Array.from({ length: 5 }, (_, i) => ({ videoId: `f${i + 2}`, name: `bad ${i + 2}.mp4`, error: `err ${i + 2}` })),
    ]
    mocks.getOnlineMetadataStatus.mockResolvedValue(applyStatus({ applied: 0, posters: 0, failed: 6, processed: 6, total: 6, failures }))
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')
    await userEvent.click(screen.getByRole('button', { name: 'Apply to 2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Applied to 0 video(s) · 6 failed — the failed rows stay listed for a retry', 'error'))
    expect(screen.getByText('Failed (6)')).toBeInTheDocument()
    expect(screen.getByText('f1: err 1')).toBeInTheDocument()
    expect(screen.queryByText('bad 6.mp4: err 6')).toBeNull()
  })

  it('mentions skipped rows in the success toast', async () => {
    mocks.getOnlineMetadataStatus.mockResolvedValue(applyStatus({ skipped: 1 }))
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')
    await userEvent.click(screen.getByRole('button', { name: 'Apply to 2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Applied to 2 video(s) · 2 poster(s) · 1 unchanged', 'success'))
  })

  it('closes on cancel and on a backdrop click', async () => {
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')
    const dialog = screen.getByRole('dialog')

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(onClose).toHaveBeenCalledTimes(1)

    await userEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('refuses cancel and backdrop dismissal while applying', async () => {
    mocks.applyOnlineMetadata.mockImplementation(() => new Promise(() => {}))
    render(<OnlineMetadataDialog onClose={onClose} />)
    await screen.findByText('A.mp4')
    await userEvent.click(screen.getByRole('button', { name: 'Apply to 2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled())
    const dialog = screen.getByRole('dialog')
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await userEvent.click(dialog)

    expect(onClose).not.toHaveBeenCalled()
  })

  it('ignores a proposal load that settles after unmount', async () => {
    let resolve!: (value: { proposals: OnlineMetadataProposal[] }) => void
    mocks.getOnlineMetadataProposals.mockReturnValue(new Promise(r => { resolve = r }))
    const first = render(<OnlineMetadataDialog onClose={onClose} />)
    first.unmount()
    resolve({ proposals: [] })

    let reject!: (err: Error) => void
    mocks.getOnlineMetadataProposals.mockReturnValue(new Promise((_, r) => { reject = r }))
    const second = render(<OnlineMetadataDialog onClose={onClose} />)
    second.unmount()
    reject(new Error('late failure'))

    await Promise.resolve()
    await Promise.resolve()
    expect(toast).not.toHaveBeenCalled()
  })
})