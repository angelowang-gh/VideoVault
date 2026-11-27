import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ScanPathsSection } from './scan-paths-section'

const mocks = vi.hoisted(() => ({
  getScanHealth: vi.fn(),
  getScanPathDefaults: vi.fn(),
  getScanProgress: vi.fn(),
  startScan: vi.fn(),
  cancelScan: vi.fn(),
  updateScanPathDefaults: vi.fn(),
  applyScanPathDefaults: vi.fn(),
  onAdd: vi.fn(),
  onRemove: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: {
    getScanHealth: mocks.getScanHealth,
    getScanPathDefaults: mocks.getScanPathDefaults,
    getScanProgress: mocks.getScanProgress,
    startScan: mocks.startScan,
    cancelScan: mocks.cancelScan,
    updateScanPathDefaults: mocks.updateScanPathDefaults,
    applyScanPathDefaults: mocks.applyScanPathDefaults,
  },
  isLocalClient: true,
}))
vi.mock('../ui/toast', () => ({ toast: mocks.toast }))
vi.mock('../ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('../folder-picker', () => ({
  FolderPicker: ({ open, onPick }: { open: boolean; onPick: (folder: string) => void }) => (
    open
      ? <div role="dialog"><button onClick={() => onPick('D:\\Picked')}>pick folder</button></div>
      : null
  ),
}))

const NAS = '\\\\nas\\videos'
const LOCAL = 'D:\\Videos'

function scanningJob(overrides: Record<string, unknown> = {}) {
  return {
    scanPath: LOCAL,
    state: 'scanning',
    dirsDone: 3,
    dirsTotal: 10,
    filesFound: 42,
    startedAt: Date.now() - 7000,
    ...overrides,
  }
}

function renderSection(scanPaths: string[] = [LOCAL, NAS]) {
  render(
    <ScanPathsSection
      scanPaths={scanPaths}
      countries={['Japan', 'USA']}
      scenes={['SceneA']}
      onAdd={mocks.onAdd}
      onRemove={mocks.onRemove}
    />,
  )
}

