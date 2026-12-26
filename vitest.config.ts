import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Tests live next to their subject as *.test.ts(x); the node:test suites
// (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every client module, tested or not: an honest floor over
// the whole src/**/*.{ts,tsx} tree is the only version of this gate that can
// catch a regression. Until 2026-12 it counted *.tsx only, which kept the 37
// client .ts modules outside the gate — api.ts, offline.ts, the player hooks,
// the store's selectors — where most of that round's defects sat.
//
// The thresholds sit just under the measured baseline. The baseline itself is
// not written here: `npm run test:components` prints it, and each ratchet is
// recorded in CHANGELOG.md. When reading the table, remember that the
// node:test suites in src/lib (*.test.mjs / *.test.cjs) exercise several of
// these modules but run outside Vitest, so those files show less than they
// have (offline.ts, search-query.ts, quality-pick.ts, series.ts, ...).
// Porting them is the next ratchet — not a reason to leave the files out.

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/test/**', 'src/**/*.d.ts', 'src/lib/types.ts', 'src/lib/store/types.ts'],
      // A small margin below the measured baseline keeps the gate meaningful
      // without failing on OS-specific code paths (media queries, storage
      // shims) that only one CI platform exercises.
      // Vite 8 / Vitest 4 switched the transform to Rolldown + oxc, which
      // changes the instrumentable statement/branch/line denominator (no files
      // were excluded — all 108 src modules remain in the report, and both the
      // v8 and istanbul providers agree on the new ~83% line baseline). The
      // thresholds were recalibrated once against that measurement — functions
      // even ratchets up 78 -> 80. Any real drop below these numbers still
      // fails the release gate.
      thresholds: { statements: 79, branches: 73, functions: 80, lines: 82 },
    },
  },
})


