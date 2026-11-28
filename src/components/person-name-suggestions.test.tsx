import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { VideoFile } from '@/lib/types'
import { PersonNameSuggestionsDialog } from './person-name-suggestions'

// The dialog that proposes a person name from text clues only. Its contract is
// narrow and important: nothing is guessed from dialogue, nothing is saved
// without an explicit confirm, and a stale library scope must refuse to write.

const mocks = vi.hoisted(() => ({
  getPersonNameSuggestions: vi.fn(),
  confirmPersonName: vi.fn(),
  state: {} as Record<string, unknown>,
  scanPaths: ['D:\\Media'],
}))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: { ...actual.api, getPersonNameSuggestions: mocks.getPersonNameSuggestions } }
})
vi.mock('@/lib/store', () => ({ useApp: () => mocks.state }))

function video(over: Partial<VideoFile> = {}): VideoFile {
  return {
    id: 'v1', name: 'Sunrise.mp4', path: 'D:\\Media\\Sunrise.mp4', folder: 'D:\\Media', extension: 'mp4',
    size: 1, lastModified: 0, tagIds: [], meta: { person: '' }, watch: { position: 0, watched: false },
    ...over,
  } as unknown as VideoFile
}

const suggestions = {
  scannedSources: 3,
  warnings: ['The SRT file is older than the video — names may be from a different cut.'],
  candidates: [
    {
      name: 'Alice Smith',
      evidence: [
        { kind: 'filename' as const, source: 'Sunrise.mp4', excerpt: 'Alice Smith' },
        { kind: 'subtitle' as const, source: 'Sunrise.srt', excerpt: 'Cast: Alice Smith' },
      ],
    },
    {
      name: 'Bob Jones',
      evidence: [{ kind: 'providedText' as const, source: 'credits', excerpt: 'Cast: Bob Jones' }],
    },
  ],
}

function seed(over: Record<string, unknown> = {}) {
  Object.assign(mocks.state, {
    videos: [video()],
    scanPaths: mocks.scanPaths,
    faceClusters: [],
    confirmPersonName: mocks.confirmPersonName,
    ...over,
  })
  return mocks.state as Record<string, any>
}

// The radio's accessible name is the whole evidence block, so pick by the
// candidate text the label starts with instead of an exact name match.
async function pickCandidate(name: string) {
  const radios = screen.getAllByRole('radio') as HTMLInputElement[]
  const match = radios.find(radio => radio.closest('label')?.textContent?.startsWith(name))
  if (!match) throw new Error(`no candidate radio for ${name}`)
  await userEvent.click(match)
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.state)) delete mocks.state[key]
  mocks.scanPaths = ['D:\\Media']
  seed()
  mocks.getPersonNameSuggestions.mockResolvedValue(suggestions)
  mocks.confirmPersonName.mockResolvedValue({ person: 'Alice Smith' })
})

