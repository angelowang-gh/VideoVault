import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FaceManagementSection } from './faces-section'
import type { FaceClusterInfo } from '@/lib/types'

// The section owns rename / delete / merge affordances; the engine panel and
// the reviewed-merge wrapper are replaced so the suite stays on this list.
const mocks = vi.hoisted(() => ({
  getFaceClusterDeleteImpact: vi.fn(),
  flags: { local: true, mergeOk: true },
}))

vi.mock('@/lib/api', () => ({
  api: {
    getFaceClusterDeleteImpact: (...args: unknown[]) => mocks.getFaceClusterDeleteImpact(...args),
  },
  get isLocalClient() { return mocks.flags.local },
}))

vi.mock('../face-engine-panel', () => ({
  FaceEnginePanel: () => <div data-testid="engine-panel" />,
}))

vi.mock('../face-merge-review', () => ({
  useReviewedFaceMerge: (commit: (source: string, target: string, token: string) => Promise<void>) => ({
    mergeFaceClusters: async (source: string, target: string) => {
      if (!mocks.flags.mergeOk) return false
      await commit(source, target, 'pt')
      return true
    },
    dialog: null,
  }),
}))

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

const clusters: FaceClusterInfo[] = [
  { id: 'c1', name: 'Ada', faceCount: 2, videoIds: ['v1'], repFaceUrl: '/faces/c1.jpg' },
  { id: 'c2', name: 'Grace', faceCount: 1, videoIds: ['v2'], repFaceUrl: '/faces/c2.jpg' },
]

const onRename = vi.fn()
const onDelete = vi.fn()
const onMerge = vi.fn()

function renderSection(list: FaceClusterInfo[] = clusters) {
  return render(<FaceManagementSection clusters={list} onRename={onRename} onDelete={onDelete} onMerge={onMerge} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.flags.local = true
  mocks.flags.mergeOk = true
  onRename.mockResolvedValue(undefined)
  onDelete.mockResolvedValue(undefined)
  onMerge.mockResolvedValue(undefined)
  mocks.getFaceClusterDeleteImpact.mockResolvedValue({ name: 'Ada', faces: 2, videos: 1, previewToken: 'pt' })
})

