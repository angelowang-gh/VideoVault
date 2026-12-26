import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react'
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
  startScanPathRemap: vi.fn(),
  pollScanPathRemap: vi.fn(),
  onAdd: vi.fn(),
  onRemove: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
  // Host vs LAN client is decided per test through a getter, so the same
  // module mock can switch both ways.
  host: { value: true },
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
    startScanPathRemap: mocks.startScanPathRemap,
    pollScanPathRemap: mocks.pollScanPathRemap,
  },
  get isLocalClient() { return mocks.host.value },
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
    mocks.host.value = true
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

function rowFor(path: string): HTMLElement {
  return screen.getByText(path).closest('div.rounded-lg') as HTMLElement
}

async function openDefaults(): Promise<HTMLElement> {
  // Row actions in order: remap, defaults, remove.
  await userEvent.click(within(rowFor(LOCAL)).getAllByRole('button')[1])
  return screen.findByRole('dialog', { name: /Default metadata for new videos/ })
}

async function openRemap(): Promise<HTMLElement> {
  await userEvent.click(within(rowFor(LOCAL)).getByTitle(/Folder renamed or moved on disk/))
  return screen.findByRole('dialog', { name: /Re-attach metadata to a moved folder/ })
}

async function pickNewLocation(dialog: HTMLElement): Promise<void> {
  await userEvent.click(within(dialog).getByRole('button', { name: /Pick new location/ }))
  await userEvent.click(await screen.findByRole('button', { name: 'pick folder' }))
}

