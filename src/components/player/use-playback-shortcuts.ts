import { useEffect } from 'react'
import type { RefObject } from 'react'
import { resolvePlayerShortcut } from './shortcut-policy'

interface ShortcutDeps {
  videoRef: RefObject<HTMLVideoElement | null>
  resumePendingRef: RefObject<boolean>
  showRecommendRef: RefObject<boolean>
  upNextRef: RefObject<unknown>
  cancelUpNextRef: RefObject<() => void>
  playUpNextNowRef: RefObject<() => void>
  jumpChapterRef: RefObject<(dir: 1 | -1) => void>
  togglePlayback: () => void
  toggleFullscreen: () => void
}

// Global player keyboard map: space play/pause, ←/→ 5s, ↑/↓ volume, f
// fullscreen, m mute, 0-9 timeline jump, Shift+←/→ chapter skip. The up-next
// overlay, resume prompt and recommendation screen own the surface while
// visible — only fullscreen/mute stay reachable there, Escape/Enter drive the
// up-next countdown.
//
// Which key wins — and whose key it is — lives in shortcut-policy.ts, which
// is a pure function and therefore testable without a browser. In short: a
// focused control keeps Space and Enter, text entry swallows everything.
export function usePlaybackShortcuts({
  videoRef, resumePendingRef, showRecommendRef, upNextRef,
  cancelUpNextRef, playUpNextNowRef, jumpChapterRef, togglePlayback, toggleFullscreen,
}: ShortcutDeps): void {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = videoRef.current
      if (!el) return
      const decision = resolvePlayerShortcut({
        key: e.key,
        shiftKey: e.shiftKey,
        target: e.target,
        upNextVisible: !!upNextRef.current,
        overlayBlocksKeys: !!(resumePendingRef.current || showRecommendRef.current),
      })
      if (!decision.action) return
      if (decision.preventDefault) e.preventDefault()
      switch (decision.action) {
        case 'cancel-up-next':
          cancelUpNextRef.current?.()
          return
        case 'play-up-next':
          playUpNextNowRef.current?.()
          return
        case 'toggle-playback':
          togglePlayback()
          return
        case 'toggle-fullscreen':
          toggleFullscreen()
          return
        case 'toggle-mute':
          el.muted = !el.muted
          return
        case 'timeline':
          if (el.duration && !Number.isNaN(el.duration)) {
            el.currentTime = el.duration * (Number(e.key) / 10)
          }
          return
        case 'chapter-back':
          jumpChapterRef.current?.(-1)
          return
        case 'chapter-forward':
          jumpChapterRef.current?.(1)
          return
        case 'seek-back':
          el.currentTime = Math.max(0, el.currentTime - 5)
          return
        case 'seek-forward':
          el.currentTime = Math.min(el.duration || 0, el.currentTime + 5)
          return
        case 'volume-up':
          el.muted = false
          el.volume = Math.min(1, Math.round((el.volume + 0.05) * 100) / 100)
          return
        case 'volume-down':
          el.muted = false
          el.volume = Math.max(0, Math.round((el.volume - 0.05) * 100) / 100)
          return
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
    // Registered once: every changing dependency reaches the handler through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
