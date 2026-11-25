import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConvertQueueIndicator } from './convert-queue-indicator'

// The indicator polls the queue; the suite replaces the two api calls it uses.
const getConvertQueue = vi.fn()
const convertVideo = vi.fn()

vi.mock('@/lib/api', () => ({
  api: {
    getConvertQueue: (...args: unknown[]) => getConvertQueue(...args),
    convertVideo: (...args: unknown[]) => convertVideo(...args),
  },
  isLocalClient: true,
}))

const idle = { running: false, pending: [], current: null, failed: [] }

beforeEach(() => {
  vi.clearAllMocks()
  getConvertQueue.mockResolvedValue(idle)
  convertVideo.mockResolvedValue({ started: true })
})

describe('ConvertQueueIndicator', () => {
  it('stays out of the way while the queue is idle', async () => {
    const { container } = render(<ConvertQueueIndicator />)
    await waitFor(() => expect(getConvertQueue).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the running conversion and its progress', async () => {
    getConvertQueue.mockResolvedValue({
      running: true,
      pending: [{ videoId: 'v2', name: 'b.mp4' }],
      current: { videoId: 'v1', name: 'a.mp4', percent: 42, speed: 1.5, error: null },
      failed: [],
    })
    render(<ConvertQueueIndicator />)

    expect(await screen.findByText('a.mp4')).toBeInTheDocument()
    expect(screen.getByText(/Converting \(1 queued\)/)).toBeInTheDocument()
    expect(screen.getByText('42% · 1.5x')).toBeInTheDocument()
  })

  it('lists failed conversions and retries them', async () => {
    getConvertQueue.mockResolvedValue({
      running: false,
      pending: [],
      current: null,
      failed: [{ videoId: 'v3', name: 'c.mp4', reason: 'source unreadable' }],
    })
    render(<ConvertQueueIndicator />)

    expect(await screen.findByText('c.mp4')).toBeInTheDocument()
    expect(screen.getByText('source unreadable')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(convertVideo).toHaveBeenCalledWith('v3'))
  })

  it('surfaces the server error of a running job', async () => {
    getConvertQueue.mockResolvedValue({
      running: true,
      pending: [],
      current: { videoId: 'v1', name: 'a.mp4', percent: 0, speed: null, error: 'no space left' },
      failed: [],
    })
    render(<ConvertQueueIndicator />)

    expect(await screen.findByText('no space left')).toBeInTheDocument()
  })
})
