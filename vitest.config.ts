import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit under the measured baseline
// (60.96% statements/lines, 71.23% branches, 49.34% functions after the
// zero-coverage rounds added metadata-fields, share-dialog, face-cluster-manager,
// meta-editor, access/faces settings and the online-metadata dialog) and are
// meant to ratchet upwards as the component suite grows — they are deliberately
// not a target.
// The metric to watch next is the zero-coverage file count (25 → 14 → 7): what
// remains untested is face-engine-panel, tag-suggestions-dialog, playlist-sidebar,
// the appearance / backup / orphans settings sections and main.tsx.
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
      thresholds: { statements: 52, branches: 70, functions: 46, lines: 52 },
    },
  },
})
