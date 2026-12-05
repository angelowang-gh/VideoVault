import { useState } from 'react'
import { Captions, Languages, Layers, Milestone, Scaling, Upload, Loader2, Search, CloudDownload } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { AudioTrackInfo, OnlineSubtitleCandidate, OnlineSubtitleLanguageOption, SubtitleTrack } from '@/lib/types'

export type FitMode = 'contain' | 'cover' | 'fill'
export type RatioOption = 'auto' | '16:9' | '4:3' | '3:2' | '1:1' | '2.35:1'
// 'source' plays the original file (or its remux); anything else pins playback
// to a live-transcode tier, whatever the source codec is. A tier is named by
// its real output height, because the server trims the ladder per source.
export type QualityChoice = 'source' | 'auto' | number

const RATIO_OPTIONS: Array<{ value: RatioOption; label: string }> = [
  { value: 'auto', label: 'Source ratio' },
  { value: '16:9', label: '16:9' },
  { value: '4:3', label: '4:3' },
  { value: '3:2', label: '3:2' },
  { value: '1:1', label: '1:1' },
  { value: '2.35:1', label: '2.35:1' },
]

const FIT_OPTIONS: Array<{ value: FitMode; label: string }> = [
  { value: 'contain', label: 'Fit window' },
  { value: 'cover', label: 'Fill window' },
  { value: 'fill', label: 'Stretch' },
]

export const RATIO_VALUES: Record<Exclude<RatioOption, 'auto'>, number> = {
  '16:9': 16 / 9,
  '4:3': 4 / 3,
  '3:2': 3 / 2,
  '1:1': 1,
  '2.35:1': 2.35,
}

export const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2]
export const PLAYBACK_RATE_STORAGE_KEY = 'videovault-playback-rate'

