import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AudioMenu, ChapterMenu, QualityMenu, RatioMenu, SpeedMenu, SubtitleMenu } from './controls'
import type { AudioTrackInfo, SubtitleTrack } from '@/lib/types'

beforeEach(() => { vi.clearAllMocks() })

function track(id: string, label: string, language: string | null = 'en'): SubtitleTrack {
  return { id, label, language, source: 'sidecar', format: 'srt', default: false }
}

const audioTracks: AudioTrackInfo[] = [
  { index: 0, label: 'English 5.1', language: 'en', codec: 'aac', channels: 6, default: true },
  { index: 1, label: 'Chinese 2.0', language: 'zh', codec: 'aac', channels: 2, default: false },
]

describe('RatioMenu', () => {
  it('lists both groups and reports an aspect-ratio pick', async () => {
    const onAspectRatio = vi.fn()
    render(<RatioMenu fitMode="contain" aspectRatio="16:9" onFitMode={() => {}} onAspectRatio={onAspectRatio} />)

    await userEvent.click(screen.getByTitle('Aspect ratio / fit mode'))
    expect(screen.getByText('Aspect ratio')).toBeInTheDocument()
    expect(screen.getByText('Fit mode')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '4:3' }))
    expect(onAspectRatio).toHaveBeenCalledWith('4:3')
  })

  it('reports a fit-mode pick', async () => {
    const onFitMode = vi.fn()
    render(<RatioMenu fitMode="contain" aspectRatio="auto" onFitMode={onFitMode} onAspectRatio={() => {}} />)

    await userEvent.click(screen.getByTitle('Aspect ratio / fit mode'))
    await userEvent.click(screen.getByRole('button', { name: 'Stretch' }))
    expect(onFitMode).toHaveBeenCalledWith('fill')
  })

  it('closes on the backdrop click', async () => {
    const { container } = render(<RatioMenu fitMode="contain" aspectRatio="auto" onFitMode={() => {}} onAspectRatio={() => {}} />)
    await userEvent.click(screen.getByTitle('Aspect ratio / fit mode'))
    expect(screen.getByText('Aspect ratio')).toBeInTheDocument()

    const backdrop = container.querySelector('div[aria-hidden="true"].fixed')
    expect(backdrop).not.toBeNull()
    await userEvent.click(backdrop as Element)
    expect(screen.queryByText('Aspect ratio')).not.toBeInTheDocument()
  })
})