describe('ScanPathsSection', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.getScanHealth.mockResolvedValue({ paths: [] })
    mocks.getScanPathDefaults.mockResolvedValue({})
    mocks.getScanProgress.mockResolvedValue({ jobs: [] })
    mocks.confirm.mockResolvedValue(true)
    mocks.onAdd.mockResolvedValue(undefined)
    mocks.onRemove.mockResolvedValue(undefined)
    mocks.updateScanPathDefaults.mockResolvedValue({ defaults: { year: 2024 } })
  })

  it('explains itself when no folder is configured', async () => {
    renderSection([])
    expect(await screen.findByText('No folders added yet')).toBeInTheDocument()
    // No folders means no "Scan now" either.
    expect(screen.queryByRole('button', { name: /Scan now/ })).not.toBeInTheDocument()
  })

  it('marks an unreachable folder so a missing drive is visible', async () => {
    mocks.getScanHealth.mockResolvedValue({
      paths: [
        { path: LOCAL, status: 'online', unreadableDirs: 2 },
        { path: NAS, status: 'offline', unreadableDirs: 0 },
      ],
    })
    renderSection()

    expect(await screen.findByText('online')).toBeInTheDocument()
    expect(screen.getByText('offline')).toBeInTheDocument()
    expect(screen.getByText('2 subfolder(s) unreadable')).toBeInTheDocument()
    expect(screen.getByTitle('Videos in this folder are temporarily missing from the library')).toBeInTheDocument()
  })

  it('adds a folder and reports a rejection instead of a fake success', async () => {
    renderSection()
    const input = await screen.findByPlaceholderText('Enter folder path, e.g. D:\\Videos')

    expect(screen.getByRole('button', { name: /^Add$/ })).toBeDisabled()
    await userEvent.type(input, '  D:\\New\\Folder  ')
    await userEvent.click(screen.getByRole('button', { name: /^Add$/ }))
    await waitFor(() => expect(mocks.onAdd).toHaveBeenCalledWith('D:\\New\\Folder'))
    expect(mocks.toast).toHaveBeenCalledWith('Folder added — scanning in the background', 'success')
    expect(input).toHaveValue('')

    mocks.onAdd.mockRejectedValueOnce(new Error('path is not readable'))
    await userEvent.type(input, LOCAL)
    await userEvent.click(screen.getByRole('button', { name: /^Add$/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('path is not readable', 'error'))
  })

  it('fills the path from the folder picker', async () => {
    renderSection()
    await userEvent.click(await screen.findByRole('button', { name: /Browse…/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'pick folder' }))
    expect(screen.getByPlaceholderText('Enter folder path, e.g. D:\\Videos')).toHaveValue('D:\\Picked')
  })

  it('removes a folder only after the confirmation goes through', async () => {
    renderSection([LOCAL])
    const row = (await screen.findByText(LOCAL)).closest('div.rounded-lg') as HTMLElement
    // The host-only row actions are remap, defaults, remove — in that order.
    const remove = within(row).getAllByRole('button')[2]

    await userEvent.click(remove)
    await waitFor(() => expect(mocks.onRemove).toHaveBeenCalledWith(LOCAL))
    expect(mocks.confirm.mock.calls[0][0]).toContain('Remove "D:\\Videos" from the scan paths?')
    expect(mocks.toast).toHaveBeenCalledWith('Folder removed', 'info')
  })

  it('saves default metadata and refuses an out-of-range year', async () => {
    renderSection([LOCAL])
    const row = (await screen.findByText(LOCAL)).closest('div.rounded-lg') as HTMLElement
    await userEvent.click(within(row).getByTitle('Set default metadata for new videos in this folder'))

    const dialog = await screen.findByRole('dialog', { name: /Default metadata for new videos/ })
    const year = within(dialog).getByPlaceholderText('e.g. 2024')
    await userEvent.type(year, '18')
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Year must be between 1900 and 2100')
    expect(within(dialog).getByRole('button', { name: /^Save$/ })).toBeDisabled()

    await userEvent.clear(year)
    await userEvent.type(year, '2024')
    await userEvent.selectOptions(within(dialog).getByLabelText(/Country/), 'Japan')
    await userEvent.click(within(dialog).getByRole('button', { name: /^Save$/ }))

    await waitFor(() => expect(mocks.updateScanPathDefaults)
      .toHaveBeenCalledWith(LOCAL, { country: 'Japan', year: 2024 }))
    expect(mocks.toast).toHaveBeenCalledWith(
      'Default metadata saved — new videos pick it up automatically', 'success')
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('backfills existing videos through Save & apply', async () => {
    mocks.applyScanPathDefaults.mockResolvedValue({ updated: 7, fields: { country: 7, scene: 0, year: 0, rating: 0 } })
    renderSection([LOCAL])
    const row = (await screen.findByText(LOCAL)).closest('div.rounded-lg') as HTMLElement
    await userEvent.click(within(row).getByTitle('Set default metadata for new videos in this folder'))

    const dialog = await screen.findByRole('dialog', { name: /Default metadata for new videos/ })
    await userEvent.type(within(dialog).getByPlaceholderText('e.g. 2024'), '2024')
    await userEvent.click(within(dialog).getByRole('button', { name: /Save & apply to existing/ }))

    await waitFor(() => expect(mocks.applyScanPathDefaults).toHaveBeenCalledWith(LOCAL))
    // A backfill is informational, not a success banner: it changed blanks only.
    expect(mocks.toast).toHaveBeenCalledWith('Filled blanks on 7 video(s) (7 countries)', 'info')
  })

  it('shows scan progress per folder and cancels the running job', async () => {
    mocks.getScanProgress.mockResolvedValue({ jobs: [scanningJob()] })
    mocks.cancelScan.mockResolvedValue(undefined)
    renderSection()

    const status = await screen.findByRole('status')
    const row = status.closest('div.rounded-lg') as HTMLElement
    // 3 of 10 folders in ~7s → the estimate is a whole number of seconds, and
    // the bar is the done/total percentage.
    expect(status).toHaveTextContent(/Scanning 3\/10 folders · 42 video\(s\) · about \d+s left/)
    expect(status.querySelector('[style*="width: 30%"]')).not.toBeNull()
    expect(screen.getByRole('button', { name: /Scanning…/ })).toBeDisabled()

    await userEvent.click(within(row).getByTitle('Cancel this scan'))
    await waitFor(() => expect(mocks.cancelScan).toHaveBeenCalledWith(LOCAL))
    expect(mocks.toast).toHaveBeenCalledWith('Scan cancelled — the library keeps what it had before', 'info')
  })

  it('reports a failed scan and offers a manual rescan', async () => {
    mocks.getScanProgress.mockResolvedValue({
      jobs: [{ scanPath: LOCAL, state: 'failed', dirsDone: 0, dirsTotal: 0, filesFound: 0, startedAt: Date.now(), error: 'disk offline' }],
    })
    mocks.startScan.mockResolvedValue(undefined)
    renderSection()

    expect(await screen.findByText('Scan failed: disk offline')).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: /Scan now/ }))
    await waitFor(() => expect(mocks.startScan).toHaveBeenCalled())
  })
})
