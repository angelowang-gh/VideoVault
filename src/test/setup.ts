import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// Node 25 exposes its own experimental `localStorage` global, which shadows
// jsdom's storage and has no getItem in this environment. A tiny in-memory
// implementation keeps component state initialisers working.
function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    clear: () => { values.clear() },
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => { values.delete(key) },
    setItem: (key: string, value: string) => { values.set(key, String(value)) },
  }
}

Object.defineProperty(window, 'localStorage', { configurable: true, value: memoryStorage() })
Object.defineProperty(window, 'sessionStorage', { configurable: true, value: memoryStorage() })

// jsdom has neither observer. The virtualized grid needs one measured size to
// mount its first rows; a single synthetic 1200x800 report is enough for that.
class NoopObserver {
  private callback: ResizeObserverCallback
  constructor(callback: ResizeObserverCallback = () => {}) {
    this.callback = callback
  }
  observe(target: Element) {
    const rect = { width: 1200, height: 800, top: 0, left: 0, bottom: 800, right: 1200, x: 0, y: 0 }
    this.callback(
      [{ target, contentRect: rect, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }] as unknown as ResizeObserverEntry[],
      this as unknown as ResizeObserver,
    )
  }
  unobserve() {}
  disconnect() {}
}
const globals = globalThis as unknown as Record<string, unknown>
if (!globals.ResizeObserver) globals.ResizeObserver = NoopObserver
if (!globals.IntersectionObserver) globals.IntersectionObserver = NoopObserver

// jsdom has no matchMedia; the sidebar uses it to decide the mobile drawer.
if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList
}

// jsdom implements <dialog> but not the modal methods the app uses. The stub
// flips the `open` attribute, which is what makes the dialog visible to the
// accessibility tree (and therefore to the queries).
if (!HTMLDialogElement.prototype.showModal) {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') },
  })
}
if (!HTMLDialogElement.prototype.close) {
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function close(this: HTMLDialogElement) { this.removeAttribute('open') },
  })
}

afterEach(() => { cleanup() })
