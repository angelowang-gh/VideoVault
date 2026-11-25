import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DecodeFailedPanel, RemuxOverlay, ResumeOverlay, UpNextOverlay, folderOf, pickRecommendations } from './overlays'
import type { VideoFile, FaceClusterInfo } from '@/lib/types'

// The overlays pull the card thumbnail in; that is a heavy module with its
// own store, so it is replaced by a marker here.
vi.mock('../video-card', () => ({
  Thumbnail: ({ videoId }: { videoId: string }) => <div data-testid="thumbnail">{videoId}</div>,
}))

function video(id: string, overrides: Partial<VideoFile> = {}): VideoFile {
  return {
    id,
    name: `${id}.mp4`,
    path: `C:\\Media\\${id}.mp4`,
    size: 100,
    extension: 'mp4',
    lastModified: 0,
    tagIds: [],
    meta: { rating: 0, country: '', scene: '', person: '', title: null, year: null },
    watch: null,
    ...overrides,
  } as unknown as VideoFile
}

describe('ResumeOverlay', () => {
  it('offers to resume or to start over', async () => {
    const onResume = vi.fn()
    const onStartOver = vi.fn()
    render(<ResumeOverlay resumeInfo={{ position: 61, duration: 3600 }} onResume={onResume} onStartOver={onStartOver} />)

    expect(screen.getByText('Resume where you left off?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }))
    expect(onResume).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }))
    expect(onStartOver).toHaveBeenCalled()
  })
})

describe('RemuxOverlay', () => {
  it('explains the remux while it runs', () => {
    render(<RemuxOverlay remuxStatus={{ percent: 40, speed: 2 }} />)
    expect(screen.getByText('Preparing a compatible stream…')).toBeInTheDocument()
    expect(screen.getByText(/Remuxing to MP4 \(no re-encoding\) — 40%/)).toBeInTheDocument()
  })

  it('falls back to the plain wording without progress', () => {
    render(<RemuxOverlay remuxStatus={null} />)
    expect(screen.getByText(/Remuxing the container to MP4 without re-encoding/)).toBeInTheDocument()
  })
})

describe('DecodeFailedPanel', () => {
  it('names the codec the browser cannot decode', () => {
    render(<DecodeFailedPanel codec="hevc" transcodeError={null} isLocal onTranscode={() => {}} onRetry={() => {}} onReveal={() => {}} />)
    expect(screen.getByText('This browser can\'t decode this file')).toBeInTheDocument()
    expect(screen.getByText(/HEVC/)).toBeInTheDocument()
  })

  it('shows the server error instead of the generic explanation', () => {
    render(<DecodeFailedPanel transcodeError="the source is damaged" isLocal={false} onTranscode={() => {}} onRetry={() => {}} onReveal={() => {}} />)
    expect(screen.getByText('the source is damaged')).toBeInTheDocument()
  })

  it('offers the folder only to a host client', () => {
    const onReveal = vi.fn()
    const { rerender } = render(
      <DecodeFailedPanel isLocal={false} onTranscode={() => {}} onRetry={() => {}} onReveal={onReveal} />,
    )
    expect(screen.queryByRole('button', { name: /Open folder/ })).not.toBeInTheDocument()

    rerender(<DecodeFailedPanel isLocal onTranscode={() => {}} onRetry={() => {}} onReveal={onReveal} />)
    expect(screen.getByRole('button', { name: /Open folder/ })).toBeInTheDocument()
  })

  it('reports the transcode and the retry', async () => {
    const onTranscode = vi.fn()
    const onRetry = vi.fn()
    render(<DecodeFailedPanel isLocal onTranscode={onTranscode} onRetry={onRetry} onReveal={() => {}} />)

    await userEvent.click(screen.getByRole('button', { name: /Transcode/ }))
    expect(onTranscode).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalled()
  })
})

describe('UpNextOverlay', () => {
  it('counts the next video down', () => {
    render(<UpNextOverlay upNext={video('v2')} countdown={8} isCollection={false} onCancel={() => {}} onPlayNow={() => {}} />)
    expect(screen.getByText('Auto-advancing in 8s to the next episode')).toBeInTheDocument()
    expect(screen.getByText('v2.mp4')).toBeInTheDocument()
  })

  it('drops the episode wording inside a collection', () => {
    render(<UpNextOverlay upNext={video('v2')} countdown={3} isCollection onCancel={() => {}} onPlayNow={() => {}} />)
    expect(screen.getByText('Auto-advancing in 3s')).toBeInTheDocument()
  })
})

describe('folderOf', () => {
  it('returns the parent folder in lower case', () => {
    expect(folderOf(video('v1'))).toBe('c:\\media')
  })
})

describe('pickRecommendations', () => {
  it('ranks shared tags above everything else', () => {
    const current = video('current', { tagIds: ['t1'] })
    const shared = video('shared', { tagIds: ['t1'] })
    const other = video('other')
    const clusters: FaceClusterInfo[] = []

    const result = pickRecommendations(current, [current, shared, other], clusters)
    expect(result[0].id).toBe('shared')
    expect(result.map(entry => entry.id)).not.toContain('current')
  })

  it('never recommends the video that is playing', () => {
    const current = video('current')
    const result = pickRecommendations(current, [current], [])
    expect(result).toEqual([])
  })
})
