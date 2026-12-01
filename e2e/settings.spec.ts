import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// Each spec runs in a fresh browser context, so the panel starts the way a
// first-time user sees it: on Common, with the Advanced disclosure collapsed.
test('settings opens on Common and reveals the derived-cache overview under Advanced', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()

  for (const section of ['folders', 'appearance', 'access', 'about']) {
    await expect(page.locator(`#settings-${section}`)).toBeVisible()
  }
  await expect(page.locator('#settings-caches')).toHaveCount(0)
  const advanced = page.getByRole('button', { name: 'Advanced', exact: true })
  await expect(advanced).toHaveAttribute('aria-expanded', 'false')

  // The derived-cache census is the piece that regressed most often (it talks
  // to the database and the disk), so it is what the expanded tier is checked on.
  await advanced.click()
  await expect(page.getByRole('heading', { name: 'Derived caches' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Rebuild missing thumbnails & shots' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Database backups' })).toBeVisible()
})

// The link has to survive the cold start. The page used to delete `?settings=`
// while the panel was still unmounted, so the deep link only ever worked in a
// unit test that rendered the panel directly.
test('a settings deep link opens the panel on that section from a cold start', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/?settings=access')
  await expect(page.getByRole('heading', { name: 'Access Password' })).toBeVisible()
  await expect(page).toHaveURL(/(^|[?&])settings=access(&|$)/)
  await expect(page.getByRole('button', { name: 'Close settings' })).toBeVisible()

  // Closing the panel takes the link with it, so a refresh does not reopen it.
  await page.getByRole('button', { name: 'Close settings' }).click()
  await expect(page).not.toHaveURL(/settings=/)
})

test('a deep link to an Advanced section reveals the tier', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/?settings=caches')
  await expect(page.getByRole('heading', { name: 'Derived caches' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Advanced', exact: true })).toHaveAttribute('aria-expanded', 'true')
})

// The first-run banner promises the password screen; the link must land on
// Access Password rather than on whatever section the panel opens on by default.
test('the first-run security banner opens settings on Access Password', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('button', { name: 'Set a password' }).click()

  await expect(page).toHaveURL(/(^|[?&])settings=access(&|$)/)
  await expect(page.getByRole('heading', { name: 'Access Password' })).toBeVisible()
})
