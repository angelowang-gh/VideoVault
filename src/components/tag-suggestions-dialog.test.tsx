import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TagSuggestionsDialog } from './tag-suggestions-dialog'
import type { TagSuggestion } from '@/lib/types'

// The dialog previews rule-based suggestions and applies the selected ones;
// both endpoints plus the two refresh hooks are replaced here.
const mocks = vi.hoisted(() => ({
  getTagSuggestions: vi.fn(),
  applyTagSuggestions: vi.fn(),
  refreshTags: vi.fn(),
  refreshVideos: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: {
    getTagSuggestions: (...args: unknown[]) => mocks.getTagSuggestions(...args),
    applyTagSuggestions: (...args: unknown[]) => mocks.applyTagSuggestions(...args),
  },
}))

vi.mock('@/lib/store', () => ({
  useApp: () => ({
    refreshTags: (...args: unknown[]) => mocks.refreshTags(...args),
    refreshVideos: (...args: unknown[]) => mocks.refreshVideos(...args),
  }),
}))

const toast = vi.fn()
vi.mock('./ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

function suggestion(tag: string, count: number): TagSuggestion {
  return { tag, rule: 'resolution', reason: 'from height', count, examples: [`${tag}-example.mp4`] }
}

const onClose = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getTagSuggestions.mockResolvedValue({ videos: 40, suggestions: [suggestion('4K', 6), suggestion('1080p', 9)] })
  mocks.applyTagSuggestions.mockResolvedValue({ applied: [{ tag: '4K', count: 6, created: true }] })
  mocks.refreshTags.mockResolvedValue(undefined)
  mocks.refreshVideos.mockResolvedValue(undefined)
})

describe('TagSuggestionsDialog', () => {
  it('previews the suggestions with every row selected', async () => {
    render(<TagSuggestionsDialog onClose={onClose} />)

    expect(await screen.findByText('4K')).toBeInTheDocument()
    expect(screen.getByText('40 videos with metadata scanned')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply 2' })).toBeEnabled()
  })

  it('applies only the selected tags and reloads the preview', async () => {
    render(<TagSuggestionsDialog onClose={onClose} />)
    await screen.findByText('4K')
    await userEvent.click(screen.getAllByRole('checkbox')[1])
    await userEvent.click(screen.getByRole('button', { name: 'Apply 1' }))

    await waitFor(() => expect(mocks.applyTagSuggestions).toHaveBeenCalledWith(['4K']))
    expect(toast).toHaveBeenCalledWith('Applied 1 tag to 6 videos', 'success')
    expect(mocks.refreshTags).toHaveBeenCalled()
    expect(mocks.refreshVideos).toHaveBeenCalled()
    // The preview is re-read after the write, so a second fetch is expected.
    await waitFor(() => expect(mocks.getTagSuggestions).toHaveBeenCalledTimes(2))
  })

  it('clears the selection with the select-all toggle', async () => {
    render(<TagSuggestionsDialog onClose={onClose} />)
    await screen.findByText('4K')
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))

    expect(screen.getByRole('button', { name: /^Apply$/ })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByRole('button', { name: 'Apply 2' })).toBeEnabled()
  })

  it('reports a rejected apply, e.g. a stale preview', async () => {
    mocks.applyTagSuggestions.mockRejectedValueOnce(new Error('the preview is stale — reopen the dialog'))
    render(<TagSuggestionsDialog onClose={onClose} />)
    await screen.findByText('4K')
    await userEvent.click(screen.getByRole('button', { name: 'Apply 2' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('the preview is stale — reopen the dialog', 'error'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('falls back to an empty list when loading fails', async () => {
    mocks.getTagSuggestions.mockRejectedValueOnce(new Error('offline'))
    render(<TagSuggestionsDialog onClose={onClose} />)

    await waitFor(() => expect(toast).toHaveBeenCalledWith('offline', 'error'))
    expect(await screen.findByText(/Nothing to suggest right now/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Apply$/ })).toBeDisabled()
  })

  it('shows the empty state when nothing matches', async () => {
    mocks.getTagSuggestions.mockResolvedValue({ videos: 0, suggestions: [] })
    render(<TagSuggestionsDialog onClose={onClose} />)

    expect(await screen.findByText(/Nothing to suggest right now/)).toBeInTheDocument()
  })
})