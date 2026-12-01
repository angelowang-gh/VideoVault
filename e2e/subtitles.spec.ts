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

// Offset, size and background used to render below the popover, under the
// menu's own full-screen click catcher, so a real click on "+0.5s" closed the
// menu instead of moving the subtitles. jsdom cannot see that (it dispatches
// straight to the element), so the check lives where the click is hit-tested.
test('the offset, size and background controls work from the open subtitle menu', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()
  await page.getByRole('button', { name: 'Subtitles' }).click()

  // The one ::cue rule carries every preference, so it is the proof that the
  // setting changed and not only that the button was clicked.
  const cueStyle = () => page.locator('#vv-cue-style').textContent()
  const reset = page.getByRole('button', { name: 'Reset', exact: true })
  const large = page.getByRole('button', { name: 'L', exact: true })
  await expect(reset).toBeDisabled()

  await page.getByRole('button', { name: '+0.5s', exact: true }).click()
  // The offset moved, and the menu is still open: the click reached the control.
  await expect(reset).toBeEnabled()
  await expect(large).toBeVisible()

  await large.click()
  await expect.poll(cueStyle).toContain('font-size: 1.5em')

  // The background is on by default; turning it off must not close the menu.
  await page.getByRole('button', { name: 'On', exact: true }).click()
  await expect.poll(cueStyle).toContain('background: transparent')
  await expect(page.getByRole('button', { name: 'On', exact: true })).toHaveCount(0)
})
