import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { toast, ToastContainer } from './toast'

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
