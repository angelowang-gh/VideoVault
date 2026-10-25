import { pinyin } from 'pinyin-pro'

// --- Pinyin search keys, shared by the client store and the server ---
// Chinese filenames become searchable by full pinyin ("nihao") and by
// initials ("nh"). Conversion runs once per distinct text and is cached for
// the process lifetime; non-Chinese text passes through unchanged, so the
// extra haystack never hurts. Both sides import this one module so the
// key derivation can never drift between the browse path and the planned
// server-side query pushdown — and callers must keep the raw-hit
// short-circuit (only convert when the raw haystack missed), which is what
// keeps a keystroke from paying the conversion for every row.
const pinyinCache = new Map<string, { full: string; initials: string }>()

export function getPinyinKeys(text: string): { full: string; initials: string } {
  const cached = pinyinCache.get(text)
  if (cached) return cached
  const options = { toneType: 'none', type: 'array', nonZh: 'consecutive' } as const
  const entry = {
    full: pinyin(text, options).join('').toLowerCase(),
    initials: pinyin(text, { ...options, pattern: 'first' }).join('').toLowerCase(),
  }
  pinyinCache.set(text, entry)
  return entry
}

// Test seam: asserts about the raw-hit short-circuit need to observe how many
// distinct texts were actually converted.
export function pinyinCacheSize(): number {
  return pinyinCache.size
}
