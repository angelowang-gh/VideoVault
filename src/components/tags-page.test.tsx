import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Tag } from '@/lib/types'
import { TagsPage } from './tags-page'

const mocks = vi.hoisted(() => {
  const addTag = vi.fn()
  const updateTag = vi.fn()
  const deleteTag = vi.fn()
  return {
    state: {
      tags: [] as Tag[],
      tagCounts: {} as Record<string, number>,
      addTag,
      updateTag,
      deleteTag,
    },
    addTag,
    updateTag,
    deleteTag,
    getTagImpact: vi.fn(),
    confirm: vi.fn(),
    toast: vi.fn(),
    canManage: vi.fn(() => true),
  }
})

vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))
vi.mock('@/lib/api', () => ({ api: { getTagImpact: mocks.getTagImpact }, canManage: mocks.canManage }))
vi.mock('./ui/toast', () => ({ toast: mocks.toast }))
vi.mock('./ui/confirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm, dialog: null }) }))
vi.mock('@/lib/use-touch', () => ({ useIsTouchDevice: () => false }))
vi.mock('./tag-suggestions-dialog', () => ({
  TagSuggestionsDialog: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="Tag suggestions"><button onClick={onClose}>close suggestions</button></div>
  ),
}))

function tag(id: string, name: string, color = 'blue'): Tag {
  return { id, name, color } as Tag
}

function pill(name: string) {
  return screen.getByRole('button', { name: `Filter videos by tag ${name}` })
}

