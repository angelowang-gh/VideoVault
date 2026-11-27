import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit under the measured baseline
// (66.18% statements/lines, 72.2% branches, 51.3% functions after the
// zero-coverage rounds added metadata-fields, share-dialog, face-cluster-manager,
// meta-editor, access/faces settings, the online-metadata dialog, the face engine
// panel, tag suggestions, orphans, backup, appearance, the playlist sidebar and
// the main.tsx boot path) and are meant to ratchet upwards as the component
// suite grows — they are deliberately not a target.
// The zero-coverage file count is now 0 (25 → 14 → 7 → 0): every component is
// mounted by at least one suite. What to watch next is depth, not breadth — the
// untested branches inside the heavy interactive surfaces.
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
      thresholds: { statements: 64, branches: 70, functions: 49, lines: 64 },
    },
  },
})
