import { test, expect, type Page } from '@playwright/test'
import { waitForLibrary } from './helpers'

async function showingTrackCount(page: Page): Promise<number> {
  return page.evaluate(() => Array.from(document.querySelectorAll('video track'))
    .filter(node => node instanceof HTMLTrackElement && node.track.mode === 'showing')
    .length)
}

// Sidecar discovery and the native text-track switch: the .en.srt written by
// scripts/e2e-server.mjs must surface as "English" and become the showing track.
test('a sidecar subtitle can be selected from the player', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()
  await expect(page.locator('video')).toBeVisible()

  await page.getByRole('button', { name: 'Subtitles' }).click()
  const english = page.getByRole('button', { name: /English/ })
  await expect(english).toBeVisible()
  await english.click()

  await expect.poll(() => showingTrackCount(page), { timeout: 10_000 })
    .toBeGreaterThanOrEqual(1)
})
