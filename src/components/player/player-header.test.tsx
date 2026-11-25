import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { PlayerHeader } from './player-header'
import type { VideoFile } from '@/lib/types'

// The header pulls in two heavy siblings (the collection picker and the
// profile switcher); both are replaced by markers so this suite is about the
// header's own content and navigation.
vi.mock('../add-to-collection', () => ({
  AddToCollectionButton: () => <button type="button">add-to-collection</button>,
}))
vi.mock('../profile-switcher', () => ({
  ProfileSwitcher: () => <span>profile-switcher</span>,
}))

function video(overrides: Partial<VideoFile> = {}): VideoFile {
  return {
    id: 'v1',
    name: 'sunrise.mp4',
    path: 'C:\\Media\\sunrise.mp4',
    size: 1024 * 1024 * 3.5,
    extension: 'mp4',
    lastModified: Date.UTC(2024, 4, 1),
    tagIds: [],
    meta: {
      rating: 0, country: '', scene: '', person: '',
      title: null, year: null,
      ...overrides.meta,
    },
    watch: null,
    ...overrides,
  } as unknown as VideoFile
}

describe('PlayerHeader', () => {
  it('shows the file name when no title is set', () => {
    render(
      <MemoryRouter>
        <PlayerHeader video={video()} contextName={undefined} collectionId={null} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: 'sunrise.mp4' })).toBeInTheDocument()
  })

  it('prefers the edited title and keeps the file name in the tooltip', () => {
    render(
      <MemoryRouter>
        <PlayerHeader video={video({ meta: { title: 'Sunrise' } as VideoFile['meta'] })} contextName={undefined} collectionId={null} />
      </MemoryRouter>,
    )
    const heading = screen.getByRole('heading', { name: 'Sunrise' })
    expect(heading).toHaveAttribute('title', 'Sunrise (sunrise.mp4)')
  })

  it('renders the file facts', () => {
    render(
      <MemoryRouter>
        <PlayerHeader
          video={video({ meta: {
            width: 1920, height: 1080, resolution: '1080p', orientation: 'landscape',
            durationCategory: '1-5min', year: 2012,
          } as VideoFile['meta'] })}
          contextName={undefined}
          collectionId={null}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('1920x1080')).toBeInTheDocument()
    expect(screen.getByText('1080p')).toBeInTheDocument()
    expect(screen.getByText('Landscape')).toBeInTheDocument()
    expect(screen.getByText('1 - 5 min')).toBeInTheDocument()
    expect(screen.getByText('2012')).toBeInTheDocument()
    expect(screen.getByText('MP4')).toBeInTheDocument()
  })

  it('names the collection or series the playback belongs to', () => {
    const { rerender } = render(
      <MemoryRouter>
        <PlayerHeader video={video()} contextName="Holiday 2024" collectionId="c1" />
      </MemoryRouter>,
    )
    expect(screen.getByText('Holiday 2024')).toBeInTheDocument()

    rerender(
      <MemoryRouter>
        <PlayerHeader video={video()} contextName="Show S01E02" collectionId={null} />
      </MemoryRouter>,
    )
    expect(screen.getByText('Show S01E02')).toBeInTheDocument()
  })

  it('navigates back when there is history', async () => {
    // The header falls back to the library when the tab has no history of its
    // own; a pushed entry is what makes it go back instead.
    window.history.pushState({}, '', '/video/v1')
    render(
      <MemoryRouter initialEntries={['/', '/video/v1']}>
        <Routes>
          <Route path="/" element={<p>library</p>} />
          <Route path="/video/v1" element={<PlayerHeader video={video()} contextName={undefined} collectionId={null} />} />
        </Routes>
      </MemoryRouter>,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByText('library')).toBeInTheDocument()
  })
})
