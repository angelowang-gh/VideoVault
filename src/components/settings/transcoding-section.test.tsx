import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConvertSection } from './transcoding-section'

// The section talks to the server through the api helper; the store is not
// involved, so only the api surface is replaced.
const getConvertSettings = vi.fn()
const updateConvertSettings = vi.fn()

vi.mock('@/lib/api', () => ({
  api: {
    getConvertSettings: (...args: unknown[]) => getConvertSettings(...args),
    updateConvertSettings: (...args: unknown[]) => updateConvertSettings(...args),
  },
  isLocalClient: true,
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
})
