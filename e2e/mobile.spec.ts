import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// Phone-sized viewport: the grid must still render and a card must open the
// player, where the controls are reachable without hover. This guards the
// mobile layout the desktop engines cannot see.
test('a phone viewport can browse the library and open a clip', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await expect(page.getByRole('region', { name: 'Video library' })).toBeVisible()
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()

  await expect(page).toHaveURL(/\/video\/[^/]+$/)
  await expect(page.locator('video')).toBeVisible()
  // At 412px the title column can collapse to zero width (the stats strip takes
  // the row), so the stable header signal is the back control, not the heading.
  // The end-of-playback panel also has a Back button when a clip is short.
  await expect(page.getByRole('button', { name: 'Back' }).first()).toBeVisible()
})
