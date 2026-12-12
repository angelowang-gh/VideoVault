import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConfirmDialog, useConfirm } from './confirm'
import { setLanguagePreference } from '@/lib/i18n'

// jsdom implements <dialog> but not always its modal methods; the dialog
// opens through showModal(), so the prototype is stubbed for the whole suite.
// The stub also flips the `open` attribute: that is what makes the dialog
// visible to the accessibility tree.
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

describe('ConfirmDialog', () => {
  afterEach(() => setLanguagePreference('system'))

  it('renders nothing while it is closed', () => {
    render(<ConfirmDialog open={false} message="Delete?" onConfirm={() => {}} onCancel={() => {}} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows the message and both actions when open', () => {
    render(<ConfirmDialog open message="Delete 3 videos?" onConfirm={() => {}} onCancel={() => {}} />)

    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeInTheDocument()
    expect(screen.getByText('Delete 3 videos?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument()
  })

  it('reports the confirmation and the cancellation separately', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(<ConfirmDialog open message="Delete?" onConfirm={onConfirm} onCancel={onCancel} />)

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('cancels on Escape even when the native cancel event never arrives', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(<ConfirmDialog open message="Delete?" onConfirm={onConfirm} onCancel={onCancel} />)

    // Belt-and-braces path: the dialog's own key handler, not the cancel event.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('cancels on a backdrop click but not on a click inside the panel', async () => {
    const onCancel = vi.fn()
    render(<ConfirmDialog open message="Delete?" onConfirm={() => {}} onCancel={onCancel} />)
    const dialog = screen.getByRole('dialog')

    await userEvent.click(screen.getByText('Delete?'))
    expect(onCancel).not.toHaveBeenCalled()

    await userEvent.click(dialog)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('ignores other keys while open', () => {
    const onCancel = vi.fn()
    render(<ConfirmDialog open message="Delete?" onConfirm={() => {}} onCancel={onCancel} />)

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'a' })
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('speaks the action names in the chosen language', async () => {
    setLanguagePreference('zh')
    render(<ConfirmDialog open message="Delete?" onConfirm={() => {}} onCancel={() => {}} />)

    const dialog = screen.getByRole('dialog', { name: '确认操作' })
    expect(dialog).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
  })
})

// The hook is the promise-shaped wrapper every destructive action uses.
function Harness({ onResult }: { onResult: (value: boolean) => void }) {
  const { confirm, dialog } = useConfirm()
  return (
    <div>
      <button onClick={() => { void confirm('Delete?').then(onResult) }}>ask</button>
      {dialog}
    </div>
  )
}

describe('useConfirm', () => {
  it('resolves true when the action is confirmed', async () => {
    const onResult = vi.fn()
    render(<Harness onResult={onResult} />)

    await userEvent.click(screen.getByRole('button', { name: 'ask' }))
    expect(await screen.findByText('Delete?')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onResult).toHaveBeenCalledWith(true)
  })

  it('resolves false when the action is cancelled', async () => {
    const onResult = vi.fn()
    render(<Harness onResult={onResult} />)

    await userEvent.click(screen.getByRole('button', { name: 'ask' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(onResult).toHaveBeenCalledWith(false)
  })
})
