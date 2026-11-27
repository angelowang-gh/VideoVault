import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit about two points under the measured
// baseline (50.34% statements/lines, 69% branches, 43.72% functions after the
// round-21 stage-1 suites added people, collections, history, tags, trash,
// duplicates and the cache / scan-paths / overview settings sections) and are
// meant to ratchet upwards as the component suite grows — they are deliberately
// not a target.
// The metric to watch next is the zero-coverage file count (25 → 14), not the
// percentage: what remains untested is the set of heavy interactive surfaces
// (metadata-fields, face-cluster-manager, face-engine-panel, access-section,
// meta-editor, share-dialog, faces-section).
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
      thresholds: { statements: 48, branches: 66, functions: 41, lines: 48 },
    },
  },
})
