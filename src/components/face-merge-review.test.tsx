import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FaceMergeImpactList, useReviewedFaceMerge } from './face-merge-review'
import type { FaceMergeImpact, FaceMergePreview } from '@/lib/types'

// The reviewed-merge flow loads a server preview, shows the historical impact,
// and only then commits. The preview endpoint is replaced; the commit callback
// belongs to the caller and is supplied by each test.
const mocks = vi.hoisted(() => ({
  previewFaceMerge: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: { previewFaceMerge: (...args: unknown[]) => mocks.previewFaceMerge(...args) },
}))

function person(id: string, name: string, faceCount: number, videoCount: number, loaded = 0): FaceMergeImpact['source'] {
  return {
    id, name, faceUrl: `/faces/${id}.jpg`,
    faceCount, videoCount,
    loadedFaceCount: loaded, loadedVideoCount: Math.min(loaded, videoCount),
  }
}

function impact(source: string, target: string, combined = 10): FaceMergeImpact {
  return {
    source: person('src', source, 4, 3, 2),
    target: person('tgt', target, combined - 4, 5, 2),
    combinedFaceCount: combined,
    combinedVideoCount: 8,
  }
}

function preview(merges: FaceMergeImpact[]): FaceMergePreview {
  return { token: 'tok-1', merges, personUpdates: 3 }
}

// A host that exposes the hook the way the settings and face-manager callers do.
function Harness({ onResult, onRejected = () => {}, commit }: {
  onResult: (value: boolean) => void
  onRejected?: (error: unknown) => void
  commit: () => Promise<void>
}) {
  const { mergeFaceClusters, dialog } = useReviewedFaceMerge(commit)
  return (
    <div>
      <button onClick={() => {
        mergeFaceClusters('c1', 'c2').then(onResult).catch(onRejected)
      }}>start merge</button>
      {dialog}
    </div>
  )
}

const onResult = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mocks.previewFaceMerge.mockResolvedValue(preview([impact('Ada', 'Grace')]))
})

describe('FaceMergeImpactList', () => {
  it('names the surviving album and both sides of the merge', () => {
    render(<FaceMergeImpactList merges={[impact('Ada', 'Grace')]} />)

    expect(screen.getByText('Ada → Grace')).toBeInTheDocument()
    expect(screen.getByText(/Surviving name:/)).toBeInTheDocument()
    expect(screen.getByText(/Combined album: 10 historical faces/)).toBeInTheDocument()
  })

  it('warns that repeated targets must not be added together in a batch', () => {
    render(<FaceMergeImpactList merges={[impact('Ada', 'Grace'), impact('Lin', 'Grace')]} />)

    expect(screen.getByText(/repeated targets must not be added together/)).toBeInTheDocument()
    expect(screen.getAllByText(/This source \+ target before batch \(not a final batch total\)/)).toHaveLength(2)
  })

  it('omits the reference face when the snapshot has none', () => {
    // The server sends an empty string, not a missing key, when a person has
    // no representative face left.
    const merge = impact('Ada', 'Grace')
    merge.source = { ...merge.source, faceUrl: '' }
    render(<FaceMergeImpactList merges={[merge]} />)

    expect(screen.queryByAltText('Ada reference face')).not.toBeInTheDocument()
    expect(screen.getByAltText('Grace reference face')).toBeInTheDocument()
  })
})

