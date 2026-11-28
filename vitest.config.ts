import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit under the measured baseline (79.16% statements/lines,
// 76.67% branches, 64.63% functions after the depth rounds added shots-modal,
// face-merge-review, the player's ratio/speed/quality/chapter/subtitle/audio
// menus, the batch action bar, the card's tag dialog + duplicate and folder
// shortcuts, the household profile switcher, and the people trio — name
// suggestions, add-to-collection and the saved-filter panel, each of which went
// from under 30% to 100% statements) and are meant to ratchet upwards as the
// component suite grows — they are deliberately not a target.
// The zero-coverage file count is now 0 (25 → 14 → 7 → 0): every component is
// mounted by at least one suite. What to watch next is depth, not breadth — the
// untested branches inside the heavy interactive surfaces (people-page and
// video-player still sit near 42% and 50% statements, and the app shell plus
// the layout tree carry the lowest branch ratios in the project).
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.tsx'],
      exclude: ['src/**/*.test.tsx', 'src/test/**'],
      // A small margin below the measured baseline keeps the gate meaningful
      // without failing on OS-specific code paths (media queries, storage
      // shims) that only one CI platform exercises.
      thresholds: { statements: 76, branches: 74, functions: 61, lines: 76 },
    },
  },
})
