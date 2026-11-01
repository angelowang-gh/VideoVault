// --- Pinyin search keys, shared by the client store and the server ---
// Chinese filenames become searchable by full pinyin ("nihao") and by initials
// ("nh"). Conversion runs once per distinct text and is cached for the process
// lifetime; non-Chinese text passes through unchanged, so the extra haystack
// never hurts. Both sides import this one module so the key derivation can
// never drift between the browse path and the server-side query pushdown.
//
// pinyin-pro is ~317 KB — almost half the client entry chunk — and only matters
// for a query whose raw haystack missed. It is therefore loaded on demand:
// the client warms it right after the first render (a separate async chunk,
// outside the first-screen download), the server warms it at import time. Until
// it arrives, matching falls back to the raw text exactly as if the row had no
// pinyin keys, which costs nothing for ASCII queries.
type PinyinFn = typeof import('pinyin-pro')['pinyin']

const pinyinCache = new Map<string, { full: string; initials: string }>()
let pinyin: PinyinFn | null = null
let loading: Promise<void> | null = null
const readyListeners = new Set<() => void>()

// A query typed while the dictionary is still in flight matches raw text only;
// without this signal the result stays stale until the next keystroke. The
// store subscribes once so the arrival of the dictionary re-runs the filter.
export function onPinyinReady(listener: () => void): () => void {
  if (pinyin) { listener(); return () => {} }
  readyListeners.add(listener)
  return () => { readyListeners.delete(listener) }
}

export function warmPinyin(): Promise<void> {
  if (!loading) {
    loading = import('pinyin-pro')
      .then(mod => {
        // The package is ESM with a CJS build; both shapes expose `pinyin`.
        pinyin = (mod as { pinyin?: PinyinFn }).pinyin
          ?? (mod as unknown as { default?: { pinyin?: PinyinFn } }).default?.pinyin
          ?? null
        if (pinyin) {
          for (const listener of readyListeners) listener()
          readyListeners.clear()
        }
      })
      .catch(() => { /* raw-text matching stays available without the dictionary */ })
  }
  return loading
}

export function getPinyinKeys(text: string): { full: string; initials: string } {
  if (!pinyin) {
    // Kick the load off for the next keystroke instead of blocking this one.
    void warmPinyin()
    return { full: '', initials: '' }
  }
  const cached = pinyinCache.get(text)
  if (cached) return cached
  const options = { toneType: 'none', type: 'array', nonZh: 'consecutive' } as const
  const convert = pinyin
  const entry = {
    full: convert(text, options).join('').toLowerCase(),
    initials: convert(text, { ...options, pattern: 'first' }).join('').toLowerCase(),
  }
  pinyinCache.set(text, entry)
  return entry
}

// Test seam: asserts about the raw-hit short-circuit need to observe how many
// distinct texts were actually converted.
export function pinyinCacheSize(): number {
  return pinyinCache.size
}