describe('ScanPathsSection failure paths', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.host.value = true
    mocks.getScanHealth.mockResolvedValue({ paths: [] })
    mocks.getScanPathDefaults.mockResolvedValue({})
    mocks.getScanProgress.mockResolvedValue({ jobs: [] })
    mocks.confirm.mockResolvedValue(true)
    mocks.onAdd.mockResolvedValue(undefined)
    mocks.onRemove.mockResolvedValue(undefined)
    mocks.updateScanPathDefaults.mockResolvedValue({ defaults: { year: 2024 } })
  })

  it('leaves the folder in place when the removal is dismissed', async () => {
    mocks.confirm.mockResolvedValue(false)
    renderSection([LOCAL])

    await userEvent.click(within(rowFor(LOCAL)).getAllByRole('button')[2])
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled())
    expect(mocks.onRemove).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('reports a removal the server refused', async () => {
    mocks.onRemove.mockRejectedValue(new Error('folder is locked'))
    renderSection([LOCAL])

    await userEvent.click(within(rowFor(LOCAL)).getAllByRole('button')[2])
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('folder is locked', 'error'))
  })

  it('reports a scan that never starts', async () => {
    mocks.startScan.mockRejectedValue(new Error('already scanning'))
    renderSection([LOCAL])

    await userEvent.click(await screen.findByRole('button', { name: /Scan now/ }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('already scanning', 'error'))
    expect(screen.getByRole('button', { name: /Scan now/ })).toBeEnabled()
  })

  it('adds a folder when Enter is pressed in the input', async () => {
    renderSection([])

    const input = await screen.findByPlaceholderText('Enter folder path, e.g. D:\\Videos')
    await userEvent.type(input, `${LOCAL}{Enter}`)
    await waitFor(() => expect(mocks.onAdd).toHaveBeenCalledWith(LOCAL))
    expect(mocks.toast).toHaveBeenCalledWith('Folder added — scanning in the background', 'success')
  })

  it('labels a failed folder as unreadable', async () => {
    mocks.getScanHealth.mockResolvedValue({ paths: [{ path: LOCAL, status: 'failed', unreadableDirs: 0 }] })
    renderSection([LOCAL])

    expect(await screen.findByText('unreadable')).toBeInTheDocument()
    expect(screen.getByTitle('Videos in this folder are temporarily missing from the library')).toBeInTheDocument()
  })

  it('confirms a healthy folder is readable', async () => {
    mocks.getScanHealth.mockResolvedValue({ paths: [{ path: LOCAL, status: 'online', unreadableDirs: 0 }] })
    renderSection([LOCAL])

    expect(await screen.findByText('online')).toBeInTheDocument()
    expect(screen.getByTitle('Folder is readable')).toBeInTheDocument()
    expect(screen.queryByText(/subfolder\(s\) unreadable/)).not.toBeInTheDocument()
  })

  it('skips the estimate and the bar while the folder count is unknown', async () => {
    mocks.getScanProgress.mockResolvedValue({
      jobs: [scanningJob({ dirsDone: 3, dirsTotal: 0 })],
    })
    renderSection([LOCAL])

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('Scanning 3/? folders · 42 video(s)')
    expect(status).not.toHaveTextContent(/about/)
    expect(status.querySelector('[style*="width"]')).toBeNull()
  })

  it('shows a full bar and no estimate on the last folder', async () => {
    mocks.getScanProgress.mockResolvedValue({
      jobs: [scanningJob({ dirsDone: 10, dirsTotal: 10 })],
    })
    renderSection([LOCAL])

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('Scanning 10/10 folders · 42 video(s)')
    expect(status).not.toHaveTextContent(/about/)
    expect(status.querySelector('[style*="width: 100%"]')).not.toBeNull()
  })

  it('rounds an hour-scale estimate instead of printing thousands of minutes', async () => {
    // One folder in about a second, 3999 folders left → ~67 minutes, printed
    // as "1h 7m" rather than "4000m". The minute itself drifts with real time.
    mocks.getScanProgress.mockResolvedValue({
      jobs: [scanningJob({ dirsDone: 1, dirsTotal: 4000, startedAt: Date.now() - 1000 })],
    })
    renderSection([LOCAL])

    const status = await screen.findByRole('status')
    // The minute itself drifts with real time between startedAt and the render
    // (a busy CI runner can add a couple of minutes), so assert the hour-scale
    // rounding and a sane minute window rather than two exact integers.
    const text = status.textContent ?? ''
    const estimate = text.match(/· about 1h (\d+)m left/)
    expect(estimate, text).not.toBeNull()
    expect(Number(estimate![1])).toBeGreaterThanOrEqual(6)
    expect(Number(estimate![1])).toBeLessThanOrEqual(15)
  })

  it('hides every write control from a LAN client', async () => {
    mocks.host.value = false
    renderSection([LOCAL])

    expect(await screen.findByText(LOCAL)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Scan now/ })).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/Enter folder path/)).not.toBeInTheDocument()
    expect(within(rowFor(LOCAL)).queryAllByRole('button')).toHaveLength(0)
  })
})

