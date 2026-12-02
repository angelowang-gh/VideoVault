import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// Phone-sized viewport: the grid must still render and a card must open the
// player, where the controls are reachable without hover. This guards the
// mobile layout the desktop engines cannot see.
test('a phone viewport can browse the library and open a clip', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  const library = page.getByRole('region', { name: 'Video library' })
  await expect(library).toBeVisible()

  // The phone grid is virtualized: a library taller than the screen keeps its
  // last clips out of the DOM until they are scrolled to. With four seeded
  // clips everything happened to fit one screen; browsing means scrolling, so
  // wheel a screen at a time until the card is there.
  const card = page.getByRole('link', { name: 'e2e-sunrise.mp4' })
  for (let step = 0; step < 12 && !await card.count(); step++) {
    await library.hover()
    await page.mouse.wheel(0, 600)
    await page.waitForTimeout(250)
  }
  await card.click()

  await expect(page).toHaveURL(/\/video\/[^/]+$/)
  await expect(page.locator('video')).toBeVisible()
  // At 412px the title column can collapse to zero width (the stats strip takes
  // the row), so the stable header signal is the back control, not the heading.
  // The end-of-playback panel also has a Back button when a clip is short.
  await expect(page.getByRole('button', { name: 'Back' }).first()).toBeVisible()
})
