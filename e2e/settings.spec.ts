import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// Settings is the densest read-only surface; the derived-cache census is the
// piece that regressed most often (it talks to the database and the disk), so
// the spec lands there and checks the host-only controls rendered too.
test('settings shows the derived-cache overview', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()

  await expect(page.getByRole('heading', { name: 'Derived caches' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Rebuild missing thumbnails & shots' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Database backups' })).toBeVisible()
})
