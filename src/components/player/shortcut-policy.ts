// The player keyboard map, as a pure decision function.
//
// The hook in use-playback-shortcuts.ts only wires DOM events to this policy,
// so the rules — which key wins, and whose key it is — can be tested without
// a browser. The two rules that matter most:
//
//   1. Text entry swallows everything: typing "f" in a search box must not
//      toggle fullscreen.
//   2. A focused control keeps Space and Enter. Space/Enter activate a
//      focused button natively, so the global map must step aside — otherwise
//      Tab-to-"Cancel" + Enter plays the next episode instead of cancelling
//      it. Arrow keys and digits stay global: plain buttons do not use them.

export type PlayerShortcutAction =
  | 'cancel-up-next'
  | 'play-up-next'
  | 'toggle-playback'
  | 'toggle-fullscreen'
  | 'toggle-mute'
  | 'seek-back'
  | 'seek-forward'
  | 'volume-up'
  | 'volume-down'
  | 'timeline'
  | 'chapter-back'
  | 'chapter-forward'

export interface ShortcutContext {
  key: string
  shiftKey: boolean
  // The event target — the focused element, or the body when nothing has the
  // focus.
  target: EventTarget | null
  // The up-next countdown is showing.
  upNextVisible: boolean
  // The resume prompt or the recommendation screen is showing.
  overlayBlocksKeys: boolean
}

export interface ShortcutDecision {
  action: PlayerShortcutAction | null
  // Every action consumes its key (the browser default is suppressed).
  preventDefault: boolean
}

// A focused control keeps the keys it owns.
const ACTIVATABLE_SELECTOR = [
  'button', 'a[href]', '[role="button"]', '[role="menuitem"]',
  '[role="menuitemradio"]', '[role="menuitemcheckbox"]', '[role="tab"]',
].join(', ')
const TEXT_ENTRY_SELECTOR = 'input, textarea, select'

function closestMatch(element: Element | null, selector: string): boolean {
  if (!element || typeof element.closest !== 'function') return false
  return element.closest(selector) !== null
}

// Typing never drives the player.
export function isTextEntryTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element) return false
  if (element.isContentEditable) return true
  return closestMatch(element, TEXT_ENTRY_SELECTOR)
}

// Space/Enter on a focused button belongs to that button.
export function isActivatableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element || element.isContentEditable) return false
  return closestMatch(element, ACTIVATABLE_SELECTOR)
}

const NOTHING: ShortcutDecision = { action: null, preventDefault: false }
const act = (action: PlayerShortcutAction): ShortcutDecision => ({ action, preventDefault: true })

export function resolvePlayerShortcut(ctx: ShortcutContext): ShortcutDecision {
  const { key, shiftKey, target } = ctx
  if (isTextEntryTarget(target)) return NOTHING
  const activatable = isActivatableTarget(target)

  if (ctx.upNextVisible) {
    // Escape always cancels — no control uses it.
    if (key === 'Escape') return act('cancel-up-next')
    if (key === 'Enter') {
      // A focused overlay button owns Enter; with nothing focused the
      // shortcut still plays the next video.
      return activatable ? NOTHING : act('play-up-next')
    }
    // While the countdown runs, only fullscreen and mute stay reachable.
    if (key !== 'f' && key !== 'F' && key !== 'm' && key !== 'M') return NOTHING
  }
  if (ctx.overlayBlocksKeys && key !== 'f' && key !== 'F' && key !== 'm' && key !== 'M') return NOTHING
  // A focused button activates with Space/Enter natively.
  if (activatable && (key === ' ' || key === 'Enter')) return NOTHING

  if (key === ' ') return act('toggle-playback')
  if (key === 'f' || key === 'F') return act('toggle-fullscreen')
  if (key === 'm' || key === 'M') return act('toggle-mute')
  if (/^[0-9]$/.test(key)) return act('timeline')
  if (shiftKey && key === 'ArrowLeft') return act('chapter-back')
  if (shiftKey && key === 'ArrowRight') return act('chapter-forward')
  if (key === 'ArrowLeft') return act('seek-back')
  if (key === 'ArrowRight') return act('seek-forward')
  if (key === 'ArrowUp') return act('volume-up')
  if (key === 'ArrowDown') return act('volume-down')
  return NOTHING
}
