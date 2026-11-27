import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PlaylistSidebar, PlaylistStrip } from './playlist-sidebar'
import type { VideoFile } from '@/lib/types'

// The thumbnail is a network-backed image; the list logic is what this suite
// covers, so it is replaced with a marker.
vi.mock('../video-card', () => ({ Thumbnail: () => <span data-testid="thumb" /> }))

function video(id: string, name: string): VideoFile {
  return { id, name, meta: {} } as unknown as VideoFile
}

const playlist = [video('v1', 'First.mp4'), video('v2', 'Second.mp4'), video('v3', 'Third.mp4')]

beforeEach(() => { vi.clearAllMocks() })

describe('PlaylistSidebar', () => {
  it('names the playback context and marks the current video', () => {
    render(<PlaylistSidebar playlist={playlist} activeId="v2" contextName="Holiday" collectionId="col1" onSelect={() => {}} />)

    expect(screen.getByText('Collection: Holiday')).toBeInTheDocument()
    expect(screen.getByText('Now playing')).toBeInTheDocument()
    expect(screen.getAllByTestId('thumb')).toHaveLength(3)
  })

  it('labels a series context differently from a collection', () => {
    render(<PlaylistSidebar playlist={playlist} activeId="v1" contextName="Season 1" collectionId={null} onSelect={() => {}} />)

    expect(screen.getByText('Series: Season 1')).toBeInTheDocument()
  })

  it('renders an empty list without inventing a context label', () => {
    render(<PlaylistSidebar playlist={[]} activeId={undefined} contextName={undefined} collectionId={null} onSelect={() => {}} />)

    expect(screen.queryByText(/^Collection:/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('selects the video the user clicked', async () => {
    const onSelect = vi.fn()
    render(<PlaylistSidebar playlist={playlist} activeId="v1" contextName={undefined} collectionId={null} onSelect={onSelect} />)

    await userEvent.click(screen.getByTitle('Third.mp4'))
    expect(onSelect).toHaveBeenCalledWith('v3')
  })

  it('does not claim one video is playing when nothing is active', () => {
    render(<PlaylistSidebar playlist={playlist} activeId={undefined} contextName={undefined} collectionId={null} onSelect={() => {}} />)
    expect(screen.queryByText('Now playing')).not.toBeInTheDocument()
  })
})

describe('PlaylistStrip', () => {
  it('renders nothing for an empty playlist', () => {
    const { container } = render(<PlaylistStrip playlist={[]} activeId={undefined} onSelect={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('marks the active neighbour and reports taps', async () => {
    const onSelect = vi.fn()
    render(<PlaylistStrip playlist={playlist} activeId="v2" onSelect={onSelect} />)

    expect(screen.getByText('Now')).toBeInTheDocument()
    await userEvent.click(screen.getByTitle('First.mp4'))
    expect(onSelect).toHaveBeenCalledWith('v1')
  })
})