describe('PersonNameSuggestionsDialog', () => {
  it('reads the clues on open and explains the read-only scope', async () => {
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)

    expect(screen.getByText('Reading text clues…')).toBeInTheDocument()
    await waitFor(() => expect(mocks.getPersonNameSuggestions).toHaveBeenCalledWith('v1', ''))
    expect(await screen.findByText(/Read 3 source\(s\) · 2 candidate\(s\)/)).toBeInTheDocument()
    expect(screen.getByText(/No face recognition/)).toBeInTheDocument()
  })

  it('shows every candidate with its evidence source translated to a label', async () => {
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)

    expect(await screen.findByText(/2 candidate\(s\)/)).toBeInTheDocument()
    expect(screen.getAllByText('Alice Smith').length).toBeGreaterThan(0)
    expect(screen.getByText(/filename · Sunrise\.mp4/)).toBeInTheDocument()
    expect(screen.getByText(/subtitle · Sunrise\.srt/)).toBeInTheDocument()
    expect(screen.getByText(/provided text · credits/)).toBeInTheDocument()
    expect(screen.getByText(suggestions.warnings[0])).toBeInTheDocument()
  })

  it('says there are no explicit clues instead of inventing one', async () => {
    mocks.getPersonNameSuggestions.mockResolvedValue({ scannedSources: 1, warnings: [], candidates: [] })
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)

    expect(await screen.findByText(/No explicit name clues\./)).toBeInTheDocument()
    expect(screen.queryByText('Reading text clues…')).not.toBeInTheDocument()
    // Nothing to pick, and no candidate means Confirm stays blocked.
    expect(screen.getByRole('button', { name: 'Confirm & save' })).toBeDisabled()
  })

  it('reports a failed read and keeps the retry path open', async () => {
    mocks.getPersonNameSuggestions.mockRejectedValueOnce(new Error('sidecar unreadable'))
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)

    expect(await screen.findByText(/Could not load candidates: sidecar unreadable\. Re-extract to retry\./)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Re-extract candidates' })).toBeEnabled()

    mocks.getPersonNameSuggestions.mockResolvedValue(suggestions)
    await userEvent.click(screen.getByRole('button', { name: 'Re-extract candidates' }))
    expect(await screen.findByText(/Read 3 source\(s\)/)).toBeInTheDocument()
  })

  it('refuses to save while the supplied text is ahead of the read', async () => {
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)
    await screen.findByText(/Read 3 source\(s\)/)
    await pickCandidate('Alice Smith')

    await userEvent.type(screen.getByPlaceholderText(/Cast: Alice Smith/), '主演: 张三')
    expect(screen.getByText('Text changed — re-extract the candidates.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm & save' })).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: 'Re-extract candidates' }))
    await waitFor(() => expect(mocks.getPersonNameSuggestions).toHaveBeenLastCalledWith('v1', '主演: 张三'))
    // The re-read clear the picked candidate, so the confirm stays blocked
    // until the user picks again.
    expect(screen.getByRole('button', { name: 'Confirm & save' })).toBeDisabled()
  })

  it('saves the video label with the value it was opened against', async () => {
    const state = seed({ videos: [video({ meta: { person: 'Alice', rating: 0, country: '', scene: '' } })] })
    state.confirmPersonName = mocks.confirmPersonName
    mocks.confirmPersonName.mockResolvedValue({ person: 'Bob Jones' })
    render(<PersonNameSuggestionsDialog video={video({ meta: { person: 'Alice', rating: 0, country: '', scene: '' } })} onClose={() => {}} />)

    await screen.findByText(/Read 3 source\(s\)/)
    await pickCandidate('Bob Jones')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm & save' }))

    await waitFor(() => expect(state.confirmPersonName).toHaveBeenCalledWith('v1', { name: 'Bob Jones', expectedPerson: 'Alice' }))
    expect(await screen.findByText('Saved the video\'s person label as "Bob Jones".')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm & save' })).not.toBeInTheDocument()
  })

  it('reports the album rename it actually performed', async () => {
    const state = seed({
      videos: [video()],
      faceClusters: [{ id: 'c1', name: 'Unknown 1', faceCount: 4, videoIds: ['v1'], repFaceUrl: '' }],
    })
    state.confirmPersonName = mocks.confirmPersonName
    mocks.confirmPersonName.mockResolvedValue({ person: 'Alice Smith', cluster: { id: 'c1', name: 'Alice Smith' } })
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)

    await screen.findByText(/Read 3 source\(s\)/)
    await userEvent.selectOptions(screen.getByLabelText(/Also rename a people album/), 'c1')
    expect(screen.getByText(/Album "Unknown 1" is also renamed/)).toBeInTheDocument()

    await pickCandidate('Alice Smith')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm & save' }))

    await waitFor(() => expect(state.confirmPersonName).toHaveBeenCalledWith('v1', {
      name: 'Alice Smith', expectedPerson: '', clusterId: 'c1', expectedClusterName: 'Unknown 1',
    }))
    expect(await screen.findByText('Saved "Alice Smith" and renamed the album you selected.')).toBeInTheDocument()
  })

  it('explains a save failure without pretending the name landed', async () => {
    const state = seed()
    state.confirmPersonName = vi.fn().mockRejectedValue(new Error('album changed meanwhile'))
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)

    await screen.findByText(/Read 3 source\(s\)/)
    await pickCandidate('Alice Smith')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm & save' }))

    expect(await screen.findByText(/Save failed: album changed meanwhile\. If the library changed, close and reopen this dialog\./)).toBeInTheDocument()
    // Still open, so a retry after reopening is one click away.
    expect(screen.getByRole('button', { name: 'Confirm & save' })).toBeEnabled()
  })

  it('refuses to write once the library scope moved under it', async () => {
    const { rerender } = render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)
    await screen.findByText(/Read 3 source\(s\)/)

    // A rescan swapped the folder list this dialog was opened against.
    mocks.scanPaths = ['D:\\Media', 'E:\\New']
    seed({ scanPaths: mocks.scanPaths, videos: [video()] })
    rerender(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)

    expect(await screen.findByText('The library scope changed. Close this dialog and reopen it from the video.')).toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })

  it('writes plain text where a quoted apostrophe used to leak', async () => {
    render(<PersonNameSuggestionsDialog video={video()} onClose={() => {}} />)
    await screen.findByText(/Read 3 source\(s\)/)
    await pickCandidate('Alice Smith')

    // The sentence mixes literal text with expressions, so read the whole
    // paragraph instead of relying on a text-node match.
    const paragraph = screen.getByText(/After confirming, this video/).closest('p') as HTMLElement
    // JSX text does not process backslash escapes: collapsing `\'` into `'`
    // needs an entity, otherwise the dialog prints a literal backslash.
    expect(paragraph.textContent).not.toContain('\\')
    expect(paragraph.textContent).toContain("this video's person label becomes \"Alice Smith\"")
  })
})