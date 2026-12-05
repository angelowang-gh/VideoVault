import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// The core entry path: a scanned clip appears in the library, opens in the
// player, and the read-only share + offline surfaces are reachable from it.
test('the library lists the scanned clip and opens the player', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await expect(page.getByRole('region', { name: 'Video library' })).toBeVisible()
  const card = page.getByRole('link', { name: 'e2e-sunrise.mp4' })
  await expect(card).toBeVisible()

  await card.click()
  await expect(page).toHaveURL(/\/video\/[^/]+$/)
  await expect(page.locator('video')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'e2e-sunrise.mp4' })).toBeVisible()
})

// A share link is minted in the player and must show the copyable URL once.
test('a share link can be created from the player', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()
  await expect(page.locator('video')).toBeVisible()

  await page.getByRole('button', { name: 'Create a share link' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share e2e-sunrise.mp4' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Create link' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Share link' })).toHaveValue(/\/s\/[^/]+$/)
})

// Saving an offline copy exercises the chunked download and the Cache API; the
// button settles on its saved state without any network round trip afterwards.
// The copy is offered on Chromium only; every other engine gets the plain
// "Download to device" instead (offline-replay.spec.ts asserts that split).
test('an offline copy can be saved from the player', async ({ page, request, browserName }) => {
  test.skip(browserName !== 'chromium', 'in-app offline copies are offered on Chromium only')
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()
  await expect(page.locator('video')).toBeVisible()

  await page.getByRole('button', { name: 'Save an offline copy' }).click()
  await expect(page.getByRole('button', { name: 'Offline copy saved' })).toBeVisible({ timeout: 60_000 })
})
