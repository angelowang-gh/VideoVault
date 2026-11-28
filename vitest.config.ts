import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit under the measured baseline (85.49% statements/lines,
// 79.77% branches, 70.98% functions after the depth rounds added shots-modal,
// face-merge-review, the player's ratio/speed/quality/chapter/subtitle/audio
// menus, the batch action bar, the card's tag dialog + duplicate and folder
// shortcuts, the household profile switcher, the people trio, and the two page
// shells: the people panels went 6%→100% per file at the trio level and the
// page itself 42.69→98.85, while the player page's own wiring (deep links,
// progress, the decode ladder, context chains) went 50.1→91.86) and are meant
// to ratchet upwards as the component suite grows — they are deliberately not
// a target.
// The zero-coverage file count is now 0 (25 → 14 → 7 → 0): every component is
// mounted by at least one suite. What to watch next is depth, not breadth —
// meta-suggest-dialog is still mounted by another suite but barely driven
// (7.31% statements), and the app shell plus the layout tree carry the lowest
// branch ratios in the project (App.tsx 60.29, layout/index 53.78, sidebar
// 57.14, batch-bar 57.32).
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
      thresholds: { statements: 82, branches: 77, functions: 68, lines: 82 },
    },
  },
})