describe('ScanPathsSection default metadata', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.host.value = true
    mocks.getScanHealth.mockResolvedValue({ paths: [] })
    mocks.getScanPathDefaults.mockResolvedValue({})
    mocks.getScanProgress.mockResolvedValue({ jobs: [] })
    mocks.confirm.mockResolvedValue(true)
    mocks.onAdd.mockResolvedValue(undefined)
    mocks.onRemove.mockResolvedValue(undefined)
    mocks.updateScanPathDefaults.mockResolvedValue({ defaults: { year: 2024 } })
  })

  it('opens with what is stored and marks the row as configured', async () => {
    mocks.getScanPathDefaults.mockResolvedValue({ [LOCAL]: { country: 'Japan', year: 2024 } })
    renderSection([LOCAL])

    expect(await screen.findByTitle('Default metadata: country Japan, year 2024')).toBeInTheDocument()

    const dialog = await openDefaults()
    expect(within(dialog).getByPlaceholderText('e.g. 2024')).toHaveValue('2024')
    expect(within(dialog).getByLabelText(/Country/)).toHaveValue('Japan')
    expect(within(dialog).getByLabelText(/Scene/)).toHaveValue('')
  })

  it('clears the stored defaults', async () => {
    mocks.getScanPathDefaults.mockResolvedValue({ [LOCAL]: { year: 2024 } })
    mocks.updateScanPathDefaults.mockResolvedValue({ defaults: null })
    renderSection([LOCAL])

    const dialog = await openDefaults()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Clear' }))

    await waitFor(() => expect(mocks.updateScanPathDefaults).toHaveBeenCalledWith(LOCAL, null))
    expect(mocks.toast).toHaveBeenCalledWith('Default metadata cleared', 'info')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Default metadata/ })).not.toBeInTheDocument())
  })

  it('says nothing was filled when the backfill has no blanks left', async () => {
    mocks.applyScanPathDefaults.mockResolvedValue({
      updated: 0, fields: { country: 0, scene: 0, year: 0, rating: 0 },
    })
    renderSection([LOCAL])

    const dialog = await openDefaults()
    await userEvent.type(within(dialog).getByPlaceholderText('e.g. 2024'), '2024')
    await userEvent.click(within(dialog).getByRole('button', { name: /Save & apply to existing/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Nothing to fill — every video in this folder already has these values set', 'info'))
  })

  it('keeps the dialog open and reports a rejected save', async () => {
    mocks.updateScanPathDefaults.mockRejectedValue(new Error('folder is offline'))
    renderSection([LOCAL])

    const dialog = await openDefaults()
    await userEvent.type(within(dialog).getByPlaceholderText('e.g. 2024'), '2024')
    await userEvent.click(within(dialog).getByRole('button', { name: /^Save$/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('folder is offline', 'error'))
    expect(screen.getByRole('dialog', { name: /Default metadata/ })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /^Save$/ })).toBeEnabled()
  })
})

describe('ScanPathsSection remap', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.host.value = true
    mocks.getScanHealth.mockResolvedValue({ paths: [] })
    mocks.getScanPathDefaults.mockResolvedValue({})
    mocks.getScanProgress.mockResolvedValue({ jobs: [] })
    mocks.confirm.mockResolvedValue(true)
    mocks.onAdd.mockResolvedValue(undefined)
    mocks.onRemove.mockResolvedValue(undefined)
  })

  it('will not start without a chosen location', async () => {
    renderSection([LOCAL])
    const dialog = await openRemap()

    expect(within(dialog).getByRole('button', { name: /^Remap$/ })).toBeDisabled()
    await pickNewLocation(dialog)
    expect(within(dialog).getByText('D:\\Picked')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /^Remap$/ })).toBeEnabled()
  })

  it('walks the job to done and refreshes the folders from the server', async () => {
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap.mockResolvedValue({ state: 'done', migratedCount: 2, total: 2, unmatched: [] })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))

    expect(await within(dialog).findByText('Remapped 2 of 2 video(s) to the new location.')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(mocks.onAdd).toHaveBeenCalledWith('D:\\Picked'))
    expect(mocks.startScanPathRemap).toHaveBeenCalledWith(LOCAL, 'D:\\Picked', false)
  })

  it('stops at blocked when videos are missing and forces only when asked', async () => {
    // A job that finds videos missing at the new location commits nothing.
    // The dialog says so, and the second attempt is the user's own word.
    const missing = [{ path: 'D:\\old\\x.mp4', name: 'x.mp4' }]
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap.mockResolvedValue({ state: 'blocked', total: 3, migratedCount: 0, current: null, unmatched: missing })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))

    expect(await within(dialog).findByText('Not remapped yet: 1 of 3 video(s) were not found at the new location.')).toBeInTheDocument()
    expect(within(dialog).getByText(/Nothing has been changed\. Finish copying or restoring the folder, then check again\./)).toBeInTheDocument()
    expect(within(dialog).getByTitle('D:\\old\\x.mp4')).toHaveTextContent('x.mp4')
    expect(mocks.startScanPathRemap).toHaveBeenCalledTimes(1)
    expect(mocks.onAdd).not.toHaveBeenCalled()

    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j2' })
    mocks.pollScanPathRemap.mockResolvedValue({ state: 'done', total: 3, migratedCount: 2, current: null, unmatched: missing })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remap the 2 found' }))

    expect(mocks.startScanPathRemap).toHaveBeenLastCalledWith(LOCAL, 'D:\\Picked', true)
    expect(await within(dialog).findByText('Remapped 2 of 3 video(s) to the new location.')).toBeInTheDocument()
    // What became of the ones left behind, said plainly: the orphan report is
    // where they end up, not another remap.
    expect(within(dialog).getByText(/Their records stay under the old path and are listed in the orphan report/)).toBeInTheDocument()
    expect(within(dialog).getByText(/they come in as new videos without their metadata/)).toBeInTheDocument()
  })

  it('checks again from the blocked panel without forcing', async () => {
    // The copy is finished while the dialog stays open: one click re-runs the
    // plain remap against the folder that is already picked.
    mocks.startScanPathRemap.mockResolvedValueOnce({ jobId: 'j1' }).mockResolvedValueOnce({ jobId: 'j2' })
    mocks.pollScanPathRemap
      .mockResolvedValueOnce({ state: 'blocked', total: 2, migratedCount: 0, current: null, unmatched: [{ path: 'D:\\old\\x.mp4', name: 'x.mp4' }] })
      .mockResolvedValue({ state: 'done', total: 2, migratedCount: 2, current: null, unmatched: [] })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))
    await within(dialog).findByText('Not remapped yet: 1 of 2 video(s) were not found at the new location.')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Check again' }))

    expect(mocks.startScanPathRemap).toHaveBeenLastCalledWith(LOCAL, 'D:\\Picked', false)
    expect(await within(dialog).findByText('Remapped 2 of 2 video(s) to the new location.')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(mocks.onAdd).toHaveBeenCalledWith('D:\\Picked'))
  })

  it('cancels out of blocked without refreshing anything', async () => {
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap.mockResolvedValue({
      state: 'blocked', total: 2, migratedCount: 0, current: null, unmatched: [{ path: 'D:\\old\\x.mp4', name: 'x.mp4' }],
    })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))
    await within(dialog).findByText('Not remapped yet: 1 of 2 video(s) were not found at the new location.')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Re-attach/ })).not.toBeInTheDocument())
    expect(mocks.onAdd).not.toHaveBeenCalled()
    expect(mocks.startScanPathRemap).toHaveBeenCalledTimes(1)
  })

  it('offers no forced remap when none of the videos is at the new location', async () => {
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap.mockResolvedValue({
      state: 'blocked', total: 2, migratedCount: 0, current: null,
      unmatched: [{ path: 'D:\\old\\x.mp4', name: 'x.mp4' }, { path: 'D:\\old\\y.mp4', name: 'y.mp4' }],
    })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))

    expect(await within(dialog).findByText('None of the 2 recorded video(s) is at the new location.')).toBeInTheDocument()
    // Nothing to commit, so nothing to force: a retry and a way out only.
    expect(within(dialog).queryByRole('button', { name: /Remap the/ })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Check again' })).toBeEnabled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Re-attach/ })).not.toBeInTheDocument())
    expect(mocks.onAdd).not.toHaveBeenCalled()
  })

  it('keeps the blocked panel and re-arms the button when the forced start is refused', async () => {
    mocks.startScanPathRemap
      .mockResolvedValueOnce({ jobId: 'j1' })
      .mockRejectedValueOnce(new Error('a remap is already running'))
    mocks.pollScanPathRemap.mockResolvedValue({
      state: 'blocked', total: 3, migratedCount: 0, current: null, unmatched: [{ path: 'D:\\old\\x.mp4', name: 'x.mp4' }],
    })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))
    await within(dialog).findByText('Not remapped yet: 1 of 3 video(s) were not found at the new location.')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Remap the 2 found' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('a remap is already running', 'error'))

    expect(within(dialog).getByRole('button', { name: 'Remap the 2 found' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Check again' })).toBeEnabled()
    expect(within(dialog).getByText('Not remapped yet: 1 of 3 video(s) were not found at the new location.')).toBeInTheDocument()
  })

  it('shows progress, the files left behind, then the verdict', async () => {
    // Only a forced job moves while videos are missing, so that is the path:
    // blocked first, then the migrations, then the verdict with the rest.
    const missing = [{ path: 'D:\\new\\x.mp4', name: 'x.mp4' }]
    mocks.startScanPathRemap.mockResolvedValueOnce({ jobId: 'j1' }).mockResolvedValueOnce({ jobId: 'j2' })
    mocks.pollScanPathRemap
      .mockResolvedValueOnce({ state: 'blocked', total: 3, migratedCount: 0, current: null, unmatched: missing })
      .mockResolvedValueOnce({ state: 'migrating', migratedCount: 1, total: 3, current: 'b.mp4', unmatched: missing })
      .mockResolvedValue({ state: 'done', migratedCount: 2, total: 3, current: null, unmatched: missing })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))
    await within(dialog).findByText('Not remapped yet: 1 of 3 video(s) were not found at the new location.')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Remap the 2 found' }))
    expect(await within(dialog).findByText('Remapping 1/3 — b.mp4…')).toBeInTheDocument()
    expect(within(dialog).getByText(/1 file\(s\) were not found at the new location/)).toBeInTheDocument()
    expect(within(dialog).getByTitle('D:\\new\\x.mp4')).toHaveTextContent('x.mp4')
    // The next poll lands 800ms later.
    expect(await within(dialog).findByText('Remapped 2 of 3 video(s) to the new location.', {}, { timeout: 3000 }))
      .toBeInTheDocument()
  })

  it('reports a rollback and never claims the folders moved', async () => {
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap.mockResolvedValue({
      state: 'failed', migratedCount: 0, total: 2, unmatched: [], error: 'disk full',
    })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))

    expect(await within(dialog).findByText('Remap failed: disk full')).toBeInTheDocument()
    expect(within(dialog).getByText('Nothing was changed — the operation rolls back as a whole.')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Re-attach/ })).not.toBeInTheDocument())
    expect(mocks.onAdd).not.toHaveBeenCalled()
  })

  it('reports a start rejection and re-arms the button', async () => {
    mocks.startScanPathRemap.mockRejectedValue(new Error('source folder gone'))
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('source folder gone', 'error'))
    expect(within(dialog).getByRole('button', { name: /^Remap$/ })).toBeEnabled()
    expect(mocks.pollScanPathRemap).not.toHaveBeenCalled()
  })

  it('treats a dropped poll as transient and keeps going', async () => {
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue({ state: 'done', migratedCount: 1, total: 1, unmatched: [] })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))

    expect(await within(dialog).findByText('Remapped 1 of 1 video(s) to the new location.', {}, { timeout: 3000 }))
      .toBeInTheDocument()
  })

  it('dismisses on a backdrop click before a job starts', async () => {
    renderSection([LOCAL])
    const dialog = await openRemap()

    fireEvent.click(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Re-attach/ })).not.toBeInTheDocument())
    expect(mocks.startScanPathRemap).not.toHaveBeenCalled()
  })

  it('keeps the finished verdict on screen when the backdrop is clicked', async () => {
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap.mockResolvedValue({ state: 'done', migratedCount: 1, total: 1, unmatched: [] })
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))
    await within(dialog).findByText('Remapped 1 of 1 video(s) to the new location.')

    fireEvent.click(dialog)
    expect(screen.getByRole('dialog', { name: /Re-attach/ })).toBeInTheDocument()
  })

  it('still closes when the refresh after a remap fails', async () => {
    mocks.startScanPathRemap.mockResolvedValue({ jobId: 'j1' })
    mocks.pollScanPathRemap.mockResolvedValue({ state: 'done', migratedCount: 1, total: 1, unmatched: [] })
    mocks.onAdd.mockRejectedValue(new Error('refresh failed'))
    renderSection([LOCAL])

    const dialog = await openRemap()
    await pickNewLocation(dialog)
    await userEvent.click(within(dialog).getByRole('button', { name: /^Remap$/ }))
    await within(dialog).findByText('Remapped 1 of 1 video(s) to the new location.')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Re-attach/ })).not.toBeInTheDocument())
  })
})
