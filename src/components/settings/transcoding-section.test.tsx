import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConvertSection } from './transcoding-section'

// The section talks to the server through the api helper; the store is not
// involved, so only the api surface is replaced.
const getConvertSettings = vi.fn()
const updateConvertSettings = vi.fn()
// A getter, so a case can flip the client capability without reloading the module.
const flags = vi.hoisted(() => ({ local: true }))

vi.mock('@/lib/api', () => ({
  api: {
    getConvertSettings: (...args: unknown[]) => getConvertSettings(...args),
    updateConvertSettings: (...args: unknown[]) => updateConvertSettings(...args),
  },
  get isLocalClient() { return flags.local },
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

const settings = {
  encoders: [
    { id: 'auto', label: 'Auto (hardware if available)' },
    { id: 'libx264', label: 'Software (libx264)' },
    { id: 'h264_qsv', label: 'Intel QSV', available: false },
  ],
  encoder: 'auto',
  quality: 19,
  softwareRungs: 1,
}

beforeEach(() => {
  vi.clearAllMocks()
  flags.local = true
  getConvertSettings.mockResolvedValue(settings)
  updateConvertSettings.mockImplementation(async (next: typeof settings) => next)
})

describe('ConvertSection', () => {
  it('shows the encoders and the current quality', async () => {
    render(<ConvertSection />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Encoder' })).toBeInTheDocument())
    expect(screen.getByRole('combobox', { name: 'Encoder' })).toHaveValue('auto')
    expect(screen.getByRole('combobox', { name: 'Software quality tiers' })).toHaveValue('1')
    // An encoder the probe could not use is listed but not selectable.
    expect(screen.getByRole('option', { name: /Intel QSV.*unavailable/ })).toBeDisabled()
    expect(screen.getByText('19 (balanced)')).toBeInTheDocument()
  })

  it('saves the software rung budget together with the encoder', async () => {
    render(<ConvertSection />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Encoder' })).toBeInTheDocument())
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Software quality tiers' }), '2')

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateConvertSettings).toHaveBeenCalledWith({
      encoder: 'auto',
      quality: 19,
      softwareRungs: 2,
    }))
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('saved'), 'success')
  })

  it('keeps the save button disabled until something changes', async () => {
    render(<ConvertSection />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled())

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Software quality tiers' }), '3')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('reports a failed save instead of pretending it worked', async () => {
    updateConvertSettings.mockRejectedValueOnce(new Error('server said no'))
    render(<ConvertSection />)

    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled())
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Software quality tiers' }), '2')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Save failed: server said no', 'error'))
  })

  it('reports a failed load', async () => {
    getConvertSettings.mockRejectedValueOnce(new Error('probe unavailable'))
    render(<ConvertSection />)

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Could not load convert settings: probe unavailable',
      'error',
    ))
    expect(screen.getByText('Convert settings unavailable.')).toBeInTheDocument()
  })

  it('re-probes hardware encoders on demand and locks the controls meanwhile', async () => {
    render(<ConvertSection />)
    await waitFor(() => expect(screen.getByRole('button', { name: /Re-probe/ })).toBeEnabled())

    let deliver!: (value: typeof settings) => void
    getConvertSettings.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve }))
    await userEvent.click(screen.getByRole('button', { name: /Re-probe/ }))
    await waitFor(() => expect(getConvertSettings).toHaveBeenLastCalledWith(true))

    // Probing is busy work: neither control accepts a click while it runs.
    expect(screen.getByRole('button', { name: /Re-probe/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    deliver({ ...settings, encoder: 'libx264' })
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Encoder' })).toHaveValue('libx264'))
    expect(getConvertSettings).toHaveBeenCalledTimes(2)
  })

  it('names software encoding when the saved encoder is libx264', async () => {
    render(<ConvertSection />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Encoder' })).toBeInTheDocument())

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Encoder' }), 'libx264')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Convert settings saved — new jobs use software encoding', 'success'))
    // Saving re-reads the settings so the form reflects the server's answer.
    expect(getConvertSettings).toHaveBeenCalledTimes(2)
  })

  it('labels the quality slider at every band', async () => {
    render(<ConvertSection />)
    const slider = await screen.findByRole('slider')

    for (const [value, label] of [['14', '14 (high)'], ['18', '18 (high)'], ['23', '23 (balanced)'], ['24', '24 (fast files)'], ['32', '32 (fast files)']] as const) {
      fireEvent.change(slider, { target: { value } })
      expect(screen.getByText(label)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    }
  })

  it('defaults the tier budget when the server omits it', async () => {
    getConvertSettings.mockResolvedValue({ encoders: settings.encoders, encoder: 'auto', quality: 19 })
    render(<ConvertSection />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Software quality tiers' })).toBeInTheDocument())
    // 19 is the stored quality and 1 the implied tier, so nothing is dirty yet.
    expect(screen.getByRole('combobox', { name: 'Software quality tiers' })).toHaveValue('1')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('hides the re-probe control from remote clients', async () => {
    flags.local = false
    render(<ConvertSection />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Encoder' })).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /Re-probe/ })).not.toBeInTheDocument()
  })

  it('locks both controls while the save is in flight', async () => {
    let finish!: (value: typeof settings) => void
    updateConvertSettings.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render(<ConvertSection />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled())

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Software quality tiers' }), '2')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled())
    expect(screen.getByRole('button', { name: /Re-probe/ })).toBeDisabled()

    finish({ ...settings, softwareRungs: 2 })
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('saved'), 'success'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })
})

