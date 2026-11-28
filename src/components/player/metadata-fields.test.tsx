import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AddTagDropdown, CastField, MetaSelect, PersonSelect, SynopsisField } from './metadata-fields'
import type { FaceClusterInfo, VideoFile } from '@/lib/types'

// PersonSelect can open the name-suggestions dialog, which talks to the
// server; this suite stays on the field behaviour and stubs that dialog out.
vi.mock('../person-name-suggestions', () => ({
  PersonNameSuggestionsDialog: () => <div data-testid="name-suggestions" />,
}))

const video = { id: 'v1', meta: {} } as unknown as VideoFile

function cluster(overrides: Partial<FaceClusterInfo> = {}): FaceClusterInfo {
  return { id: 'c1', name: 'Ada', faceCount: 3, videoIds: ['v1'], repFaceUrl: '/faces/c1.jpg', ...overrides }
}

beforeEach(() => { vi.clearAllMocks() })

describe('MetaSelect', () => {
  it('picks an existing option and reports it', async () => {
    const onChange = vi.fn()
    render(<MetaSelect value="" options={['Movie', 'Series']} placeholder="Category" onChange={onChange} />)

    await userEvent.click(screen.getByRole('button', { name: /Category/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Series' }))
    expect(onChange).toHaveBeenCalledWith('Series')
  })

  it('adds a brand-new option through the owner callback, then selects it', async () => {
    const onChange = vi.fn()
    const onAddOption = vi.fn().mockResolvedValue(undefined)
    render(<MetaSelect value="" options={['Movie']} placeholder="Category" onChange={onChange} onAddOption={onAddOption} />)

    await userEvent.click(screen.getByRole('button', { name: /Category/ }))
    await userEvent.type(screen.getByPlaceholderText('New category'), 'Documentary')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(onAddOption).toHaveBeenCalledWith(['Movie', 'Documentary']))
    expect(onChange).toHaveBeenCalledWith('Documentary')
  })

  it('selects an already-known option without persisting it again', async () => {
    const onChange = vi.fn()
    const onAddOption = vi.fn().mockResolvedValue(undefined)
    render(<MetaSelect value="" options={['Movie']} placeholder="Category" onChange={onChange} onAddOption={onAddOption} />)

    await userEvent.click(screen.getByRole('button', { name: /Category/ }))
    await userEvent.type(screen.getByPlaceholderText('New category'), 'Movie')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(onChange).toHaveBeenCalledWith('Movie')
    expect(onAddOption).not.toHaveBeenCalled()
  })

  it('clears the value from the dropdown', async () => {
    const onChange = vi.fn()
    render(<MetaSelect value="Movie" options={['Movie']} placeholder="Category" onChange={onChange} />)

    await userEvent.click(screen.getByRole('button', { name: /Movie/ }))
    await userEvent.click(screen.getByRole('button', { name: '-- Clear --' }))
    expect(onChange).toHaveBeenCalledWith('')
  })

  it('says there are no options yet and closes on Escape and on the backdrop', async () => {
    const { container } = render(<MetaSelect value="" options={[]} placeholder="Category" onChange={vi.fn()} onAddOption={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /Category/ }))
    expect(screen.getByText('No options yet')).toBeInTheDocument()

    await userEvent.type(screen.getByPlaceholderText('New category'), '{Escape}')
    expect(screen.queryByText('No options yet')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Category/ }))
    await userEvent.click(container.querySelector('.fixed.inset-0') as HTMLElement)
    expect(screen.queryByText('No options yet')).not.toBeInTheDocument()
  })
})