describe('TagsPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.canManage.mockReturnValue(true)
    mocks.state.tags = []
    mocks.state.tagCounts = {}
    mocks.confirm.mockResolvedValue(true)
    mocks.addTag.mockResolvedValue(undefined)
    mocks.updateTag.mockResolvedValue(undefined)
    mocks.deleteTag.mockResolvedValue(undefined)
    mocks.getTagImpact.mockResolvedValue({ affectedVideos: 0, previewToken: 'tok' })
  })

  it('explains an empty tag list', async () => {
    render(<TagsPage onSelectTag={vi.fn()} />)
    expect(await screen.findByText('No tags yet')).toBeInTheDocument()
    expect(screen.getByText(/Create tags with the New Tag button/)).toBeInTheDocument()
  })

  it('groups tags by initial letter with non-letters last', async () => {
    mocks.state.tags = [tag('t1', 'Road trip', 'green'), tag('t2', 'retro'), tag('t3', 'Anime', 'pink'), tag('t4', '1080p', 'teal')]
    mocks.state.tagCounts = { t1: 3, t2: 0, t3: 5, t4: 2 }
    const { container } = render(<TagsPage onSelectTag={vi.fn()} />)

    expect(await screen.findByText('4')).toBeInTheDocument()
    const sections = Array.from(container.querySelectorAll('section'))
    // Letter headings in order, '#' (Other) pushed to the end.
    const letters = sections.map(section => section.querySelector('span.text-primary')?.textContent)
    expect(letters).toEqual(['A', 'R', '#'])
    expect(sections[2].querySelector('span.text-sm.font-semibold')?.textContent).toBe('Other')
    expect(sections[1].querySelector('button')?.textContent).toMatch(/2 tags·3 videos/)
    // Within a group the tags sort by name, and a tag on nothing is dimmed.
    expect(pill('Road trip').textContent).toContain('3')
    expect(within(pill('retro')).getByText('0').parentElement).toHaveClass('opacity-50')
  })

  it('collapses and expands a letter group', async () => {
    mocks.state.tags = [tag('t3', 'Anime', 'pink')]
    render(<TagsPage onSelectTag={vi.fn()} />)

    const header = await screen.findByRole('button', { name: /A1 tag/ })
    await userEvent.click(header)
    expect(screen.queryByText('Anime')).not.toBeInTheDocument()
    await userEvent.click(header)
    expect(screen.getByText('Anime')).toBeInTheDocument()
  })

  it('opens the filtered grid from the pill by mouse and by keyboard', async () => {
    mocks.state.tags = [tag('t3', 'Anime', 'pink')]
    const onSelectTag = vi.fn()
    render(<TagsPage onSelectTag={onSelectTag} />)

    await userEvent.click(pill('Anime'))
    expect(onSelectTag).toHaveBeenCalledWith('t3')

    await userEvent.keyboard('{Enter}')
    expect(onSelectTag).toHaveBeenCalledTimes(2)
    // Space filters too, and must not scroll the page.
    await userEvent.keyboard(' ')
    expect(onSelectTag).toHaveBeenCalledTimes(3)
  })

  it('creates a tag with the picked colour and resets the draft', async () => {
    render(<TagsPage onSelectTag={vi.fn()} />)

    await userEvent.click(await screen.findByRole('button', { name: /New Tag/ }))
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()

    await userEvent.type(screen.getByPlaceholderText('Tag name'), '  Concert  ')
    await userEvent.click(screen.getByRole('button', { name: 'green' }))
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(mocks.addTag).toHaveBeenCalledWith('Concert', 'green'))
    expect(mocks.toast).toHaveBeenCalledWith('Tag created', 'success')
    expect(screen.queryByPlaceholderText('Tag name')).not.toBeInTheDocument()
  })

  it('renames and recolours a tag in place', async () => {
    mocks.state.tags = [tag('t1', 'Road trip', 'green')]
    render(<TagsPage onSelectTag={vi.fn()} />)

    await userEvent.click(await screen.findByTitle('Edit tag'))
    const input = screen.getByDisplayValue('Road trip')
    await userEvent.clear(input)
    await userEvent.type(input, 'Summer trip')
    await userEvent.click(within(input.parentElement!).getByRole('button', { name: 'purple' }))
    await userEvent.click(within(input.parentElement!).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.updateTag).toHaveBeenCalledWith('t1', 'Summer trip', 'purple'))
    expect(mocks.toast).toHaveBeenCalledWith('Tag updated', 'success')
  })

  it('names the library-wide impact before deleting', async () => {
    mocks.state.tags = [tag('t1', 'Road trip', 'green')]
    // The loaded census says 1; the server knows 17 videos carry this tag.
    mocks.state.tagCounts = { t1: 1 }
    mocks.getTagImpact.mockResolvedValue({ affectedVideos: 17, previewToken: 'tok-17' })
    render(<TagsPage onSelectTag={vi.fn()} />)

    await userEvent.click(await screen.findByTitle('Delete tag'))

    await waitFor(() => expect(mocks.deleteTag).toHaveBeenCalledWith('t1', 'tok-17'))
    expect(mocks.confirm.mock.calls[0][0]).toContain('It is on 17 videos in the library')
    expect(mocks.toast).toHaveBeenCalledWith('Tag "Road trip" removed from 17 videos', 'info')
  })

  it('uses the singular wording for a single video and skips an unconfirmed delete', async () => {
    mocks.state.tags = [tag('t1', 'Road trip', 'green')]
    mocks.getTagImpact.mockResolvedValue({ affectedVideos: 1, previewToken: 'tok-1' })
    mocks.confirm.mockResolvedValueOnce(false)
    render(<TagsPage onSelectTag={vi.fn()} />)

    await userEvent.click(await screen.findByTitle('Delete tag'))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled())
    expect(mocks.confirm.mock.calls[0][0]).toContain('It is on 1 video in the library')
    expect(mocks.deleteTag).not.toHaveBeenCalled()
  })

  it('reports a delete that the server refused', async () => {
    mocks.state.tags = [tag('t1', 'Road trip', 'green')]
    mocks.getTagImpact.mockRejectedValueOnce(new Error('tag is in use by a smart list'))
    render(<TagsPage onSelectTag={vi.fn()} />)

    await userEvent.click(await screen.findByTitle('Delete tag'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Delete failed: tag is in use by a smart list', 'error'))
    expect(mocks.deleteTag).not.toHaveBeenCalled()
  })

  it('hides manager-only actions from a read-only client', async () => {
    mocks.canManage.mockReturnValue(false)
    mocks.state.tags = [tag('t1', 'Road trip', 'green')]
    render(<TagsPage onSelectTag={vi.fn()} />)

    await screen.findByText('Road trip')
    expect(screen.queryByRole('button', { name: /Suggest/ })).not.toBeInTheDocument()
    expect(screen.queryByTitle('Delete tag')).not.toBeInTheDocument()
    // Only the cascading delete and the suggestion job are manager-gated here.
    expect(screen.getByTitle('Edit tag')).toBeInTheDocument()
  })

  it('opens the suggestion dialog only for managers', async () => {
    mocks.state.tags = [tag('t1', 'Road trip', 'green')]
    render(<TagsPage onSelectTag={vi.fn()} />)

    await userEvent.click(await screen.findByRole('button', { name: /Suggest/ }))
    expect(await screen.findByRole('dialog', { name: 'Tag suggestions' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'close suggestions' }))
    expect(screen.queryByRole('dialog', { name: 'Tag suggestions' })).not.toBeInTheDocument()
  })
})
