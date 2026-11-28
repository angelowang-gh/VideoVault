import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { VideoFile } from '@/lib/types'
import { MetaSuggestDialog } from './meta-suggest-dialog'

// The dialog is the write surface of the offline filename parser: it previews
// every row, keeps only checked rows, and asks before writing. The parser itself
// is covered by server/meta-suggest.test.cjs, so this suite drives the real
// parser and asserts only what the dialog decides.
const mocks = vi.hoisted(() => ({
  batchUpdateMeta: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/lib/store', () => ({ useApp: () => ({ batchUpdateMeta: mocks.batchUpdateMeta }) }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))

function video(id: string, name: string): VideoFile {
  return { id, name, path: `C:\\Media\\${name}`, size: 1024, folder: 'C:\\Media', duration: 40 } as unknown as VideoFile
}

function renderDialog(videos: VideoFile[], onClose = vi.fn()) {
  const result = render(<MetaSuggestDialog videos={videos} onClose={onClose} />)
  return { ...result, onClose }
}

function dialog(): HTMLDialogElement {
  return document.querySelector('dialog') as HTMLDialogElement
}

function rowOf(name: string): HTMLElement {
  const label = screen.getByTitle(name)
  return label.closest('div.rounded-lg') as HTMLElement
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.confirm.mockResolvedValue(true)
  mocks.batchUpdateMeta.mockResolvedValue(undefined)
})

describe('preview', () => {
  it('checks only the rows whose filename actually offers something new', () => {
    renderDialog([video('v1', 'Sunrise.2020.1080p.WEB-DL.x264.mkv'), video('v2', 'Holiday.mp4')])

    const changed = rowOf('Sunrise.2020.1080p.WEB-DL.x264.mkv')
    const plain = rowOf('Holiday.mp4')
    expect(withinCheckbox(changed)).toBeChecked()
    expect(withinCheckbox(plain)).not.toBeChecked()
    // The parsed values are editable text, not a read-only preview.
    expect(screen.getByDisplayValue('Sunrise')).toBeInTheDocument()
    expect(screen.getByDisplayValue('2020')).toBeInTheDocument()
    expect(screen.getByText('1 / 2 rows checked')).toBeInTheDocument()
  })

  it('lifts the year and strips the series marker for an episode file', () => {
    renderDialog([video('v1', 'Great.Show.S01E02.2019.720p.mkv')])
    expect(screen.getByDisplayValue('Great Show')).toBeInTheDocument()
    expect(screen.getByDisplayValue('2019')).toBeInTheDocument()
  })

  it('leaves the apply button disabled while nothing is checked', async () => {
    renderDialog([video('v1', 'Holiday.mp4')])
    const apply = screen.getByRole('button', { name: 'Apply to selected' })
    expect(apply).toBeDisabled()

    await userEvent.click(withinCheckbox(rowOf('Holiday.mp4')))
    expect(apply).toBeEnabled()
    expect(screen.getByText('1 / 1 rows checked')).toBeInTheDocument()
  })

  it('keeps only digits in the year field', async () => {
    renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])
    const year = screen.getByDisplayValue('2020')
    await userEvent.clear(year)
    await userEvent.type(year, '18x0b0')
    expect(year).toHaveValue('1800')
  })
})

describe('applying', () => {
  it('writes the parsed title and year of a checked row', async () => {
    const { onClose } = renderDialog([video('v1', 'Sunrise.2020.1080p.WEB-DL.x264.mkv')])

    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    expect(mocks.confirm).toHaveBeenCalledWith(
      'Write the parsed description/year to 1 video(s)?\nExisting values are overwritten and can be edited later.',
    )
    expect(mocks.batchUpdateMeta).toHaveBeenCalledWith({ v1: { title: 'Sunrise', year: 2020 } })
    expect(mocks.toast).toHaveBeenCalledWith('Updated 1 video(s)', 'success')
    expect(onClose).toHaveBeenCalled()
  })

  it('never writes the rows the user unchecked', async () => {
    renderDialog([video('v1', 'Sunrise.2020.1080p.mkv'), video('v2', 'Great.Show.S01E02.2019.mkv')])

    await userEvent.click(withinCheckbox(rowOf('Great.Show.S01E02.2019.mkv')))
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    expect(mocks.batchUpdateMeta).toHaveBeenCalledWith({ v1: { title: 'Sunrise', year: 2020 } })
    expect(mocks.confirm).toHaveBeenCalledWith(expect.stringContaining('to 1 video(s)?'))
  })

  it('drops an edited year outside the allowed range but still writes the title', async () => {
    renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])
    const year = screen.getByDisplayValue('2020')
    await userEvent.clear(year)
    await userEvent.type(year, '1800')

    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))
    expect(mocks.batchUpdateMeta).toHaveBeenCalledWith({ v1: { title: 'Sunrise' } })
  })

  it('trims the title before writing it', async () => {
    renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])
    const title = screen.getByDisplayValue('Sunrise')
    await userEvent.clear(title)
    await userEvent.type(title, '  Sunrise again  ')

    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))
    expect(mocks.batchUpdateMeta).toHaveBeenCalledWith({ v1: { title: 'Sunrise again', year: 2020 } })
  })

  it('refuses to write a row with neither a description nor a year', async () => {
    renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])
    await userEvent.clear(screen.getByDisplayValue('Sunrise'))
    await userEvent.clear(screen.getByDisplayValue('2020'))

    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    expect(mocks.toast).toHaveBeenCalledWith('Nothing to apply (rows with an empty description are skipped)', 'error')
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.batchUpdateMeta).not.toHaveBeenCalled()
  })

  it('does not write anything when the confirmation is declined', async () => {
    mocks.confirm.mockResolvedValue(false)
    const { onClose } = renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])

    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    expect(mocks.batchUpdateMeta).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps the dialog open and reports the failure when the write fails', async () => {
    mocks.batchUpdateMeta.mockRejectedValue(new Error('locked'))
    const { onClose } = renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])

    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Write failed: locked', 'error'))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Apply to selected' })).toBeEnabled()
  })
})

describe('dismissal', () => {
  it('closes on Cancel without writing', async () => {
    const { onClose } = renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalled()
    expect(mocks.batchUpdateMeta).not.toHaveBeenCalled()
  })

  it('closes when the backdrop is clicked but not when the card is clicked', async () => {
    const { onClose } = renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])

    await userEvent.click(screen.getByText(/Fully offline parsing/))
    expect(onClose).not.toHaveBeenCalled()

    // A click whose target is the dialog itself is a backdrop click.
    fireEvent.click(dialog())
    expect(onClose).toHaveBeenCalled()
  })

  it('treats Escape as a cancel, and refuses it while a write is in flight', async () => {
    let finish: (value?: unknown) => void = () => {}
    mocks.batchUpdateMeta.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const { onClose } = renderDialog([video('v1', 'Sunrise.2020.1080p.mkv')])

    fireEvent(dialog(), new Event('cancel'))
    expect(onClose).toHaveBeenCalledTimes(1)

    onClose.mockClear()
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))
    // Busy: the spinner replaces nothing, but the buttons and the dialog lock.
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent(dialog(), new Event('cancel'))
    expect(onClose).not.toHaveBeenCalled()

    finish()
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })
})

// The row helper above needs the checkbox scoped to one row, not the whole dialog.
function withinCheckbox(row: HTMLElement): HTMLElement {
  return row.querySelector('input[type="checkbox"]') as HTMLElement
}