export function RatioMenu({
  fitMode,
  aspectRatio,
  onFitMode,
  onAspectRatio,
}: {
  fitMode: FitMode
  aspectRatio: RatioOption
  onFitMode: (m: FitMode) => void
  onAspectRatio: (r: RatioOption) => void
}) {
  const [open, setOpen] = useState(false)
  const itemCls = (active: boolean) =>
    cn(
      "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
      active ? "text-primary font-medium" : "text-foreground"
    )
  return (
    <div className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
      <button
        onClick={() => setOpen(!open)}
        title="Aspect ratio / fit mode"
        // The triggers carry an explicit name: a bare icon or a bare value
        // ("1x", "3") says nothing about which setting the button opens, and
        // the name is what a phone user's screen reader — and the phone E2E —
        // address the control by.
        aria-label="Aspect ratio and fit mode"
        aria-haspopup="menu"
        aria-expanded={open}
        className="rounded-md bg-background/70 p-1.5 text-muted-foreground hover:text-foreground transition-smooth"
      >
        <Scaling className="h-4 w-4" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 w-40 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Aspect ratio</p>
            {RATIO_OPTIONS.map(opt => (
              <button key={opt.value} onClick={() => onAspectRatio(opt.value)} className={itemCls(aspectRatio === opt.value)}>
                {opt.label}
              </button>
            ))}
            <div className="mx-2 my-1 border-t border-border" />
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Fit mode</p>
            {FIT_OPTIONS.map(opt => (
              <button key={opt.value} onClick={() => onFitMode(opt.value)} className={itemCls(fitMode === opt.value)}>
                {opt.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

export function SpeedMenu({ rate, onRate }: {
  rate: number
  onRate: (rate: number) => void
}) {
  const [open, setOpen] = useState(false)
  const itemCls = (active: boolean) =>
    cn(
      "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
      active ? "text-primary font-medium" : "text-foreground"
    )
  return (
    <div className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
      <button
        onClick={() => setOpen(!open)}
        title="Playback speed"
        aria-label={`Playback speed, ${rate}x`}
        aria-haspopup="menu"
        aria-expanded={open}
        className="rounded-md bg-background/70 px-1.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition-smooth"
      >
        {rate}x
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 w-28 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            {SPEED_OPTIONS.map(speed => (
              <button
                key={speed}
                onClick={() => { onRate(speed); setOpen(false) }}
                className={itemCls(rate === speed)}
              >
                {speed === 1 ? '1x (normal)' : `${speed}x`}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

// Picks between the original file and the live-transcode tiers. The server
// publishes one master playlist covering every tier, so choosing one pins the
// hls.js level and "Auto" hands control back to ABR — hls.js measures the
// buffer and switches variants without interrupting playback.
export function QualityMenu({ value, onPick, software = false, activeTier, tiers = [] }: {
  value: QualityChoice
  onPick: (choice: QualityChoice) => void
  // The server fell back to libx264 (no usable hardware encoder). The settings
  // page knew this but the player did not, so a slow, CPU-hungry transcode
  // looked like a mystery.
  software?: boolean
  // The level hls.js is actually playing. Under Auto this moves as ABR reacts,
  // which is the only honest way to show what "adaptive" currently means.
  activeTier?: number | null
  // Heights published by the master playlist. Empty until it is parsed; the
  // list is never padded with tiers the server did not encode.
  tiers?: number[]
}) {
  const [open, setOpen] = useState(false)
  const itemCls = (active: boolean) =>
    cn(
      "flex w-full items-center rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
      active ? "text-primary font-medium" : "text-foreground"
    )
  return (
    <div className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
      <button
        onClick={() => setOpen(!open)}
        title="Playback quality: original file or live-transcode tier"
        aria-label={`Playback quality, ${value === 'source' ? 'source' : value === 'auto' ? `auto${activeTier ? ` · ${activeTier}p` : ''}` : `${value}p`}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-1 rounded-md bg-background/70 px-1.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition-smooth"
      >
        <Layers className="h-4 w-4" />
        {value === 'source' ? '' : value === 'auto' ? `Auto${activeTier ? ` · ${activeTier}p` : ''}` : `${value}p`}
        {value !== 'source' && software && (
          <span
            title="Transcoding with the software encoder (libx264): slower and heavier on the CPU"
            className="rounded bg-[hsl(var(--warning,38_92%_50%)]/15 px-1 text-[10px] font-medium text-[hsl(var(--warning,38_92%_50%))]"
          >CPU</span>
        )}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 w-40 rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Quality</p>
            <button onClick={() => { onPick('source'); setOpen(false) }} className={itemCls(value === 'source')}>
              Source (original)
            </button>
            <button onClick={() => { onPick('auto'); setOpen(false) }} className={itemCls(value === 'auto')}>
              Auto
              <span className="ml-auto text-[10px] text-muted-foreground">{activeTier ? `${activeTier}p` : 'adaptive'}</span>
            </button>
            {tiers.map(height => (
              <button
                key={height}
                onClick={() => { onPick(height); setOpen(false) }}
                className={itemCls(value === height)}
              >
                {height}p
                <span className="ml-auto text-[10px] text-muted-foreground">transcode</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

export function ChapterMenu({ times, onSeek }: {
  times: number[]
  onSeek: (time: number) => void
}) {
  const [open, setOpen] = useState(false)
  const format = (time: number) => {
    const total = Math.floor(time)
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const sec = total % 60
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
    return `${h > 0 ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`
  }
  if (times.length === 0) return null
  return (
    <div className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
      <button
        onClick={() => setOpen(!open)}
        title="Chapters: jump by scene cuts (Shift+←/→ prev/next)"
        aria-label={`Chapters, ${times.length}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-1 rounded-md bg-background/70 px-1.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition-smooth"
      >
        <Milestone className="h-4 w-4" />
        {times.length}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 max-h-72 w-44 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Scene chapters ({times.length})</p>
            {times.map((time, i) => (
              <button
                key={time}
                onClick={() => { onSeek(time); setOpen(false) }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth"
              >
                <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">#{i + 1}</span>
                <span className="ml-auto tabular-nums text-foreground">{format(time)}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

const MENU_ITEM_CLS = (active: boolean) =>
  cn(
    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-surface-hover transition-smooth",
    active ? "text-primary font-medium" : "text-foreground"
  )

// Subtitle picker: off plus every sidecar/embedded track the server found.
// Selecting one flips the corresponding <track>'s mode; the choice is persisted
// per video by the player, so the same subtitle comes back on the next open.
export interface OnlineSubtitleMenuState {
  languages: OnlineSubtitleLanguageOption[]
  language: string
  onLanguage: (code: string) => void
  searching: boolean
  results: OnlineSubtitleCandidate[] | null
  error: string | null
  downloadingFileId: number | null
  canDownload: boolean
  onSearch: () => void
  onDownload: (candidate: OnlineSubtitleCandidate) => void
}

export function SubtitleMenu({ tracks, value, onPick, offset, onNudgeOffset, onResetOffset, setSize, onSetSize, backgroundOn, onToggleBackground, defaultLanguage, onRememberLanguage, canUpload, onUpload, uploading, online }: {
  tracks: SubtitleTrack[]
  value: string | null
  onPick: (trackId: string | null) => void
  offset: number
  onNudgeOffset: (delta: number) => void
  onResetOffset: () => void
  setSize: 'sm' | 'md' | 'lg'
  onSetSize: (size: 'sm' | 'md' | 'lg') => void
  backgroundOn: boolean
  onToggleBackground: () => void
  defaultLanguage: string | null
  onRememberLanguage: (code: string | null) => void
  canUpload?: boolean
  onUpload?: () => void
  uploading?: boolean
  online?: OnlineSubtitleMenuState
}) {
  const [open, setOpen] = useState(false)
  // A video with no subtitle is exactly when online search matters most, so
  // the menu stays reachable as soon as either action exists.
  if (tracks.length === 0 && !canUpload && !online) return null
  return (
    <div className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
      <button
        onClick={() => setOpen(!open)}
        title="Subtitles"
        aria-label="Subtitles"
        aria-haspopup="menu"
        aria-expanded={open}
        className={cn(
          'rounded-md bg-background/70 p-1.5 transition-smooth hover:text-foreground',
          value ? 'text-primary' : 'text-muted-foreground',
        )}
      >
        <Captions className="h-4 w-4" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(false)} />
          {/* Everything the menu offers lives inside this popover. A sibling
              rendered after it sits in normal flow, below the click catcher
              above, so a click on it only reaches the catcher and closes the
              menu — which is what happened to the offset, size and background
              controls when they were first added. The height cap leaves room
              for the player header the menu hangs from, so it never runs off
              the bottom of a landscape phone; past that it scrolls inside. */}
          <div className="absolute right-0 top-full z-50 mt-1 max-h-[calc(100vh-8rem)] w-64 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Subtitles</p>
            {tracks.length > 0 ? (
              <>
                <button onClick={() => { onPick(null); setOpen(false) }} className={MENU_ITEM_CLS(value === null)}>
                  Off
                </button>
                {tracks.map(track => (
                  <button
                    key={track.id}
                    onClick={() => { onPick(track.id); setOpen(false) }}
                    className={MENU_ITEM_CLS(value === track.id)}
                    title={track.source === 'sidecar' ? `Sidecar file (${track.format})` : `Embedded stream (${track.format})`}
                  >
                    <span className="truncate">{track.label}{defaultLanguage && track.language === defaultLanguage ? ' · default' : ''}</span>
                    <span className="ml-auto shrink-0 text-[10px] uppercase text-muted-foreground">{track.format}</span>
                  </button>
                ))}
                {tracks.some(track => track.language) && (
                  <button
                    onClick={() => { onRememberLanguage(tracks.find(track => track.id === value)?.language ?? null); setOpen(false) }}
                    disabled={!value || !tracks.find(track => track.id === value)?.language}
                    className={MENU_ITEM_CLS(false)}
                    title="Reopen future videos with this language selected automatically"
                  >
                    <span className="truncate">Remember language as default</span>
                  </button>
                )}
              </>
            ) : (
              <p className="px-2 py-1 text-[10px] text-muted-foreground">No subtitles yet</p>
            )}
            {online && (
              <div className="mt-1 border-t border-border/60 pt-1">
                <div className="flex items-center justify-between gap-1 px-2 py-1">
                  <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <CloudDownload className="h-3 w-3" />
                    Online
                  </span>
                  <select
                    value={online.language}
                    onChange={event => online.onLanguage(event.target.value)}
                    className="rounded bg-surface-hover px-1 py-0.5 text-[10px] text-foreground outline-none"
                    aria-label="Online subtitle language"
                  >
                    {online.languages.map(option => (
                      <option key={option.code} value={option.code}>{option.label}</option>
                    ))}
                  </select>
                </div>
                <button
                  onClick={online.onSearch}
                  disabled={online.searching}
                  className={cn(MENU_ITEM_CLS(false), 'w-full justify-center')}
                >
                  {online.searching
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    : <Search className="h-3.5 w-3.5" />}
                  <span className="truncate">{online.searching ? 'Searching…' : 'Search OpenSubtitles'}</span>
                </button>
                {online.error && <p className="px-2 py-1 text-[10px] leading-snug text-destructive">{online.error}</p>}
                {online.results && online.results.length === 0 && !online.error && (
                  <p className="px-2 py-1 text-[10px] text-muted-foreground">No matches for this title.</p>
                )}
                {online.results && online.results.length > 0 && (
                  <div className="mt-0.5 max-h-32 overflow-y-auto scrollbar-thin">
                    {online.results.map(candidate => (
                      <button
                        key={candidate.fileId}
                        onClick={() => online.onDownload(candidate)}
                        disabled={!online.canDownload || online.downloadingFileId !== null}
                        className={cn(MENU_ITEM_CLS(false), 'items-start py-1')}
                        title={online.canDownload ? candidate.release || 'Download this subtitle' : 'Sign in as manager to download'}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-[11px]">{candidate.release || `Subtitle ${candidate.fileId}`}</span>
                          <span className="text-[10px] text-muted-foreground">
                            {candidate.language}{candidate.hearingImpaired ? ' · SDH' : ''} · {candidate.downloads} downloads
                          </span>
                        </span>
                        {online.downloadingFileId === candidate.fileId
                          ? <Loader2 className="ml-auto mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" />
                          : <CloudDownload className="ml-auto mt-0.5 h-3.5 w-3.5 shrink-0" />}
                      </button>
                    ))}
                  </div>
                )}
                {online.results && online.results.length > 0 && !online.canDownload && (
                  <p className="px-2 py-1 text-[10px] text-muted-foreground">Sign in as manager to download.</p>
                )}
              </div>
            )}
            <div className="mt-1 border-t border-border/60 pt-1 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 py-1">
                <span className="text-[10px] text-muted-foreground">Offset</span>
                <div className="flex items-center gap-1">
                  <button onClick={() => onNudgeOffset(-0.5)} title="Subtitles 0.5s earlier" className="rounded bg-surface-hover px-1.5 py-0.5 hover:text-foreground">−0.5s</button>
                  <span className={cn("w-12 text-center tabular-nums", offset !== 0 && "text-primary")}>{offset > 0 ? `+${offset.toFixed(1)}` : offset.toFixed(1)}s</span>
                  <button onClick={() => onNudgeOffset(0.5)} title="Subtitles 0.5s later" className="rounded bg-surface-hover px-1.5 py-0.5 hover:text-foreground">+0.5s</button>
                  <button onClick={onResetOffset} disabled={offset === 0} title="Reset offset" className="rounded px-1 text-muted-foreground hover:text-foreground disabled:opacity-40">Reset</button>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 py-1">
                <span className="text-[10px] text-muted-foreground">Size</span>
                <div className="flex items-center gap-1">
                  {(['sm', 'md', 'lg'] as const).map(size => (
                    <button key={size} onClick={() => onSetSize(size)}
                      className={cn("rounded px-1.5 py-0.5", setSize === size ? "bg-primary text-primary-foreground" : "bg-surface-hover hover:text-foreground")}
                      title={size === 'sm' ? 'Small' : size === 'md' ? 'Medium' : 'Large'}>
                      {size === 'sm' ? 'S' : size === 'md' ? 'M' : 'L'}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 py-1">
                <span className="text-[10px] text-muted-foreground">Background</span>
                <button onClick={onToggleBackground} className={cn("rounded px-2 py-0.5", backgroundOn ? "bg-primary text-primary-foreground" : "bg-surface-hover hover:text-foreground")}>
                  {backgroundOn ? 'On' : 'Off'}
                </button>
              </div>
              {canUpload && onUpload && (
                <button onClick={() => { onUpload(); setOpen(false) }} disabled={uploading}
                  className={cn(MENU_ITEM_CLS(false), "mt-1 w-full justify-center border-t border-border/60 pt-2")}>
                  {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                  <span className="truncate">{uploading ? "Uploading…" : "Upload subtitle file"}</span>
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// Audio picker for multi-track sources. The tracks are HLS renditions now, so a
// choice switches the running stream in place (no reload, no second transcode).
// Safari's native HLS path cannot pin a rendition through the element, so the
// menu is disabled there with the reason in its tooltip rather than pretending
// the click did something.
export function AudioMenu({ tracks, value, onPick, disabled = false, disabledReason }: {
  tracks: AudioTrackInfo[]
  value: number
  onPick: (audioIndex: number, language?: string) => void
  disabled?: boolean
  disabledReason?: string
}) {
  const [open, setOpen] = useState(false)
  if (tracks.length < 2) return null
  return (
    <div className="relative" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
      <button
        onClick={() => setOpen(!open)}
        disabled={disabled}
        title={disabled ? (disabledReason ?? 'Switching audio is not available in this player') : 'Audio track'}
        aria-label={disabled ? (disabledReason ?? 'Switching audio is not available in this player') : `Audio track, ${tracks[value]?.language ?? value + 1}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-1 rounded-md bg-background/70 px-1.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition-smooth disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-muted-foreground"
      >
        <Languages className="h-4 w-4" />
        {tracks[value]?.language ?? value + 1}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-50 mt-1 max-h-72 w-56 overflow-y-auto scrollbar-thin rounded-lg border border-border bg-popover p-1.5 shadow-card-hover animate-scale-in">
            <p className="px-2 pb-1 pt-0.5 text-[10px] text-muted-foreground">Audio</p>
            {tracks.map(track => (
              <button
                key={track.index}
                onClick={() => { onPick(track.index, track.language ?? undefined); setOpen(false) }}
                className={MENU_ITEM_CLS(value === track.index)}
              >
                <span className="truncate">{track.label}</span>
                {track.default && <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">default</span>}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
