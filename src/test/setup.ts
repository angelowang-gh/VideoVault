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

// jsdom has neither observer; the player and the settings rail only need the
// subscribe/disconnect surface.
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const globals = globalThis as unknown as Record<string, unknown>
if (!globals.ResizeObserver) globals.ResizeObserver = NoopObserver
if (!globals.IntersectionObserver) globals.IntersectionObserver = NoopObserver

afterEach(() => { cleanup() })