describe('useReviewedFaceMerge', () => {
  it('shows the server preview before committing, then resolves true', async () => {
    const commit = vi.fn().mockResolvedValue(undefined)
    render(<Harness onResult={onResult} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))

    // Nothing is written until the review dialog is confirmed.
    await screen.findByRole('dialog')
    expect(commit).not.toHaveBeenCalled()
    expect(screen.getByText('Ada → Grace')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true))
  })

  it('resolves null when the review is cancelled', async () => {
    const commit = vi.fn()
    render(<Harness onResult={onResult} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    await screen.findByRole('dialog')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false))
    expect(commit).not.toHaveBeenCalled()
  })

  it('keeps the dialog open on a failed apply and re-arms Confirm after a reload', async () => {
    const commit = vi.fn()
      .mockRejectedValueOnce(new Error('conflict while writing'))
      .mockResolvedValueOnce(undefined)
    render(<Harness onResult={onResult} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    await screen.findByRole('dialog')

    await userEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Apply failed: conflict while writing')
    expect(onResult).not.toHaveBeenCalled()
    // Nothing is retried automatically: the operator must reload and re-review.
    expect(screen.getByRole('button', { name: 'Confirm merge' })).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: 'Reload preview' }))
    await waitFor(() => expect(mocks.previewFaceMerge).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm merge' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true))
  })

  it('reports a failed preview reload without dropping the dialog', async () => {
    mocks.previewFaceMerge
      .mockResolvedValueOnce(preview([impact('Ada', 'Grace')]))
      .mockRejectedValueOnce(new Error('server busy'))
    render(<Harness onResult={onResult} commit={() => Promise.resolve()} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    await screen.findByRole('dialog')

    await userEvent.click(screen.getByRole('button', { name: 'Reload preview' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Preview reload failed: server busy')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('applies a name-only preview without a second confirmation step', async () => {
    mocks.previewFaceMerge.mockResolvedValueOnce(preview([]))
    const commit = vi.fn().mockResolvedValue(undefined)
    render(<Harness onResult={onResult} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))

    // No albums merge, so the original click is the consent.
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('rejects when the preview cannot be loaded', async () => {
    mocks.previewFaceMerge.mockRejectedValueOnce(new Error('source person is gone'))
    const commit = vi.fn()
    const onRejected = vi.fn()
    render(<Harness onResult={onResult} onRejected={onRejected} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))

    // The call rejects instead of opening a dialog, and nothing is written.
    await waitFor(() => expect(onRejected).toHaveBeenCalledWith(new Error('source person is gone')))
    expect(onResult).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('ignores a second request while a review is already open', async () => {
    render(<Harness onResult={onResult} commit={() => Promise.resolve()} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    await screen.findByRole('dialog')

    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))

    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false))
    expect(mocks.previewFaceMerge).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('resolves null when the dialog unmounts while the preview is still loading', async () => {
    let deliver!: (value: FaceMergePreview) => void
    mocks.previewFaceMerge.mockReturnValue(new Promise(resolve => { deliver = resolve }))
    const { unmount } = render(<Harness onResult={onResult} commit={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))

    unmount()
    deliver(preview([impact('Ada', 'Grace')]))

    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('rejects the caller when the apply fails after the dialog unmounted', async () => {
    let fail!: (error: Error) => void
    const commit = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject }))
    const onRejected = vi.fn()
    const { unmount } = render(<Harness onResult={onResult} onRejected={onRejected} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    await screen.findByRole('dialog')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))
    await waitFor(() => expect(commit).toHaveBeenCalled())

    unmount()
    fail(new Error('tab closed mid-write'))

    await waitFor(() => expect(onRejected).toHaveBeenCalledWith(new Error('tab closed mid-write')))
    expect(onResult).not.toHaveBeenCalled()
  })

  it('cancels with Escape', async () => {
    render(<Harness onResult={onResult} commit={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    const dialog = await screen.findByRole('dialog')

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))

    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes on a backdrop click but not on a click inside the panel', async () => {
    render(<Harness onResult={onResult} commit={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    const dialog = await screen.findByRole('dialog')

    await userEvent.click(screen.getByText('Review merge'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(onResult).not.toHaveBeenCalled()

    await userEvent.click(dialog)
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false))
  })

  it('locks every control while the commit is writing', async () => {
    let done!: () => void
    const commit = vi.fn(() => new Promise<void>(resolve => { done = resolve }))
    render(<Harness onResult={onResult} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    await screen.findByRole('dialog')

    await userEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))

    const wait = await screen.findByRole('button', { name: 'Please wait…' })
    expect(wait).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reload preview' })).toBeDisabled()

    done()
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('downgrades to a name-only apply when a reload finds no albums left', async () => {
    mocks.previewFaceMerge
      .mockResolvedValueOnce(preview([impact('Ada', 'Grace')]))
      .mockResolvedValueOnce(preview([]))
    const commit = vi.fn().mockResolvedValue(undefined)
    render(<Harness onResult={onResult} commit={commit} />)
    await userEvent.click(screen.getByRole('button', { name: 'start merge' }))
    await screen.findByRole('dialog')
    expect(screen.getByRole('button', { name: 'Confirm merge' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Reload preview' }))

    const nameOnly = await screen.findByRole('button', { name: 'Apply name' })
    expect(nameOnly).toBeEnabled()
    expect(screen.getByText(/No albums will merge/)).toBeInTheDocument()

    await userEvent.click(nameOnly)
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true))
  })
})