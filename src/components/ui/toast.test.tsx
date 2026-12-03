import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { toast, toastUndo, ToastContainer, withSlowHint } from './toast'

// The container is the only writer of the module-level addToastFn, so each
// case mounts it fresh; RTL's cleanup detaches the previous one.
describe('ToastContainer', () => {
  it('ignores a toast fired before the container mounts', () => {
    expect(() => toast('before mount')).not.toThrow()
    expect(screen.queryByText('before mount')).not.toBeInTheDocument()
  })

  it('renders the three types with different live-region semantics', () => {
    render(<ToastContainer />)
    act(() => {
      toast('Saved', 'success')
      toast('Failed', 'error')
      toast('Just so you know')
    })

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent('Failed')
    expect(alerts[0]).toHaveAttribute('aria-live', 'assertive')
    expect(alerts[0]).toHaveClass('border-l-destructive')

    const statuses = screen.getAllByRole('status')
    expect(statuses).toHaveLength(2)
    for (const status of statuses) expect(status).toHaveAttribute('aria-live', 'polite')
    // The default type is info, so a bare toast() lands in the primary band.
    const info = screen.getByText('Just so you know').closest('div')!
    expect(info).toHaveClass('border-l-primary')
    expect(screen.getByText('Saved').closest('div')!).toHaveClass('border-l-[hsl(var(--tag-green))]')
  })

  it('drops a toast after three and a half seconds', () => {
    vi.useFakeTimers()
    try {
      render(<ToastContainer />)
      act(() => { toast('Fleeting', 'info') })
      expect(screen.getByText('Fleeting')).toBeInTheDocument()

      act(() => { vi.advanceTimersByTime(3400) })
      expect(screen.getByText('Fleeting')).toBeInTheDocument()

      act(() => { vi.advanceTimersByTime(100) })
      expect(screen.queryByText('Fleeting')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses immediately from the close button, leaving the others alone', () => {
    render(<ToastContainer />)
    act(() => {
      toast('Keep me', 'success')
      toast('Drop me', 'error')
    })

    // Two toasts, so the first button belongs to the first one.
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss notification' })[1])

    expect(screen.queryByText('Drop me')).not.toBeInTheDocument()
    expect(screen.getByText('Keep me')).toBeInTheDocument()
  })

  it('detaches on unmount so a later toast is a no-op', () => {
    const { unmount } = render(<ToastContainer />)
    act(() => { toast('shown while mounted', 'success') })
    unmount()

    expect(() => toast('after unmount')).not.toThrow()
    expect(screen.queryByText('after unmount')).not.toBeInTheDocument()
  })
})

// Risk tier L0: reversible actions take effect at once and offer Undo. The
// toast is the only place the user can still change their mind, so the button
// has to be real, named, and honest when the undo itself fails.
describe('toast with an action (Undo)', () => {
  it('renders the action button next to the message and runs it on click', async () => {
    const run = vi.fn()
    render(<ToastContainer />)
    act(() => { toast('Removed tag “Drama”', 'info', { action: { label: 'Undo', run } }) })

    const button = screen.getByRole('button', { name: 'Undo' })
    expect(button).toBeInTheDocument()
    expect(screen.getByText('Removed tag “Drama”')).toBeInTheDocument()

    fireEvent.click(button)
    expect(run).toHaveBeenCalledTimes(1)
    // The offer is spent: the toast goes away with the click.
    expect(screen.queryByText('Removed tag “Drama”')).not.toBeInTheDocument()
  })

  it('keeps an action toast up longer than a plain one', () => {
    vi.useFakeTimers()
    try {
      render(<ToastContainer />)
      act(() => {
        toast('plain', 'info')
        toast('with action', 'info', { action: { label: 'Undo', run: () => {} } })
      })
      act(() => { vi.advanceTimersByTime(3500) })
      expect(screen.queryByText('plain')).not.toBeInTheDocument()
      expect(screen.getByText('with action')).toBeInTheDocument()

      act(() => { vi.advanceTimersByTime(3500) })
      expect(screen.queryByText('with action')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('honours an explicit duration', () => {
    vi.useFakeTimers()
    try {
      render(<ToastContainer />)
      act(() => { toast('quick', 'info', { durationMs: 1000 }) })
      act(() => { vi.advanceTimersByTime(1000) })
      expect(screen.queryByText('quick')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('toastUndo confirms the undo with a success toast', async () => {
    const undo = vi.fn()
    render(<ToastContainer />)
    act(() => { toastUndo('Removed tag “Drama”', undo) })

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(undo).toHaveBeenCalledTimes(1)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Undone.')).toBeInTheDocument()
    // The undo toast is an ordinary success one, with no second Undo.
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('toastUndo reports a failed undo instead of pretending it worked', async () => {
    render(<ToastContainer />)
    act(() => { toastUndo('Removed tag “Drama”', async () => { throw new Error('disk full') }) })

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't undo: disk full")
    expect(screen.queryByText('Undone.')).not.toBeInTheDocument()
  })

  it('a two-argument toast still has no action button', () => {
    render(<ToastContainer />)
    act(() => { toast('classic', 'success') })
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss notification' })).toBeInTheDocument()
  })
})

// A recycle-bin operation is normally done in a second or two; on a machine
// whose bin holds tens of thousands of entries it can run far longer. The hint
// exists only for that case: nothing shows for a fast call, and it goes away
// the moment the work settles.
describe('withSlowHint', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  it('shows nothing when the work answers before the delay', async () => {
    vi.useFakeTimers()
    try {
      render(<ToastContainer />)
      const done = vi.fn()

      const running = withSlowHint(async () => 'ok', 'Still working', 3000).then(done)
      await act(async () => { vi.advanceTimersByTime(2000) })
      await act(async () => { await Promise.resolve() })
      expect(done).toHaveBeenCalledWith('ok')
      expect(screen.queryByText('Still working')).not.toBeInTheDocument()
      await running

      // The delay has now passed: the hint must not surface after the fact.
      act(() => { vi.advanceTimersByTime(5000) })
      expect(screen.queryByText('Still working')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('announces work that outlasts the delay and takes it back when the work ends', async () => {
    vi.useFakeTimers()
    try {
      render(<ToastContainer />)
      const work = deferred<string>()
      const running = withSlowHint(() => work.promise, 'Still working', 3000)

      await act(async () => { vi.advanceTimersByTime(2999) })
      expect(screen.queryByText('Still working')).not.toBeInTheDocument()
      await act(async () => { vi.advanceTimersByTime(1) })
      expect(screen.getByRole('status')).toHaveTextContent('Still working')
      // It is not a toast that quietly expires under a long operation.
      await act(async () => { vi.advanceTimersByTime(60_000) })
      expect(screen.getByText('Still working')).toBeInTheDocument()

      await act(async () => { work.resolve('done'); await running })
      expect(screen.queryByText('Still working')).not.toBeInTheDocument()
      expect(await running).toBe('done')
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes the hint back when the work fails, and hands the failure on', async () => {
    vi.useFakeTimers()
    try {
      render(<ToastContainer />)
      const work = deferred<string>()
      const running = withSlowHint(() => work.promise, 'Still working', 3000)
      running.catch(() => {})

      await act(async () => { vi.advanceTimersByTime(3000) })
      expect(screen.getByText('Still working')).toBeInTheDocument()

      let failure: unknown
      await act(async () => {
        work.reject(new Error('bin full'))
        failure = await running.catch(err => err)
      })
      expect((failure as Error).message).toBe('bin full')
      expect(screen.queryByText('Still working')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})
