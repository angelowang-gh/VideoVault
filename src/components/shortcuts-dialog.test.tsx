import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ShortcutsDialog } from './shortcuts-dialog'

// jsdom's <dialog> needs its modal methods stubbed; the stub flips the
// `open` attribute so the dialog is visible to the accessibility tree.
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function close(this: HTMLDialogElement) { this.removeAttribute('open') },
  })
})

describe('ShortcutsDialog', () => {
  it('renders nothing while it is closed', () => {
    render(<ShortcutsDialog open={false} onClose={() => {}} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('lists the keyboard and search help', () => {
    render(<ShortcutsDialog open onClose={() => {}} />)

    expect(screen.getByRole('heading', { name: 'Keyboard & search help' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Library' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Player' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Search syntax' })).toBeInTheDocument()
    expect(screen.getByText('Jump to the search box')).toBeInTheDocument()
    expect(screen.getByText('res:4k|2k|1080p|720p|480p')).toBeInTheDocument()
  })

  it('closes on the close button', async () => {
    const onClose = vi.fn()
    render(<ShortcutsDialog open onClose={onClose} />)

    await userEvent.click(screen.getByRole('button', { name: 'Close help' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape without letting the browser cancel the dialog itself', () => {
    const onClose = vi.fn()
    render(<ShortcutsDialog open onClose={onClose} />)

    const dialog = screen.getByRole('dialog')
    const cancel = new Event('cancel', { cancelable: true })
    fireEvent(dialog, cancel)

    expect(onClose).toHaveBeenCalledTimes(1)
    // The dialog is closed through the prop, so React keeps owning `open`.
    expect(cancel.defaultPrevented).toBe(true)
  })

  it('closes on the backdrop but not on a click inside the panel', async () => {
    const onClose = vi.fn()
    render(<ShortcutsDialog open onClose={onClose} />)
    const dialog = screen.getByRole('dialog')

    await userEvent.click(screen.getByText('Jump to the search box'))
    expect(onClose).not.toHaveBeenCalled()

    await userEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('hands focus back to whatever opened it', async () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()

    const { unmount } = render(<ShortcutsDialog open onClose={() => {}} />)
    const close = screen.getByRole('button', { name: 'Close help' })
    close.focus()

    unmount()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('does not chase an opener that has already left the page', () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()

    const { unmount } = render(<ShortcutsDialog open onClose={() => {}} />)
    trigger.remove()

    expect(() => unmount()).not.toThrow()
    expect(document.activeElement).not.toBe(trigger)
  })
})

