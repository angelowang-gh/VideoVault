import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DecodeFailedPanel, RecommendationsOverlay, RemuxOverlay, ResumeOverlay, UpNextOverlay, folderOf, pickRecommendations } from './overlays'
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

  it('boosts the same person and the same face cluster above plain similarity', () => {
    const current = video('current', { meta: { rating: 0, country: '', scene: '', person: 'Ada', title: null, year: null } })
    const samePerson = video('person', { meta: { rating: 0, country: '', scene: '', person: 'Ada', title: null, year: null } })
    const plain = video('plain')
    const clusters: FaceClusterInfo[] = [
      { id: 'f1', name: 'Ada', faceCount: 1, videoIds: ['current', 'cluster'], repFaceUrl: '/a.jpg' },
    ]
    const sameCluster = video('cluster')

    const result = pickRecommendations(current, [current, plain, sameCluster, samePerson], clusters)
    // person (+4) outranks the cluster (+2) and both outrank nothing (0).
    expect(result.map(entry => entry.id).slice(0, 3)).toEqual(
      expect.arrayContaining(['person', 'cluster']),
    )
    expect(result[0].id).toBe('person')
    expect(result.indexOf(result.find(entry => entry.id === 'plain')!)).toBeGreaterThan(
      result.indexOf(result.find(entry => entry.id === 'cluster')!),
    )
  })

  it('adds the same folder, country and scene as weak signals', () => {
    const current = video('current', {
      path: 'C:\\Media\\Trips\\current.mp4',
      meta: { rating: 0, country: 'Japan', scene: 'Beach', person: '', title: null, year: null },
    })
    const everywhere = video('everywhere', {
      path: 'C:\\Media\\Trips\\everywhere.mp4',
      meta: { rating: 0, country: 'Japan', scene: 'Beach', person: '', title: null, year: null },
    })
    const nothing = video('nothing', { path: 'D:\\Other\\nothing.mp4' })

    const result = pickRecommendations(current, [current, nothing, everywhere], [])
    expect(result.map(entry => entry.id)).toEqual(['everywhere', 'nothing'])
  })

  it('prefers an unwatched video over a watched one with the same score', () => {
    const current = video('current')
    const watched = video('watched', { watch: { position: 100, duration: 100, watched: true, lastPlayedAt: 0 } })
    const unwatched = video('unwatched')

    const result = pickRecommendations(current, [current, watched, unwatched], [])
    expect(result[0].id).toBe('unwatched')
    expect(result[1].id).toBe('watched')
  })

  it('caps the list at fifteen picks', () => {
    const current = video('current')
    const candidates = Array.from({ length: 20 }, (_, index) => video(`v${index}`))
    const result = pickRecommendations(current, [current, ...candidates], [])
    expect(result).toHaveLength(15)
  })
})

describe('RemuxOverlay progress wording', () => {
  it('shows a speed even at zero percent', () => {
    render(<RemuxOverlay remuxStatus={{ percent: 0, speed: 1.5 }} />)
    expect(screen.getByText(/Remuxing to MP4 \(no re-encoding\) — 0% · 1\.5x speed/)).toBeInTheDocument()
  })

  it('omits the speed suffix when the server reports none', () => {
    render(<RemuxOverlay remuxStatus={{ percent: 80, speed: null }} />)
    expect(screen.getByText(/— 80%$/)).toBeInTheDocument()
    expect(screen.queryByText(/x speed/)).not.toBeInTheDocument()
  })
})

describe('ResumeOverlay wording', () => {
  it('omits the total when the duration is unknown', () => {
    render(<ResumeOverlay resumeInfo={{ position: 90, duration: 0 }} onResume={() => {}} onStartOver={() => {}} />)
    expect(screen.getByText(/You stopped at 1:30\./)).toBeInTheDocument()
    expect(screen.queryByText(/total/)).not.toBeInTheDocument()
  })
})

describe('DecodeFailedPanel fallback copy', () => {
  it('explains the container without naming a codec', () => {
    render(<DecodeFailedPanel isLocal onTranscode={() => {}} onRetry={() => {}} onReveal={() => {}} />)
    expect(screen.getByText(/The container or codec \(e\.g\. HEVC, AVI, WMV\) isn't supported here/)).toBeInTheDocument()
  })
})

describe('UpNextOverlay actions', () => {
  it('reports play-now and cancel', async () => {
    const onCancel = vi.fn()
    const onPlayNow = vi.fn()
    render(<UpNextOverlay upNext={video('v2')} countdown={5} isCollection onCancel={onCancel} onPlayNow={onPlayNow} />)

    await userEvent.click(screen.getByRole('button', { name: /Play now/ }))
    expect(onPlayNow).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel, show picks' }))
    expect(onCancel).toHaveBeenCalled()
  })
})

describe('RecommendationsOverlay', () => {
  it('lists the picks, plays one on click and re-rolls on Shuffle', async () => {
    const onPlay = vi.fn()
    const onClose = vi.fn()
    const onShuffle = vi.fn()
    render(
      <RecommendationsOverlay
        videos={[video('v1'), video('v2')]}
        onClose={onClose}
        onShuffle={onShuffle}
        onPlay={onPlay}
      />,
    )

    expect(screen.getByRole('heading', { name: /Finished · recommended/ })).toBeInTheDocument()
    expect(screen.getAllByTestId('thumbnail').length).toBe(2)

    await userEvent.click(screen.getByText('v1.mp4'))
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ id: 'v1' }))

    await userEvent.click(screen.getByTitle('Re-roll the recommendations'))
    expect(onShuffle).toHaveBeenCalled()

    // The close button is the icon-only one in the header.
    await userEvent.click(screen.getAllByRole('button')[0])
    expect(onClose).toHaveBeenCalled()
  })
})