describe('SpeedMenu', () => {
  // The trigger is named for the setting it opens and carries the current
  // value: "1x" on its own told a screen reader nothing about what it was.
  it('shows the current rate and reports a new one', async () => {
    const onRate = vi.fn()
    render(<SpeedMenu rate={1} onRate={onRate} />)

    await userEvent.click(screen.getByRole('button', { name: 'Playback speed, 1x' }))
    await userEvent.click(screen.getByRole('button', { name: '1.5x' }))
    expect(onRate).toHaveBeenCalledWith(1.5)
  })

  it('labels the normal speed explicitly', async () => {
    render(<SpeedMenu rate={0.5} onRate={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Playback speed, 0.5x' }))
    expect(screen.getByRole('button', { name: '1x (normal)' })).toBeInTheDocument()
  })
})

describe('QualityMenu', () => {
  it('shows only the source option until the ladder is parsed', async () => {
    render(<QualityMenu value="source" onPick={() => {}} />)
    await userEvent.click(screen.getByTitle(/Playback quality/))

    expect(screen.getByRole('button', { name: 'Source (original)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Auto.*adaptive/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /1080p/ })).not.toBeInTheDocument()
  })

  it('lists the tiers the server actually encodes and reports a pick', async () => {
    const onPick = vi.fn()
    render(<QualityMenu value={720} onPick={onPick} tiers={[480, 720, 1080]} />)

    await userEvent.click(screen.getByTitle(/Playback quality/))
    await userEvent.click(screen.getByRole('button', { name: /1080p/ }))
    expect(onPick).toHaveBeenCalledWith(1080)
  })

  it('shows what adaptive currently means while auto is active', async () => {
    render(<QualityMenu value="auto" activeTier={720} onPick={() => {}} tiers={[720]} />)
    expect(screen.getByRole('button', { name: 'Playback quality, auto · 720p' })).toBeInTheDocument()
  })

  it('flags a software transcode without claiming it for the source stream', async () => {
    const { rerender } = render(<QualityMenu value={720} software onPick={() => {}} />)
    expect(screen.getByText('CPU')).toBeInTheDocument()

    rerender(<QualityMenu value="source" software onPick={() => {}} />)
    expect(screen.queryByText('CPU')).not.toBeInTheDocument()
  })
})

describe('ChapterMenu', () => {
  it('renders nothing without chapters', () => {
    const { container } = render(<ChapterMenu times={[]} onSeek={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('formats and seeks to a chapter', async () => {
    const onSeek = vi.fn()
    render(<ChapterMenu times={[0, 65, 3725]} onSeek={onSeek} />)

    await userEvent.click(screen.getByRole('button', { name: 'Chapters, 3' }))
    expect(screen.getByText('Scene chapters (3)')).toBeInTheDocument()
    expect(screen.getByText('1:05')).toBeInTheDocument()
    expect(screen.getByText('1:02:05')).toBeInTheDocument()

    await userEvent.click(screen.getByText('1:05').closest('button') as Element)
    expect(onSeek).toHaveBeenCalledWith(65)
  })
})

describe('SubtitleMenu', () => {
  it('renders nothing when there is no track and no action', () => {
    const { container } = render(
      <SubtitleMenu
        tracks={[]} value={null} onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('stays reachable for an upload even without tracks', async () => {
    const onUpload = vi.fn()
    render(
      <SubtitleMenu
        tracks={[]} value={null} onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
        canUpload onUpload={onUpload}
      />,
    )

    await userEvent.click(screen.getByTitle('Subtitles'))
    expect(screen.getByText('No subtitles yet')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Upload subtitle file/ }))
    expect(onUpload).toHaveBeenCalled()
  })

  it('picks a track, marks the default language and remembers it', async () => {
    const onPick = vi.fn()
    const onRememberLanguage = vi.fn()
    render(
      <SubtitleMenu
        tracks={[track('s1', 'English'), track('s2', 'Chinese', 'zh')]}
        value="s2" onPick={onPick} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage="en" onRememberLanguage={onRememberLanguage}
      />,
    )

    await userEvent.click(screen.getByTitle('Subtitles'))
    expect(screen.getByText(/English · default/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /English · default/ }))
    expect(onPick).toHaveBeenCalledWith('s1')

    await userEvent.click(screen.getByTitle('Subtitles'))
    await userEvent.click(screen.getByRole('button', { name: /Remember language as default/ }))
    expect(onRememberLanguage).toHaveBeenCalledWith('zh')
  })

  it('offers no remember action when every track lacks a language', async () => {
    render(
      <SubtitleMenu
        tracks={[track('s1', 'Signs', null)]} value="s1" onPick={() => {}} offset={0}
        onNudgeOffset={() => {}} onResetOffset={() => {}} setSize="md" onSetSize={() => {}}
        backgroundOn={false} onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
      />,
    )

    await userEvent.click(screen.getByTitle('Subtitles'))
    // Nothing to remember: the action is not offered rather than shown disabled.
    expect(screen.queryByRole('button', { name: /Remember language as default/ })).not.toBeInTheDocument()
  })

  it('reports offset, size and background changes', async () => {
    const onNudgeOffset = vi.fn()
    const onResetOffset = vi.fn()
    const onSetSize = vi.fn()
    const onToggleBackground = vi.fn()
    render(
      <SubtitleMenu
        tracks={[track('s1', 'English')]} value="s1" onPick={() => {}} offset={0.5}
        onNudgeOffset={onNudgeOffset} onResetOffset={onResetOffset} setSize="md" onSetSize={onSetSize}
        backgroundOn={false} onToggleBackground={onToggleBackground} defaultLanguage={null} onRememberLanguage={() => {}}
      />,
    )

    await userEvent.click(screen.getByTitle('Subtitles'))
    expect(screen.getByRole('button', { name: '+0.5s' })).toBeInTheDocument()
    await userEvent.click(screen.getByTitle('Subtitles 0.5s earlier'))
    expect(onNudgeOffset).toHaveBeenCalledWith(-0.5)
    await userEvent.click(screen.getByTitle('Subtitles 0.5s later'))
    expect(onNudgeOffset).toHaveBeenLastCalledWith(0.5)
    await userEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(onResetOffset).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'L' }))
    expect(onSetSize).toHaveBeenCalledWith('lg')
    // Two "Off" buttons: the subtitle track and the background toggle.
    const offButtons = screen.getAllByRole('button', { name: 'Off' })
    await userEvent.click(offButtons[offButtons.length - 1])
    expect(onToggleBackground).toHaveBeenCalled()
  })

  it('surfaces a failed online search and an empty result set', async () => {
    const onSearch = vi.fn()
    const { rerender } = render(
      <SubtitleMenu
        tracks={[]} value={null} onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
        online={{
          languages: [{ code: 'en', label: 'English' }], language: 'en', onLanguage: () => {},
          searching: false, results: null, error: 'OpenSubtitles is not configured',
          downloadingFileId: null, canDownload: true, onSearch, onDownload: () => {},
        }}
      />,
    )

    await userEvent.click(screen.getByTitle('Subtitles'))
    expect(screen.getByText('OpenSubtitles is not configured')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Search OpenSubtitles/ }))
    expect(onSearch).toHaveBeenCalled()

    rerender(
      <SubtitleMenu
        tracks={[]} value={null} onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
        online={{
          languages: [{ code: 'en', label: 'English' }], language: 'en', onLanguage: () => {},
          searching: false, results: [], error: null,
          downloadingFileId: null, canDownload: true, onSearch, onDownload: () => {},
        }}
      />,
    )
    expect(screen.getByText('No matches for this title.')).toBeInTheDocument()
  })

  it('downloads a candidate and blocks it for a viewer', async () => {
    const onDownload = vi.fn()
    const candidate = { fileId: 7, language: 'en', release: 'Sunrise.2020.1080p', downloads: 120, hearingImpaired: false }
    const { rerender } = render(
      <SubtitleMenu
        tracks={[]} value={null} onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
        online={{
          languages: [{ code: 'en', label: 'English' }], language: 'en', onLanguage: () => {},
          searching: false, results: [candidate], error: null,
          downloadingFileId: null, canDownload: true, onSearch: () => {}, onDownload,
        }}
      />,
    )

    await userEvent.click(screen.getByTitle('Subtitles'))
    expect(screen.getByText('120 downloads', { exact: false })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Sunrise\.2020\.1080p/ }))
    expect(onDownload).toHaveBeenCalledWith(candidate)

    rerender(
      <SubtitleMenu
        tracks={[]} value={null} onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
        online={{
          languages: [{ code: 'en', label: 'English' }], language: 'en', onLanguage: () => {},
          searching: false, results: [candidate], error: null,
          downloadingFileId: null, canDownload: false, onSearch: () => {}, onDownload,
        }}
      />,
    )
    expect(screen.getByText('Sign in as manager to download.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sunrise\.2020\.1080p/ })).toBeDisabled()
  })

  it('shows a spinner while searching', async () => {
    render(
      <SubtitleMenu
        tracks={[]} value={null} onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
        online={{
          languages: [{ code: 'en', label: 'English' }], language: 'en', onLanguage: () => {},
          searching: true, results: null, error: null,
          downloadingFileId: null, canDownload: true, onSearch: () => {}, onDownload: () => {},
        }}
      />,
    )
    await userEvent.click(screen.getByTitle('Subtitles'))
    expect(screen.getByRole('button', { name: /Searching/ })).toBeDisabled()
  })
})

describe('AudioMenu', () => {
  it('renders nothing for a single-track file', () => {
    const { container } = render(<AudioMenu tracks={[audioTracks[0]]} value={0} onPick={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('reports a track pick with its language', async () => {
    const onPick = vi.fn()
    render(<AudioMenu tracks={audioTracks} value={0} onPick={onPick} />)

    await userEvent.click(screen.getByTitle('Audio track'))
    await userEvent.click(screen.getByRole('button', { name: /Chinese 2\.0/ }))
    expect(onPick).toHaveBeenCalledWith(1, 'zh')
  })

  it('explains why it is disabled instead of pretending', () => {
    render(<AudioMenu tracks={audioTracks} value={0} onPick={() => {}} disabled disabledReason="Not available in Safari" />)

    const toggle = screen.getByTitle('Not available in Safari')
    expect(toggle).toBeDisabled()
  })

  it('falls back to the one-based track number when a track has no language', () => {
    const silent: AudioTrackInfo[] = [
      { index: 0, label: 'Main', language: null, codec: 'aac', channels: 2, default: true },
      { index: 1, label: 'Commentary', language: null, codec: 'aac', channels: 2, default: false },
    ]
    render(<AudioMenu tracks={silent} value={1} onPick={() => {}} />)

    expect(screen.getByTitle('Audio track')).toHaveTextContent('2')
  })

  it('falls back to a generic reason when the caller gives none', () => {
    render(<AudioMenu tracks={audioTracks} value={0} onPick={() => {}} disabled />)

    expect(screen.getByTitle('Switching audio is not available in this player')).toBeDisabled()
  })

  it('closes on Escape and on the backdrop', async () => {
    const { container } = render(<AudioMenu tracks={audioTracks} value={0} onPick={() => {}} />)
    await userEvent.click(screen.getByTitle('Audio track'))
    expect(screen.getByText('Audio')).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    expect(screen.queryByText('Audio')).not.toBeInTheDocument()

    await userEvent.click(screen.getByTitle('Audio track'))
    await userEvent.click(container.querySelector('div[aria-hidden="true"].fixed') as Element)
    expect(screen.queryByText('Audio')).not.toBeInTheDocument()
  })
})

describe('menu dismissal', () => {
  it('closes the ratio menu on Escape', async () => {
    render(<RatioMenu fitMode="contain" aspectRatio="auto" onFitMode={() => {}} onAspectRatio={() => {}} />)
    await userEvent.click(screen.getByTitle('Aspect ratio / fit mode'))
    await userEvent.keyboard('{Escape}')

    expect(screen.queryByText('Aspect ratio')).not.toBeInTheDocument()
  })

  it('closes the speed menu on Escape', async () => {
    render(<SpeedMenu rate={1} onRate={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Playback speed, 1x' }))
    await userEvent.keyboard('{Escape}')

    expect(screen.queryByRole('button', { name: '1.5x' })).not.toBeInTheDocument()
  })

  it('closes the quality menu on Escape and on the backdrop', async () => {
    const { container } = render(<QualityMenu value="auto" onPick={() => {}} tiers={[720]} />)
    await userEvent.click(screen.getByTitle(/Playback quality/))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('button', { name: 'Source (original)' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByTitle(/Playback quality/))
    await userEvent.click(container.querySelector('div[aria-hidden="true"].fixed') as Element)
    expect(screen.queryByRole('button', { name: 'Source (original)' })).not.toBeInTheDocument()
  })

  it('picks the source stream and auto from the quality menu', async () => {
    const onPick = vi.fn()
    render(<QualityMenu value={720} onPick={onPick} tiers={[720]} />)

    await userEvent.click(screen.getByTitle(/Playback quality/))
    await userEvent.click(screen.getByRole('button', { name: 'Source (original)' }))
    expect(onPick).toHaveBeenLastCalledWith('source')

    await userEvent.click(screen.getByTitle(/Playback quality/))
    await userEvent.click(screen.getByRole('button', { name: /^Auto/ }))
    expect(onPick).toHaveBeenLastCalledWith('auto')
  })

  it('closes the chapter menu on Escape and on the backdrop', async () => {
    const { container } = render(<ChapterMenu times={[10, 200]} onSeek={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Chapters, 2' }))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByText('Scene chapters (2)')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Chapters, 2' }))
    await userEvent.click(container.querySelector('div[aria-hidden="true"].fixed') as Element)
    expect(screen.queryByText('Scene chapters (2)')).not.toBeInTheDocument()
  })

  it('closes the subtitle menu on Escape and on the backdrop', async () => {
    const { container } = render(
      <SubtitleMenu
        tracks={[track('s1', 'English')]} value="s1" onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
      />,
    )
    await userEvent.click(screen.getByTitle('Subtitles'))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByText('Offset')).not.toBeInTheDocument()

    await userEvent.click(screen.getByTitle('Subtitles'))
    await userEvent.click(container.querySelector('div[aria-hidden="true"].fixed') as Element)
    expect(screen.queryByText('Offset')).not.toBeInTheDocument()
  })
})

describe('subtitle menu corners', () => {
  function subtitle(props: Partial<React.ComponentProps<typeof SubtitleMenu>> = {}) {
    return (
      <SubtitleMenu
        tracks={[track('s1', 'English')]} value="s1" onPick={() => {}} offset={0} onNudgeOffset={() => {}}
        onResetOffset={() => {}} setSize="md" onSetSize={() => {}} backgroundOn={false}
        onToggleBackground={() => {}} defaultLanguage={null} onRememberLanguage={() => {}}
        {...props}
      />
    )
  }

  it('turns subtitles off from the menu', async () => {
    const onPick = vi.fn()
    render(subtitle({ onPick }))
    await userEvent.click(screen.getByTitle('Subtitles'))
    await userEvent.click(screen.getAllByRole('button', { name: 'Off' })[0])

    expect(onPick).toHaveBeenCalledWith(null)
  })

  it('shows the remember action disabled until a track with a language is selected', async () => {
    render(subtitle({ value: null }))
    await userEvent.click(screen.getByTitle('Subtitles'))

    expect(screen.getByRole('button', { name: /Remember language as default/ })).toBeDisabled()
  })

  it('reports the chosen online language', async () => {
    const onLanguage = vi.fn()
    render(subtitle({
      tracks: [], canUpload: true,
      online: {
        languages: [{ code: 'en', label: 'English' }, { code: 'zh', label: 'Chinese' }],
        language: 'en', onLanguage, searching: false, results: null, error: null,
        downloadingFileId: null, canDownload: true, onSearch: () => {}, onDownload: () => {},
      },
    }))
    await userEvent.click(screen.getByTitle('Subtitles'))
    await userEvent.selectOptions(screen.getByLabelText('Online subtitle language'), 'zh')

    expect(onLanguage).toHaveBeenCalledWith('zh')
  })

  it('shows the background as on and the upload as in flight', async () => {
    const onUpload = vi.fn()
    render(subtitle({ backgroundOn: true, canUpload: true, onUpload, uploading: true }))
    await userEvent.click(screen.getByTitle('Subtitles'))

    expect(screen.getByRole('button', { name: 'On' })).toBeInTheDocument()
    const upload = screen.getByRole('button', { name: /Uploading…/ })
    expect(upload).toBeDisabled()
    expect(onUpload).not.toHaveBeenCalled()
  })

  // jsdom hands a click straight to its target, so it cannot show the bug this
  // guards against: the preferences rendering after the popover, in normal
  // flow, under the menu's full-screen click catcher — where a real click on
  // "+0.5s" only closed the menu (e2e/subtitles.spec.ts drives that part).
  // The structure can be checked: nothing sits next to the popover.
  it('keeps every control inside the popover, above the click catcher', async () => {
    const onNudgeOffset = vi.fn()
    const { container } = render(subtitle({ canUpload: true, onUpload: () => {}, backgroundOn: false, onNudgeOffset }))
    await userEvent.click(screen.getByTitle('Subtitles'))

    const popover = screen.getByText('Subtitles').parentElement as HTMLElement
    // The track list has an "Off" of its own; the background toggle is the last.
    const offs = screen.getAllByRole('button', { name: 'Off' })
    const background = offs[offs.length - 1]
    for (const control of [
      screen.getByRole('button', { name: '−0.5s' }),
      screen.getByRole('button', { name: '+0.5s' }),
      screen.getByRole('button', { name: 'Reset' }),
      screen.getByRole('button', { name: 'L' }),
      background,
      screen.getByRole('button', { name: /Upload subtitle file/ }),
    ]) {
      expect(popover).toContainElement(control)
    }
    const catcher = container.querySelector('div[aria-hidden="true"].fixed') as HTMLElement
    expect(catcher.nextElementSibling).toBe(popover)
    expect(catcher.parentElement?.lastElementChild).toBe(popover)

    // A nudge is a preference change, not a pick: the menu stays open for the next one.
    await userEvent.click(screen.getByRole('button', { name: '+0.5s' }))
    expect(onNudgeOffset).toHaveBeenCalledWith(0.5)
    expect(screen.getByText('Offset')).toBeInTheDocument()
  })

  it('marks the candidate that is already downloading', async () => {    const candidate = { fileId: 7, language: 'en', release: 'Sunrise', downloads: 12, hearingImpaired: true }
    render(subtitle({
      tracks: [],
      online: {
        languages: [{ code: 'en', label: 'English' }], language: 'en', onLanguage: () => {},
        searching: false, results: [candidate], error: null,
        downloadingFileId: 7, canDownload: true, onSearch: () => {}, onDownload: () => {},
      },
    }))
    await userEvent.click(screen.getByTitle('Subtitles'))

    const row = screen.getByRole('button', { name: /Sunrise/ })
    expect(row).toBeDisabled()
    expect(row).toHaveTextContent('en · SDH · 12 downloads')
  })
})