describe('FaceManagementSection', () => {
  it('lists people with their video and face counts', () => {
    renderSection()
    expect(screen.getByText('Ada')).toBeInTheDocument()
    expect(screen.getByText('1 video · 2 faces')).toBeInTheDocument()
  })

  it('shows the empty state when nobody was detected', () => {
    renderSection([])
    expect(screen.getByText('No people detected yet')).toBeInTheDocument()
  })

  it('renames a person and reports success', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    const input = screen.getByDisplayValue('Ada')
    await userEvent.clear(input)
    await userEvent.type(input, 'Ada Lovelace')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onRename).toHaveBeenCalledWith('c1', 'Ada Lovelace'))
    expect(toast).toHaveBeenCalledWith('Person renamed', 'success')
  })

  it('reports a failed rename and keeps the editor open', async () => {
    onRename.mockRejectedValueOnce(new Error('name rejected'))
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('name rejected', 'error'))
    expect(screen.getByDisplayValue('Ada')).toBeInTheDocument()
  })

  it('asks how to resolve a duplicate name before renaming', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    const input = screen.getByDisplayValue('Ada')
    await userEvent.clear(input)
    await userEvent.type(input, 'Grace')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Duplicate person name detected')).toBeInTheDocument()
    expect(onRename).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Rename only, keep both' }))
    await waitFor(() => expect(onRename).toHaveBeenCalledWith('c1', 'Grace'))
  })

  it('deletes a person after the impact confirmation', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])

    expect(await screen.findByText(/2 faces from 1 video will be removed permanently/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith('c1', 'pt'))
    expect(toast).toHaveBeenCalledWith('Person "Ada" removed (2 faces discarded)', 'info')
  })

  it('keeps the person when the deletion is declined', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(onDelete).not.toHaveBeenCalled()
  })

  it('merges two people through the review wrapper', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Merge' })[0])
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Person to keep after merging' }), 'c2')
    await userEvent.click(screen.getByRole('button', { name: /Review merge/ }))

    await waitFor(() => expect(onMerge).toHaveBeenCalledWith('c1', 'c2', 'pt'))
    expect(toast).toHaveBeenCalledWith('People merged', 'success')
  })

  it('hides the delete affordance on LAN clients', () => {
    mocks.flags.local = false
    renderSection()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('ignores a blank rename instead of writing an empty name', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    await userEvent.clear(screen.getByDisplayValue('Ada'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onRename).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('saves the rename on Enter', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    const input = screen.getByDisplayValue('Ada')
    await userEvent.clear(input)
    await userEvent.type(input, 'Ada L{Enter}')

    await waitFor(() => expect(onRename).toHaveBeenCalledWith('c1', 'Ada L'))
  })

  it('closes the rename editor without writing on Cancel', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onRename).not.toHaveBeenCalled()
    expect(screen.queryByDisplayValue('Ada')).not.toBeInTheDocument()
    expect(screen.getAllByText('Ada').length).toBeGreaterThan(0)
  })

  it('uses singular counts when the impact is one face in one video', async () => {
    mocks.getFaceClusterDeleteImpact.mockResolvedValue({ name: 'Ada', faces: 1, videos: 1, previewToken: 'pt' })
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])

    expect(await screen.findByText(/1 face from 1 video will be removed permanently/)).toBeInTheDocument()
  })

  it('reports a failed impact lookup and re-enables the button', async () => {
    mocks.getFaceClusterDeleteImpact.mockRejectedValueOnce(new Error('cluster gone'))
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])

    await waitFor(() => expect(toast).toHaveBeenCalledWith('cluster gone', 'error'))
    expect(screen.getAllByRole('button', { name: 'Delete' })[0]).toBeEnabled()
  })

  it('reports a failed deletion after the user confirmed', async () => {
    onDelete.mockRejectedValueOnce(new Error('face store locked'))
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('face store locked', 'error'))
  })

  it('shows a checking label while the impact is being read', async () => {
    let release: (value: unknown) => void = () => {}
    mocks.getFaceClusterDeleteImpact.mockImplementation(() => new Promise(resolve => { release = resolve as (v: unknown) => void }))
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])

    expect(await screen.findByRole('button', { name: 'Checking…' })).toBeDisabled()
    release({ name: 'Ada', faces: 2, videos: 1, previewToken: 'pt' })
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith('c1', 'pt'))
  })

  it('leaves the merge untouched when the review declines', async () => {
    mocks.flags.mergeOk = false
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Merge' })[0])
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Person to keep after merging' }), 'c2')
    await userEvent.click(screen.getByRole('button', { name: /Review merge/ }))

    await waitFor(() => expect(toast).not.toHaveBeenCalledWith('People merged', 'success'))
    // The picker stays open so the user can retry.
    expect(screen.getByRole('combobox', { name: 'Person to keep after merging' })).toBeInTheDocument()
  })

  it('reports a failed merge', async () => {
    onMerge.mockRejectedValueOnce(new Error('merge refused'))
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Merge' })[0])
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Person to keep after merging' }), 'c2')
    await userEvent.click(screen.getByRole('button', { name: /Review merge/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('merge refused', 'error'))
  })

  it('merges the duplicate instead of renaming when asked from the conflict dialog', async () => {
    const sameNamed: FaceClusterInfo[] = [
      { id: 'c1', name: 'Ada', faceCount: 2, videoIds: ['v1'], repFaceUrl: '/faces/c1.jpg' },
      { id: 'c2', name: 'Ada', faceCount: 1, videoIds: ['v2'], repFaceUrl: '/faces/c2.jpg' },
    ]
    renderSection(sameNamed)
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    const input = screen.getByDisplayValue('Ada')
    await userEvent.clear(input)
    await userEvent.type(input, 'Ada')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Duplicate person name detected')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Review merge' }))

    await waitFor(() => expect(onMerge).toHaveBeenCalledWith('c1', 'c2', 'pt'))
    expect(toast).toHaveBeenCalledWith('People merged', 'success')
  })

  it('closes the merge picker when the rename editor opens', async () => {
    renderSection()
    await userEvent.click(screen.getAllByRole('button', { name: 'Merge' })[0])
    expect(screen.getByRole('combobox', { name: 'Person to keep after merging' })).toBeInTheDocument()

    await userEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0])
    expect(screen.queryByRole('combobox', { name: 'Person to keep after merging' })).not.toBeInTheDocument()
  })
})