describe('PersonSelect', () => {
  it('shows the detected person and switches to another cluster', async () => {
    const onChange = vi.fn()
    const clusters = [cluster(), cluster({ id: 'c2', name: 'Grace', videoIds: ['other'] })]
    render(<PersonSelect video={video} clusters={clusters} customPersons={[]} onChange={onChange} />)

    expect(screen.getByRole('button', { name: /Ada/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Ada/ }))
    await userEvent.click(screen.getByRole('button', { name: /Grace/ }))
    expect(onChange).toHaveBeenCalledWith('Grace')
  })

  it('adds a new person through the owner callback, then selects them', async () => {
    const onChange = vi.fn()
    const onAddPersons = vi.fn().mockResolvedValue(undefined)
    render(<PersonSelect video={video} clusters={[]} customPersons={['Ada']} onChange={onChange} onAddPersons={onAddPersons} />)

    await userEvent.click(screen.getByRole('button', { name: /Person/ }))
    await userEvent.type(screen.getByPlaceholderText('New person'), 'Grace')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(onAddPersons).toHaveBeenCalledWith(['Ada', 'Grace']))
    expect(onChange).toHaveBeenCalledWith('Grace')
  })

  it('shows the manual name over the detected cluster, with its own avatar', async () => {
    const onChange = vi.fn()
    const manual = { id: 'v1', meta: { person: 'Grace' } } as unknown as VideoFile
    const clusters = [cluster(), cluster({ id: 'c2', name: 'Grace', videoIds: [], repFaceUrl: '/faces/grace.jpg' })]
    render(<PersonSelect video={manual} clusters={clusters} customPersons={['Solo']} onChange={onChange} />)

    expect(screen.getByRole('button', { name: 'Grace' })).toBeInTheDocument()
    // The avatar comes from the cluster matching the manual name, not from the
    // detected one (Ada).
    expect(document.querySelector('button img')?.getAttribute('src')).toBe('/faces/grace.jpg')

    await userEvent.click(screen.getByRole('button', { name: 'Grace' }))
    await userEvent.click(screen.getByRole('button', { name: 'Solo' }))
    expect(onChange).toHaveBeenCalledWith('Solo')
  })

  it('selects known names by typing them without persisting them again', async () => {
    const onChange = vi.fn()
    const onAddPersons = vi.fn().mockResolvedValue(undefined)
    const clusters = [cluster({ id: 'c2', name: 'Grace', videoIds: [] })]
    render(<PersonSelect video={video} clusters={clusters} customPersons={['Solo']} onChange={onChange} onAddPersons={onAddPersons} />)

    await userEvent.click(screen.getByRole('button', { name: /Person/ }))
    await userEvent.type(screen.getByPlaceholderText('New person'), 'Grace')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(onChange).toHaveBeenCalledWith('Grace')

    // A custom name already in the list takes the same shortcut.
    await userEvent.click(screen.getByRole('button', { name: /Person/ }))
    await userEvent.type(screen.getByPlaceholderText('New person'), 'Solo')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(onChange).toHaveBeenCalledWith('Solo')

    expect(onAddPersons).not.toHaveBeenCalled()
  })

  it('shows an empty roster with no avatar when nothing is known', async () => {
    render(<PersonSelect video={video} clusters={[]} customPersons={[]} onChange={vi.fn()} />)

    await userEvent.click(screen.getByRole('button', { name: /Person/ }))
    expect(screen.getByText('No people yet')).toBeInTheDocument()
    expect(document.querySelector('button img')).toBeNull()
  })

  it('opens the name suggestions dialog', async () => {
    render(<PersonSelect video={video} clusters={[cluster()]} customPersons={[]} onChange={vi.fn()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Name suggestions' }))
    expect(screen.getByTestId('name-suggestions')).toBeInTheDocument()
  })
})

describe('AddTagDropdown', () => {
  it('adds a tag from the registry', async () => {
    const onAdd = vi.fn()
    render(<AddTagDropdown availableTags={[{ id: 't1', name: '4K', color: '#fff' }]} onAdd={onAdd} />)

    await userEvent.click(screen.getByRole('button', { name: '+ Add Tag' }))
    await userEvent.click(screen.getByRole('button', { name: /4K/ }))
    expect(onAdd).toHaveBeenCalledWith('t1')
  })
})

describe('CastField', () => {
  it('commits a new name on Enter and refuses duplicates', async () => {
    const onChange = vi.fn()
    const { rerender } = render(<CastField cast={['Ada']} onChange={onChange} />)

    await userEvent.click(screen.getByRole('button', { name: '+ Add cast' }))
    await userEvent.type(screen.getByPlaceholderText('Name'), 'Grace{Enter}')
    expect(onChange).toHaveBeenCalledWith(['Ada', 'Grace'])

    rerender(<CastField cast={['Ada', 'Grace']} onChange={onChange} />)
    await userEvent.click(screen.getByRole('button', { name: '+ Add cast' }))
    await userEvent.type(screen.getByPlaceholderText('Name'), 'Grace{Enter}')
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('removes a name from the chip list', async () => {
    const onChange = vi.fn()
    render(<CastField cast={['Ada', 'Grace']} onChange={onChange} />)

    await userEvent.click(screen.getByRole('button', { name: 'Remove Ada' }))
    expect(onChange).toHaveBeenCalledWith(['Grace'])
  })

  it('cancels the inline input on Escape and ignores an empty name', async () => {
    const onChange = vi.fn()
    render(<CastField cast={[]} onChange={onChange} />)
    expect(screen.getByText('No cast')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '+ Add cast' }))
    await userEvent.keyboard('{Escape}')
    expect(onChange).not.toHaveBeenCalled()
    // Escape leaves the field collapsed, so the empty-state hint comes back.
    expect(screen.getByText('No cast')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '+ Add cast' }))
    await userEvent.type(screen.getByPlaceholderText('Name'), '   {Enter}')
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('SynopsisField', () => {
  it('saves the trimmed text on blur', async () => {
    const onSave = vi.fn()
    render(<SynopsisField synopsis="" onSave={onSave} />)

    await userEvent.click(screen.getByRole('button', { name: '+ Add synopsis' }))
    await userEvent.type(screen.getByPlaceholderText('Synopsis'), '  A short story  ')
    await userEvent.tab()
    expect(onSave).toHaveBeenCalledWith('A short story')
  })

  it('reverts on Escape without saving', async () => {
    const onSave = vi.fn()
    render(<SynopsisField synopsis="Original" onSave={onSave} />)

    await userEvent.click(screen.getByRole('button', { name: /Original/ }))
    await userEvent.clear(screen.getByPlaceholderText('Synopsis'))
    await userEvent.type(screen.getByPlaceholderText('Synopsis'), 'Changed')
    await userEvent.keyboard('{Escape}')

    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Original/ })).toBeInTheDocument()
  })

  it('skips the save when nothing changed and commits with Cmd+Enter', async () => {
    const onSave = vi.fn()
    render(<SynopsisField synopsis="Original" onSave={onSave} />)

    await userEvent.click(screen.getByRole('button', { name: /Original/ }))
    await userEvent.tab()
    expect(onSave).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: /Original/ }))
    await userEvent.type(screen.getByPlaceholderText('Synopsis'), '!')
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}')
    // Cmd+Enter blurs the textarea, which is what commits the draft.
    expect(onSave).toHaveBeenCalledWith('Original!')
    // The field is controlled: the parent owns the value, so the collapsed
    // preview still shows the old prop until it rerenders.
    expect(screen.getByRole('button', { name: /Original/ })).toBeInTheDocument()
  })
})