import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit just under the measured baseline
// (≈19% statements, ≈46% branches with the App shell suite) and are meant to
// ratchet upwards as the component suite grows — they are deliberately not a
// target.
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
      thresholds: { statements: 17, branches: 43, functions: 15, lines: 17 },
    },
  },
})
