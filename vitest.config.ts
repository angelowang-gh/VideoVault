import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit under the measured baseline (86.27% statements/lines,
// 79.91% branches, 71.29% functions after the depth rounds added shots-modal,
// face-merge-review, the player's ratio/speed/quality/chapter/subtitle/audio
// menus, the batch action bar, the card's tag dialog + duplicate and folder
// shortcuts, the household profile switcher, the people trio, the two page
// shells, and the filename-recognition dialog: the people panels went 6%→100%
// per file at the trio level and the page itself 42.69→98.85, the player page's
// own wiring (deep links, progress, the decode ladder, context chains) went
// 50.1→91.86, and meta-suggest-dialog 7.31→100) and are meant to ratchet
// upwards as the component suite grows — they are deliberately not a target.
// The zero-coverage file count is now 0 (25 → 14 → 7 → 0): every component is
// mounted by at least one suite, and no file is left mounted-but-barely-driven.
// What to watch next is depth, not breadth — the app shell and the layout tree
// carry the lowest branch ratios in the project (App.tsx 60.29 statements /
// 27.27 functions, layout/index 53.78, layout/sidebar 57.14, batch-bar 57.32).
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
      thresholds: { statements: 83, branches: 77, functions: 68, lines: 83 },
    },
  },
})
