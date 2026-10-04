import { useEffect } from 'react'
import type { RefObject } from 'react'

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
export function usePlaybackShortcuts({
  videoRef, resumePendingRef, showRecommendRef, upNextRef,
  cancelUpNextRef, playUpNextNowRef, jumpChapterRef, togglePlayback, toggleFullscreen,
}: ShortcutDeps): void {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = videoRef.current
      if (!el) return
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) return
      if (upNextRef.current) {
        if (e.key === 'Escape') { e.preventDefault(); cancelUpNextRef.current?.(); return }
        if (e.key === 'Enter') { e.preventDefault(); playUpNextNowRef.current?.(); return }
        if (e.key !== 'f' && e.key !== 'F' && e.key !== 'm' && e.key !== 'M') return
      }
      if ((resumePendingRef.current || showRecommendRef.current) && e.key !== 'f' && e.key !== 'F' && e.key !== 'm' && e.key !== 'M') return
      if (e.key === ' ') {
        e.preventDefault()
        togglePlayback()
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault()
        toggleFullscreen()
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault()
        el.muted = !el.muted
      } else if (/^[0-9]$/.test(e.key)) {
        e.preventDefault()
        if (el.duration && !Number.isNaN(el.duration)) {
          el.currentTime = el.duration * (Number(e.key) / 10)
        }
      } else if (e.shiftKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        jumpChapterRef.current?.(-1)
      } else if (e.shiftKey && e.key === 'ArrowRight') {
        e.preventDefault()
        jumpChapterRef.current?.(1)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        el.currentTime = Math.max(0, el.currentTime - 5)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        el.currentTime = Math.min(el.duration || 0, el.currentTime + 5)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        el.muted = false
        el.volume = Math.min(1, Math.round((el.volume + 0.05) * 100) / 100)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        el.muted = false
        el.volume = Math.max(0, Math.round((el.volume - 0.05) * 100) / 100)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
    // Registered once: every changing dependency reaches the handler through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
