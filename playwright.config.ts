import { defineConfig, devices } from '@playwright/test'

// The suite drives the production build (dist/) on a fixed loopback port; see
// scripts/e2e-server.mjs for the throwaway data directory and sample clips.
// The specs assert cross-platform UI paths; `trash.spec.ts` is the deliberate
// exception — restoring a recycled file is implemented per OS (the shell on
// Windows, the app trash on macOS/Linux) and its failure modes are OS-bound, so
// it belongs where a real browser drives a real server.
const port = Number(process.env.E2E_PORT ?? 3179)
const baseURL = `http://127.0.0.1:${port}`
// A second, never-seeded instance: the onboarding spec needs a genuinely empty
// library, and undoing the seeded one mid-run would race every other spec.
const emptyPort = Number(process.env.E2E_EMPTY_PORT ?? 3180)
const emptyURL = `http://127.0.0.1:${emptyPort}`

export default defineConfig({
  testDir: './e2e',
  // One worker keeps the shared library state predictable: a spec may create a
  // tag or share link that another spec would otherwise see mid-flight. The
  // recycle-bin specs depend on it too — they move real files through the
  // machine's own bin, and two of them racing it is what made them flaky.
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    baseURL,
    // The UI copy is English by default; pin the locale so `system` does not
    // resolve to Chinese on a localized machine and break role names.
    locale: 'en-US',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: 'node scripts/e2e-server.mjs',
      url: baseURL,
      reuseExistingServer: false,
      timeout: 180_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: 'node scripts/e2e-server.mjs',
      url: emptyURL,
      env: { E2E_PORT: String(emptyPort), E2E_EMPTY: '1' },
      reuseExistingServer: false,
      timeout: 180_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
  // The roadmap asks for both engines plus a phone-sized viewport. WebKit's
  // media stack is the reason it is here: the player and offline surfaces must
  // not silently depend on Chromium-only behaviour.
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: [/mobile\.spec\.ts/, /onboarding\.spec\.ts/],
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
      testIgnore: [/mobile\.spec\.ts/, /onboarding\.spec\.ts/],
    },
    {
      // One mobile pass on Chromium is enough to catch layouts that only work
      // with a mouse; the engine matrix above already covers WebKit.
      name: 'mobile-chromium',
      use: { ...devices['Pixel 7'] },
      testMatch: /mobile\.spec\.ts/,
    },
    {
      name: 'onboarding',
      use: { ...devices['Desktop Chrome'], baseURL: emptyURL },
      testMatch: /onboarding\.spec\.ts/,
    },
  ],
})
