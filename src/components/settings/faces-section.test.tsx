import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FaceManagementSection } from './faces-section'
import type { FaceClusterInfo } from '@/lib/types'

// The section owns rename / delete / merge affordances; the engine panel and
// the reviewed-merge wrapper are replaced so the suite stays on this list.
const mocks = vi.hoisted(() => ({
  getFaceClusterDeleteImpact: vi.fn(),
  flags: { local: true },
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
    mergeFaceClusters: async (source: string, target: string) => { await commit(source, target, 'pt'); return true },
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
})